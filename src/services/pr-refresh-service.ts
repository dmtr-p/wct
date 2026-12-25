import type { BunServices } from "@effect/platform-bun";
import {
  Array as Arr,
  Cache,
  Cause,
  Clock,
  Context,
  Deferred,
  Effect,
  Equivalence,
  Exit,
  Fiber,
  Option,
  Schema,
  Scope,
  Semaphore,
} from "effect";
import { bunServiceKeys } from "../effect/service-context";
import { commandError, type WctError } from "../errors";
import { GitHubService } from "./github-service";
import {
  type RegistrationId,
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
} from "./identities";
import {
  type ClearPrTarget,
  PrCacheService,
  type PrCacheServiceApi,
  type PrDiscoverySnapshot,
  type WorkspacePrEntry,
  workspaceWithLink,
} from "./pr-cache-service";
import {
  defaultBranchCandidates,
  matchesWorkspaceHead,
  resolvePushDestination,
} from "./pr-discovery";
import { isOpenPrChoice, type OpenPrChoice, type PrFacts } from "./pr-model";
import { refreshWorkspacePrs } from "./pr-refresh";

export interface PrRefreshRepository {
  id: RegistrationId;
  repoPath: string;
  error?: string;
  defaultBranch?: string;
  worktrees: readonly {
    branch: string;
    path: string;
    isMainWorktree: boolean;
  }[];
}
const pickerKinds = ["picker", "pickerMore", "pickerRefresh"] as const;
const isPickerRefresh = Schema.is(Schema.Literals(pickerKinds));
export const RefreshKind = Schema.Literals([
  "poll",
  "manual",
  "action",
  ...pickerKinds,
]);
export type RefreshKind = typeof RefreshKind.Type;
type Update<A> = (update: (previous: A) => A) => void;
type PrepareSupportChange = (
  repos: readonly PrRefreshRepository[],
) => Effect.Effect<CommitHydration | undefined>;
export interface PrRefreshObserver {
  linkWritten?: (path: string, key: WorkspaceIdentityKey) => void;
  supportResolved?: (
    path: string,
    registration: RegistrationId,
    supported: boolean,
  ) => PrepareSupportChange | undefined;
  baseResolved?: (
    path: string,
    registration: RegistrationId,
    base: string,
  ) => void;
  associations: Update<ReadonlyMap<WorkspaceIdentityKey, WorkspacePrEntry>>;
  picker?: Update<
    ReadonlyMap<string, { loading: boolean; hasMore: boolean; error?: string }>
  >;
  openPrs: Update<ReadonlyMap<string, readonly OpenPrChoice[]>>;
  errors: Update<ReadonlyMap<string, string>>;
  refreshing: Update<ReadonlySet<string>>;
}
type CommitHydration = (
  linkWrites: ReadonlySet<WorkspaceIdentityKey>,
) => ReadonlyMap<WorkspaceIdentityKey, WorkspacePrEntry>;

export interface PrRefreshSession {
  updateRepositories: (
    repos: readonly PrRefreshRepository[],
    prepareHydration?: Effect.Effect<CommitHydration>,
  ) => Effect.Effect<void>;
  refresh: (kind: RefreshKind, repoPath?: string) => Effect.Effect<void>;
  setExplicit: (
    path: string,
    branch: string,
    pr: PrFacts,
    registrationId: RegistrationId,
  ) => Effect.Effect<void, WctError>;
  clearExplicit: (
    path: string,
    branch: string,
    target: ClearPrTarget,
  ) => Effect.Effect<void, WctError>;
}
export interface PrRefreshServiceApi {
  openSession: (
    observer: PrRefreshObserver,
  ) => Effect.Effect<PrRefreshSession, never, Scope.Scope>;
}
export const PrRefreshService = Context.Service<PrRefreshServiceApi>(
  "wct/PrRefreshService",
);
const DISCOVERY_RETRY_DELAY = 600_000;
const CACHE_FRESH_WINDOW = 30_000;
const BASE_REPO_CACHE_WINDOW = 600_000;
const GIT_READ_LIMIT = 4;
const DESTINATION_TIMEOUT = "Push destination lookup timed out";
const GITHUB_READ_LIMIT = 4;
function baseRepositoryKey(repoPath: string, registrationId: RegistrationId) {
  return `${repoPath}\0${registrationId}`;
}
function causeMessage<E>(cause: Cause.Cause<E>): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? error.message : String(error);
}
// File counts and sync status can change without affecting PR discovery.
const sameWorktrees = Arr.makeEquivalence(
  Equivalence.Struct({
    branch: Equivalence.String,
    path: Equivalence.String,
    isMainWorktree: Equivalence.Boolean,
  }),
);
const sameRefreshInputs = Equivalence.make<PrRefreshRepository>(
  (a, b) =>
    a.repoPath === b.repoPath &&
    a.id === b.id &&
    a.error === b.error &&
    a.defaultBranch === b.defaultBranch &&
    sameWorktrees(a.worktrees, b.worktrees),
);

function snapshotInputs(repo: PrRefreshRepository): PrRefreshRepository {
  return {
    repoPath: repo.repoPath,
    id: repo.id,
    error: repo.error,
    defaultBranch: repo.defaultBranch,
    worktrees: repo.worktrees.map(({ branch, path, isMainWorktree }) => ({
      branch,
      path,
      isMainWorktree,
    })),
  };
}
interface RefreshFlight {
  kind: RefreshKind;
  fiber?: Fiber.Fiber<void>;
  done: Deferred.Deferred<void>;
  cancelled: boolean;
  base?: string;
  rebuilding: boolean;
  discovered: boolean;
  published?: PrRefreshRepository;
  failed: boolean;
  registrationId: RegistrationId;
}

interface RefreshCacheState {
  discovery: Map<string, PrDiscoverySnapshot>;
  persisted: Map<string, PrDiscoverySnapshot>;
  loaded: Set<string>;
  discoveryRetries: Map<string, number>;
}
interface PendingRestore {
  repoPath: string;
  registrationId: RegistrationId;
  branch: string;
  path: string;
  entry: WorkspacePrEntry;
  retry: boolean;
}
interface RefreshTask {
  gitReads: Semaphore.Semaphore;
  githubReads: Semaphore.Semaphore;
  repoPath: string;
  flight: RefreshFlight;
  active: () => boolean;
  showingRefresh: boolean;
  discoveryPending: boolean;
  resolvingBase: boolean;
  cacheError: string | null;
}
type CurrentRepository = (path: string) => PrRefreshRepository | undefined;
interface PreparedDiscovery {
  scan: boolean;
  snapshot: PrDiscoverySnapshot;
  reuseFresh: boolean;
}

function writeRefreshCache<A, E, R>(
  task: RefreshTask,
  effect: Effect.Effect<A, E, R>,
  fallback: A,
) {
  return effect.pipe(
    Effect.catchCause((cause) => {
      task.cacheError ??= causeMessage(cause);
      return Effect.succeed(fallback);
    }),
  );
}

// Invalidating a cache entry leaves existing waiters on the old lookup. Join
// the replacement before using a result that no longer belongs to the cache.
function currentBase(
  cache: Cache.Cache<string, string, WctError>,
  key: string,
  active: () => boolean,
) {
  return Effect.gen(function* () {
    while (active()) {
      const base = yield* Cache.get(cache, key);
      const current = yield* Cache.getSuccess(cache, key);
      if (Option.isSome(current) && current.value === base)
        return base.toLowerCase();
    }
    return undefined;
  });
}

function prepareDiscovery(
  task: RefreshTask,
  state: RefreshCacheState,
  baseRepositories: Cache.Cache<string, string, WctError>,
  observer: PrRefreshObserver,
  shareDiscovery: boolean,
) {
  return Effect.gen(function* () {
    const { repoPath, flight, active } = task;
    const { kind: requested, registrationId } = flight;
    const { discovery, persisted, loaded, discoveryRetries } = state;
    if (!loaded.has(repoPath)) {
      const cached = yield* PrCacheService.use((s) => s.getDiscovery(repoPath));
      if (!active()) return;
      if (cached) {
        discovery.set(repoPath, cached);
        persisted.set(repoPath, cached);
      }
      loaded.add(repoPath);
    }
    // Explicit actions must still work during automatic discovery backoff.
    if (
      requested === "poll" &&
      (yield* Clock.currentTimeMillis) < (discoveryRetries.get(repoPath) ?? 0)
    )
      return;
    const baseKey = baseRepositoryKey(repoPath, registrationId);
    const verified = yield* Cache.getSuccess(baseRepositories, baseKey);
    let snapshot = discovery.get(repoPath) ?? null;
    if (
      Option.isSome(verified) &&
      snapshot?.baseRepository.toLowerCase() !== verified.value.toLowerCase()
    ) {
      snapshot = null;
      shareDiscovery = false;
    }
    const reuseFresh =
      requested === "poll" &&
      snapshot !== null &&
      (yield* Clock.currentTimeMillis) - snapshot.fetchedAt <
        CACHE_FRESH_WINDOW;
    if (!reuseFresh && !shareDiscovery) {
      task.showingRefresh = true;
      observer.refreshing((previous) => new Set(previous).add(repoPath));
      if (requested === "manual")
        yield* Cache.invalidate(baseRepositories, baseKey);
      task.resolvingBase = true;
      const base = yield* currentBase(baseRepositories, baseKey, active);
      task.resolvingBase = false;
      if (!base || !active()) return;
      const previous = requested === "manual" ? null : snapshot;
      flight.rebuilding = previous?.baseRepository.toLowerCase() !== base;
      task.discoveryPending = flight.rebuilding;
      flight.base = base;
      snapshot = {
        baseRepository: base,
        prs: [],
        queriedBranches: [],
        openOnlyBranches: [],
        explicitPrs: flight.rebuilding ? [] : (previous?.explicitPrs ?? []),
        fetchedAt: yield* Clock.currentTimeMillis,
      };
    }
    if (!snapshot || !active()) return;
    flight.base = snapshot.baseRepository.toLowerCase();
    return {
      snapshot,
      reuseFresh,
      scan: !reuseFresh && !shareDiscovery,
    } satisfies PreparedDiscovery;
  });
}

function publishOpenPrs(
  observer: PrRefreshObserver,
  repoPath: string,
  choices: OpenPrChoice[],
) {
  observer.openPrs((previous) => new Map(previous).set(repoPath, choices));
}

function publishWorkspaceEntries(
  observer: PrRefreshObserver,
  repoPath: string,
  found: Map<WorkspaceIdentityKey, WorkspacePrEntry>,
  cacheError: string | null,
  partial = false,
) {
  observer.associations(
    (previous) =>
      new Map(
        [...previous]
          .filter(
            ([key]) =>
              partial || !key.startsWith(workspaceIdentityKey(repoPath, "")),
          )
          .concat([...found]),
      ),
  );
  const error =
    cacheError ??
    [...found.values()].find((entry) => entry.lastError)?.lastError;
  observer.errors((previous) => {
    const next = new Map(previous);
    if (error) next.set(repoPath, error);
    else next.delete(repoPath);
    return next;
  });
}

function readPushDestination(
  gitReads: Semaphore.Semaphore,
  path: string,
  branch: string,
) {
  return gitReads.withPermit(
    Effect.timeoutOption(resolvePushDestination(path, branch), "10 seconds"),
  );
}

function reconcileWorkspaces(
  task: RefreshTask,
  state: RefreshCacheState,
  currentRepo: CurrentRepository,
  prepared: PreparedDiscovery,
  observer: PrRefreshObserver,
) {
  return Effect.gen(function* () {
    const { repoPath, flight, active } = task;
    const { kind: requested, registrationId } = flight;
    const { discovery, persisted, loaded } = state;
    const { snapshot, reuseFresh } = prepared;
    if (!active()) return;
    let scan = prepared.scan;
    let currentSnapshot: PrDiscoverySnapshot = snapshot;
    // Worktree changes reconcile against the completed scan without restarting it.
    while (active()) {
      const repo = currentRepo(repoPath);
      if (!repo) return;
      const isCurrent = () => {
        const latest = currentRepo(repoPath);
        return (
          active() && latest !== undefined && sameRefreshInputs(latest, repo)
        );
      };
      const trees = repo.worktrees;
      const inputs = yield* PrCacheService.use((s) =>
        s.getWorkspaceInputs(
          repoPath,
          trees.map((wt) => wt.branch),
        ),
      );
      const byBranch = new Map(inputs.map((input) => [input.branch, input]));
      const workspaces = yield* Effect.forEach(
        trees,
        ({ path, branch }) => {
          const { explicit = null, cached = null } = byBranch.get(branch) ?? {};
          const candidatesOnly = branch === repo.defaultBranch && !explicit;
          return readPushDestination(task.gitReads, path, branch).pipe(
            Effect.map((destination) => ({
              branch,
              destination: Option.getOrNull(destination),
              explicit,
              candidatesOnly,
              cached:
                candidatesOnly && cached
                  ? defaultBranchCandidates({ ...cached, explicit: false })
                  : cached,
              destinationError:
                Option.isNone(destination) && !explicit
                  ? DESTINATION_TIMEOUT
                  : null,
            })),
          );
        },
        { concurrency: GIT_READ_LIMIT },
      );
      if (!active()) return;
      const refreshed = yield* refreshWorkspacePrs(
        repoPath,
        currentSnapshot,
        workspaces,
        task.githubReads,
        { force: requested !== "poll", reuseFresh, scan },
      );
      scan = false;
      flight.discovered = true;
      task.discoveryPending = false;
      state.discoveryRetries.delete(repoPath);
      if (!active()) return;
      currentSnapshot = refreshed.snapshot;
      discovery.set(repoPath, refreshed.snapshot);
      const latest = currentRepo(repoPath);
      if (!latest) return;
      if (!sameRefreshInputs(latest, repo)) continue;
      const cache = yield* PrCacheService;
      const savedCurrent = yield* writeRefreshCache(
        task,
        cache.withWriteBatch(
          Effect.gen(function* () {
            if (!isCurrent()) return false;
            if (persisted.get(repoPath) !== refreshed.snapshot) {
              const saved = yield* writeRefreshCache(
                task,
                PrCacheService.use((s) =>
                  s.setDiscovery(
                    repoPath,
                    refreshed.snapshot,
                    persisted.get(repoPath),
                    registrationId,
                  ),
                ),
                null as boolean | null,
              );
              if (saved === false) {
                discovery.delete(repoPath);
                persisted.delete(repoPath);
                loaded.delete(repoPath);
                flight.cancelled = true;
                return false;
              }
              if (saved) persisted.set(repoPath, refreshed.snapshot);
            }
            if (!isCurrent()) return false;
            yield* Effect.forEach(
              [...refreshed.entries],
              ([branch, entry]) =>
                !active()
                  ? Effect.void
                  : writeRefreshCache(
                      task,
                      PrCacheService.use((s) =>
                        refreshed.missingSummaries.has(branch)
                          ? s.setWorkspaceError(
                              repoPath,
                              branch,
                              entry.lastError ?? DESTINATION_TIMEOUT,
                              registrationId,
                            )
                          : s.setWorkspace(
                              repoPath,
                              branch,
                              entry,
                              registrationId,
                            ),
                      ),
                      undefined,
                    ),
              { concurrency: 1, discard: true },
            );
            if (!isCurrent()) return false;
            if (!repo.error)
              yield* writeRefreshCache(
                task,
                PrCacheService.use((s) =>
                  s.pruneWorkspaces(
                    repoPath,
                    trees.map((wt) => wt.branch),
                    registrationId,
                  ),
                ),
                undefined,
              );
            if (!isCurrent()) return false;

            return true;
          }),
        ),
        true,
      );
      if (!savedCurrent) continue;
      if (!isCurrent()) continue;

      const found = new Map(
        [...refreshed.entries].map(([branch, entry]) => {
          const link = byBranch.get(branch)?.explicit;
          return [
            workspaceIdentityKey(repoPath, branch),
            link ? { ...entry, link } : entry,
          ] as const;
        }),
      );
      if (repo.defaultBranch) {
        const key = workspaceIdentityKey(repoPath, repo.defaultBranch);
        const entry = found.get(key);
        if (
          entry &&
          !entry.explicit &&
          !entry.candidates.length &&
          !entry.lastError
        )
          found.delete(key);
      }
      // A failed inspection lists no worktrees, so it cannot retire their PRs.
      publishWorkspaceEntries(
        observer,
        repoPath,
        found,
        task.cacheError,
        repo.error !== undefined,
      );
      flight.published = repo;
      return;
    }
  });
}

function recoverRefreshFailure<E>(
  task: RefreshTask,
  state: RefreshCacheState,
  currentRepo: CurrentRepository,
  observer: PrRefreshObserver,
  cause: Cause.Cause<E>,
) {
  return Effect.gen(function* () {
    const { repoPath, flight, active } = task;
    const { registrationId } = flight;
    const { discovery, discoveryRetries } = state;
    if (!active()) return;
    flight.failed = true;
    // A failed associated PR cannot invalidate completed branch discovery.
    if (
      task.resolvingBase ||
      (task.discoveryPending &&
        discovery.get(repoPath)?.baseRepository.toLowerCase() !==
          flight.base?.toLowerCase())
    )
      discoveryRetries.set(
        repoPath,
        (yield* Clock.currentTimeMillis) + DISCOVERY_RETRY_DELAY,
      );
    const message = causeMessage(cause);
    observer.errors((previous) => new Map(previous).set(repoPath, message));
    yield* Effect.forEach(
      currentRepo(repoPath)?.worktrees ?? [],
      (wt) =>
        PrCacheService.use((s) =>
          s.setWorkspaceError(repoPath, wt.branch, message, registrationId),
        ).pipe(Effect.ignoreCause),
      { concurrency: "unbounded", discard: true },
    );
    if (!active()) return;
    observer.associations(
      (previous) =>
        new Map(
          [...previous].map(([key, entry]) =>
            key.startsWith(workspaceIdentityKey(repoPath, ""))
              ? [key, { ...entry, lastError: message }]
              : [key, entry],
          ),
        ),
    );
  });
}

export const makePrRefreshService = Effect.gen(function* () {
  const context = Context.pick(
    GitHubService,
    PrCacheService,
    ...bunServiceKeys,
  )(
    yield* Effect.context<
      GitHubService | PrCacheServiceApi | BunServices.BunServices
    >(),
  );
  const github = Context.get(context, GitHubService);
  const gitReads = yield* Semaphore.make(GIT_READ_LIMIT);
  const githubReads = yield* Semaphore.make(GITHUB_READ_LIMIT);
  const baseRepositories = yield* Cache.makeWith(
    // Filesystem paths cannot contain NUL, so the registration suffix is unambiguous.
    (key: string) =>
      githubReads.withPermit(
        github.resolveBaseRepo(key.slice(0, key.indexOf("\0"))),
      ),
    {
      capacity: Number.POSITIVE_INFINITY,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? BASE_REPO_CACHE_WINDOW : 0),
    },
  );
  const openSession = (observer: PrRefreshObserver) =>
    Effect.gen(function* () {
      let closed = false;
      const scope = yield* Effect.acquireRelease(Scope.make(), (scope) =>
        Effect.gen(function* () {
          closed = true;
          yield* Scope.close(scope, Exit.void);
        }),
      );
      const transitions = yield* Semaphore.make(1);
      let repos: readonly PrRefreshRepository[] = [];
      const currentRepo = (path: string) =>
        repos.find((repo) => repo.repoPath === path);
      const observed = new Map<string, PrRefreshRepository>();
      const restoring = new Map<WorkspaceIdentityKey, PendingRestore>();
      // Link writes can invalidate cached facts before a restore job exists.
      const linkWrites = new Set<WorkspaceIdentityKey>();
      const linkWritten = (path: string, key: WorkspaceIdentityKey) => {
        observer.linkWritten?.(path, key);
        linkWrites.add(key);
        restoring.delete(key);
      };
      const discardRestores = (path: string, keepBase?: string) => {
        for (const [key, pending] of restoring)
          if (
            pending.repoPath === path &&
            (!keepBase ||
              pending.entry.pr?.baseRepository.toLowerCase() !== keepBase)
          )
            restoring.delete(key);
      };
      const baseResolved = (path: string, id: RegistrationId, base: string) => {
        // A later lookup can invalidate the cache without undoing this decision.
        discardRestores(path, base);
        observer.baseResolved?.(path, id, base);
      };
      const discovery = new Map<string, PrDiscoverySnapshot>();
      const persisted = new Map<string, PrDiscoverySnapshot>();
      const loaded = new Set<string>();
      const discoveryRetries = new Map<string, number>();
      const cacheState: RefreshCacheState = {
        discovery,
        persisted,
        loaded,
        discoveryRetries,
      };
      const inFlight = new Map<string, RefreshFlight>();
      const pickerFlights = new Map<string, RefreshFlight>();
      const latestSupport = new Map<string, boolean>();
      const setErrors = observer.errors;
      const setRefreshingProjects = observer.refreshing;
      const pages = new Map<
        string,
        {
          base: string;
          choices: OpenPrChoice[];
          cursor?: string;
          fetchedAt: number;
        }
      >();
      const pickerStatus = (path: string, loading: boolean, error?: string) =>
        observer.picker?.((current) =>
          new Map(current).set(path, {
            loading,
            hasMore: Boolean(pages.get(path)?.cursor),
            error,
          }),
        );
      const loadPicker = (task: RefreshTask) =>
        Effect.gen(function* () {
          const { repoPath, flight, active } = task;
          const key = baseRepositoryKey(repoPath, flight.registrationId);
          if (flight.kind === "pickerRefresh")
            yield* Cache.invalidate(baseRepositories, key);
          const base = yield* currentBase(baseRepositories, key, active);
          if (!base || !active()) return;
          flight.base = base;
          const tree = inFlight.get(repoPath);
          const treeBase =
            tree?.base ?? discovery.get(repoPath)?.baseRepository.toLowerCase();
          if (treeBase !== undefined && treeBase !== base) {
            // Wait for old writes to finish before polling the new base.
            if (tree) tree.cancelled = true;
            discovery.delete(repoPath);
            discoveryRetries.delete(repoPath);
            if (tree?.fiber) yield* Fiber.interrupt(tree.fiber);
            if (!active()) return;
            yield* Effect.forkIn(refreshOne(repoPath, "poll"), scope);
          }
          if (!active()) return;
          baseResolved(repoPath, flight.registrationId, base);
          const saved = pages.get(repoPath);
          const previous = saved?.base === base ? saved : undefined;
          if (!previous) pages.delete(repoPath);
          if (
            flight.kind === "picker" &&
            previous &&
            (yield* Clock.currentTimeMillis) - previous.fetchedAt <
              CACHE_FRESH_WINDOW
          )
            return;
          const append = flight.kind === "pickerMore" ? previous : undefined;
          if (append && !append.cursor) return;
          const page = yield* githubReads.withPermit(
            github.listOpenPrs(repoPath, base, append?.cursor),
          );
          const fetchedAt = yield* Clock.currentTimeMillis;
          if (!active()) return;
          const items = new Map(append?.choices.map((pr) => [pr.number, pr]));
          for (const node of page.nodes) {
            if (!isOpenPrChoice(node))
              return yield* commandError("pr_error", "Incomplete open PR data");
            items.set(node.number, { ...node, baseRepository: base });
          }
          const choices = [...items.values()];
          pages.set(repoPath, {
            base,
            choices,
            cursor: page.cursor,
            fetchedAt,
          });
          publishOpenPrs(observer, repoPath, choices);
          yield* PrCacheService.use((s) =>
            s.setOpenPrs(repoPath, choices, base, flight.registrationId),
          ).pipe(Effect.ignoreCause);
        });
      const refreshOne = (
        repoPath: string,
        requested: RefreshKind,
      ): Effect.Effect<void> =>
        Effect.uninterruptibleMask((restore) =>
          Effect.gen(function* () {
            let shareDiscovery = false;
            const picker = isPickerRefresh(requested);
            const slots = picker ? pickerFlights : inFlight;
            let running = slots.get(repoPath);
            while (running) {
              yield* restore(Deferred.await(running.done));
              if (closed) return;
              const current = currentRepo(repoPath);
              if (!current) return;
              const sameRegistration = running.registrationId === current.id;
              if (picker && sameRegistration) return;
              if (
                sameRegistration &&
                running.failed &&
                (requested === "poll" ||
                  (requested === "manual" && running.kind === "manual"))
              )
                return;
              if (
                sameRegistration &&
                requested === "manual" &&
                running.rebuilding &&
                running.discovered
              )
                shareDiscovery = true;
              if (
                requested === "poll" &&
                sameRegistration &&
                running.published &&
                sameRefreshInputs(running.published, current)
              )
                return;
              running = slots.get(repoPath);
            }
            if (closed) return;
            const registrationId = currentRepo(repoPath)?.id;
            if (!registrationId) return;
            const done = Deferred.makeUnsafe<void>();
            const flight: RefreshFlight = {
              done,
              kind: requested,
              cancelled: false,
              rebuilding: false,
              discovered: false,
              failed: false,
              registrationId,
            };
            // No yielded primitive separates the slot check from reservation.
            slots.set(repoPath, flight);
            const active = () =>
              !closed &&
              !flight.cancelled &&
              currentRepo(repoPath)?.id === registrationId;
            const refreshTask: RefreshTask = {
              gitReads,
              githubReads,
              repoPath,
              flight,
              active,
              showingRefresh: false,
              discoveryPending: false,
              resolvingBase: false,
              cacheError: null,
            };
            let recoveryJobs: Effect.Effect<void>[] = [];
            const task = Effect.gen(function* () {
              if (!active()) return;
              // Fresh snapshots and picker pages can bypass base resolution.
              if (picker) pickerStatus(repoPath, true);
              const supported = yield* github.supportsRepository(
                repoPath,
                requested === "manual" || requested === "pickerRefresh",
              );
              if (!active()) return;
              latestSupport.set(repoPath, supported);
              const currentSupport = () =>
                active() && latestSupport.get(repoPath) === supported;
              const transition = observer.supportResolved?.(
                repoPath,
                registrationId,
                supported,
              );
              if (transition) {
                recoveryJobs = yield* transitions.withPermit(
                  Effect.gen(function* () {
                    const repo = currentRepo(repoPath);
                    if (!repo || !currentSupport()) return [];
                    linkWrites.clear();
                    const commit = yield* transition(repos);
                    if (!commit || !currentSupport()) return [];
                    const restores = commit(linkWrites);
                    return restores.size ? queueRestores(repo, restores) : [];
                  }),
                );
                if (!currentSupport()) {
                  if (picker && active()) pickerStatus(repoPath, false);
                  return;
                }
              }
              if (!supported) {
                const pending = (picker ? inFlight : pickerFlights).get(
                  repoPath,
                );
                if (pending) pending.cancelled = true;
                discardRestores(repoPath);
                pages.delete(repoPath);
                discovery.delete(repoPath);
                discoveryRetries.delete(repoPath);
                publishOpenPrs(observer, repoPath, []);
                publishWorkspaceEntries(observer, repoPath, new Map(), null);
                pickerStatus(repoPath, false);
                yield* Cache.invalidate(
                  baseRepositories,
                  baseRepositoryKey(repoPath, registrationId),
                );
                if (pending?.fiber) yield* Fiber.interrupt(pending.fiber);
                return;
              }
              if (picker) {
                yield* loadPicker(refreshTask);
                if (active()) pickerStatus(repoPath, false);
                return;
              }
              const prepared = yield* prepareDiscovery(
                refreshTask,
                cacheState,
                baseRepositories,
                observer,
                shareDiscovery,
              );
              if (!prepared) return;
              if (prepared.scan) {
                const base = prepared.snapshot.baseRepository;
                const pending = pickerFlights.get(repoPath);
                const changed =
                  pending?.base !== undefined && pending.base !== base;
                if (changed) pending.cancelled = true;
                const page = pages.get(repoPath);
                const stale = page !== undefined && page.base !== base;
                if (stale) pages.delete(repoPath);
                baseResolved(repoPath, registrationId, base);
                if (changed || stale) pickerStatus(repoPath, Boolean(pending));
                if (changed) {
                  if (pending.fiber) yield* Fiber.interrupt(pending.fiber);
                  // A page cursor belongs to the old base.
                  if (active())
                    yield* Effect.forkIn(refreshOne(repoPath, "picker"), scope);
                }
              }
              yield* reconcileWorkspaces(
                refreshTask,
                cacheState,
                currentRepo,
                prepared,
                observer,
              );
              if (flight.published) discardRestores(repoPath);
            }).pipe(
              Effect.catchCause((cause) => {
                if (picker)
                  return Effect.sync(() => {
                    if (active())
                      pickerStatus(repoPath, false, causeMessage(cause));
                  });
                return recoverRefreshFailure(
                  refreshTask,
                  cacheState,
                  currentRepo,
                  observer,
                  cause,
                );
              }),
              // Base verification and successful discovery can retire stale restores.
              Effect.andThen(() =>
                active() && recoveryJobs.length
                  ? Effect.all(recoveryJobs, {
                      concurrency: GIT_READ_LIMIT,
                      discard: true,
                    })
                  : Effect.void,
              ),
              Effect.provideContext(context),
            );
            // Completion observers also run when cancellation precedes task startup.
            yield* Effect.uninterruptible(
              Effect.gen(function* () {
                flight.fiber = yield* Effect.forkIn(task, scope);
                flight.fiber.addObserver(() => {
                  try {
                    if (slots.get(repoPath) === flight) slots.delete(repoPath);
                    if (
                      refreshTask.showingRefresh &&
                      !closed &&
                      !inFlight.has(repoPath)
                    ) {
                      setRefreshingProjects((previous) => {
                        const next = new Set(previous);
                        next.delete(repoPath);
                        return next;
                      });
                    }
                  } finally {
                    Deferred.doneUnsafe(flight.done, Effect.void);
                  }
                });
              }),
            );
            if (flight.cancelled && flight.fiber)
              yield* Fiber.interrupt(flight.fiber);
            yield* restore(Deferred.await(flight.done));
          }),
        );
      const refresh = (kind: RefreshKind, path?: string) =>
        Effect.suspend(() =>
          Effect.forEach(
            repos.filter(
              (repo) => path === undefined || repo.repoPath === path,
            ),
            (repo) => refreshOne(repo.repoPath, kind),
            { concurrency: "unbounded", discard: true },
          ),
        );
      const forget = (path: string, registrationId: RegistrationId) =>
        Effect.gen(function* () {
          const flight = inFlight.get(path);
          const pickerFlight = pickerFlights.get(path);
          if (pickerFlight) pickerFlight.cancelled = true;
          if (flight) {
            flight.cancelled = true;
          }
          pages.delete(path);
          observer.picker?.((current) => {
            const next = new Map(current);
            next.delete(path);
            return next;
          });
          observed.delete(path);
          latestSupport.delete(path);
          discovery.delete(path);
          persisted.delete(path);
          loaded.delete(path);
          discoveryRetries.delete(path);
          yield* Cache.invalidate(
            baseRepositories,
            baseRepositoryKey(path, registrationId),
          );
          setRefreshingProjects((previous) => {
            const next = new Set(previous);
            next.delete(path);
            return next;
          });
          setErrors((previous) => {
            const next = new Map(previous);
            next.delete(path);
            return next;
          });
          if (pickerFlight?.fiber) yield* Fiber.interrupt(pickerFlight.fiber);
          if (flight?.fiber) yield* Fiber.interrupt(flight.fiber);
        });
      const restoreMatch = (key: WorkspaceIdentityKey, job: PendingRestore) =>
        Effect.gen(function* () {
          const { path, branch, entry, repoPath, registrationId } = job;
          if (restoring.get(key) !== job || job.retry || !entry.pr) return;
          const destination = Option.getOrNull(
            yield* readPushDestination(gitReads, path, branch),
          );
          if (!destination) {
            job.retry = true;
            return;
          }
          if (!matchesWorkspaceHead(entry.pr, branch, destination)) return;
          const base = yield* Cache.getSuccess(
            baseRepositories,
            baseRepositoryKey(repoPath, registrationId),
          );
          if (
            closed ||
            restoring.get(key) !== job ||
            job.retry ||
            (Option.isSome(base) &&
              base.value.toLowerCase() !==
                entry.pr.baseRepository.toLowerCase())
          )
            return;
          observer.associations((previous) => {
            const current = previous.get(key);
            if (
              current &&
              (current.pr ||
                current.explicit ||
                current.fetchedAt > entry.fetchedAt)
            )
              return previous;
            return new Map(previous).set(key, {
              ...entry,
              lastError: current?.lastError ?? entry.lastError,
            });
          });
        }).pipe(
          Effect.provideContext(context),
          Effect.onExit((exit) =>
            Effect.sync(() => {
              if (Exit.isFailure(exit)) job.retry = true;
              if (!job.retry && restoring.get(key) === job)
                restoring.delete(key);
            }),
          ),
        );
      const queueRestores = (
        repo: PrRefreshRepository,
        restores?: ReadonlyMap<WorkspaceIdentityKey, WorkspacePrEntry>,
      ) => {
        const jobs: Effect.Effect<void>[] = [];
        if (!restores?.size && !restoring.size) return jobs;
        const { repoPath, id: registrationId, defaultBranch } = repo;
        for (const { branch, path } of repo.worktrees) {
          const key = workspaceIdentityKey(repoPath, branch);
          const pending = restoring.get(key);
          const entry =
            restores?.get(key) ?? (pending?.retry ? pending.entry : undefined);
          if (!entry?.pr || entry.explicit || branch === defaultBranch)
            continue;
          const job = {
            repoPath,
            registrationId,
            branch,
            path,
            entry,
            retry: false,
          };
          restoring.set(key, job);
          jobs.push(restoreMatch(key, job));
        }
        return jobs;
      };
      const invalidateRestores = (
        next: readonly PrRefreshRepository[],
        phase: "observed" | "accepted",
      ) => {
        for (const [key, job] of restoring) {
          const repo = next.find((repo) => repo.repoPath === job.repoPath);
          if (
            repo?.id !== job.registrationId ||
            repo.defaultBranch === job.branch ||
            !repo.worktrees.some(
              (wt) => wt.branch === job.branch && wt.path === job.path,
            )
          ) {
            // Revoke publication immediately. Only an accepted scan can retire
            // the request, since a cancelled scan leaves hydration unchanged.
            if (phase === "observed") job.retry = true;
            else restoring.delete(key);
          }
        }
      };
      const startRefreshes = (commit?: CommitHydration) =>
        Effect.gen(function* () {
          const restores = commit?.(linkWrites);
          invalidateRestores(repos, "accepted");
          const pending: Fiber.Fiber<void>[] = [];
          for (const repo of repos) {
            const previous = observed.get(repo.repoPath);
            const changed = !previous || !sameRefreshInputs(previous, repo);
            if (changed) observed.set(repo.repoPath, repo);
            const jobs = queueRestores(repo, restores);
            if (!changed && !jobs.length) continue;
            // A successful poll supersedes cached matches. Offline checks
            // outlive the scan waiter and never hold the transition lock.
            const poll = changed
              ? refreshOne(repo.repoPath, "poll")
              : Effect.void;
            pending.push(
              yield* Effect.forkIn(
                Effect.interruptible(
                  Effect.andThen(
                    poll,
                    Effect.all(jobs, {
                      concurrency: GIT_READ_LIMIT,
                      discard: true,
                    }),
                  ),
                ),
                scope,
              ),
            );
          }
          return pending;
        });
      return {
        updateRepositories: (next, prepareHydration) =>
          Effect.gen(function* () {
            // The displayed tree already belongs to this scan, even while
            // another transition is draining or SQLite is still reading.
            invalidateRestores(next, "observed");
            const pending = yield* transitions.withPermit(
              Effect.gen(function* () {
                if (closed) return [];
                // A preceding transition may have accepted jobs while we waited.
                if (restoring.size) invalidateRestores(next, "observed");
                linkWrites.clear();
                const commit = prepareHydration
                  ? yield* prepareHydration
                  : undefined;
                if (closed) return [];
                repos = next.map(snapshotInputs);
                for (const [path, previous] of observed) {
                  if (currentRepo(path)?.id !== previous.id)
                    yield* forget(path, previous.id);
                }
                if (closed) return [];
                // Publish hydration markers only when the session can also
                // accept every restore. Waiting for their results is cancellable.
                return yield* Effect.uninterruptible(startRefreshes(commit));
              }),
            );
            for (const fiber of pending) yield* Fiber.await(fiber);
          }),
        refresh,
        setExplicit: (path, branch, pr, registrationId) =>
          PrCacheService.use((s) =>
            s.setExplicit(
              path,
              branch,
              { baseRepository: pr.baseRepository, number: pr.number },
              registrationId,
            ),
          ).pipe(
            Effect.provideContext(context),
            Effect.tap(() =>
              Effect.sync(() =>
                linkWritten(path, workspaceIdentityKey(path, branch)),
              ),
            ),
            Effect.andThen(() => refresh("action", path)),
          ),
        clearExplicit: (path, branch, target) =>
          PrCacheService.use((s) => s.clearExplicit(path, branch, target)).pipe(
            Effect.provideContext(context),
            Effect.tap(() =>
              Effect.sync(() => {
                const repo = currentRepo(path);
                if (repo?.id !== target.registrationId) return;
                const running = inFlight.get(path);
                if (running) running.cancelled = true;
                const key = workspaceIdentityKey(path, branch);
                linkWritten(path, key);
                observer.associations((previous) => {
                  const entry = previous.get(key);
                  if (!entry?.explicit) return previous;
                  const next = new Map(previous);
                  const cleared = workspaceWithLink(entry, null);
                  const choices =
                    cleared && branch === repo.defaultBranch
                      ? defaultBranchCandidates(cleared)
                      : cleared;
                  if (choices?.candidates.length) next.set(key, choices);
                  else next.delete(key);
                  return next;
                });
              }),
            ),
            Effect.andThen(() => refresh("action", path)),
          ),
      } satisfies PrRefreshSession;
    });
  return { openSession } satisfies PrRefreshServiceApi;
});
