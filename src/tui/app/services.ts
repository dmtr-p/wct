import {
  Clock,
  Context,
  Effect,
  Layer,
  PubSub,
  Ref,
  Schema,
  Stream,
} from "effect";
import type { WctError } from "../../errors";
import { reconcileAgent } from "../../services/agent-model";
import {
  AgentService,
  AgentSnapshot,
  emptyAgentSnapshot,
} from "../../services/agent-service";
import {
  type RegistrationId,
  type WorkspaceIdentityKey,
  WorkspaceIdentityKeySchema,
} from "../../services/identities";
import {
  LocalObservationService,
  RepoInfo,
} from "../../services/local-observation-service";
import {
  type ClearPrTarget,
  PrCacheService,
  WorkspacePrEntry,
} from "../../services/pr-cache-service";
import { defaultBranchCandidates } from "../../services/pr-discovery";
import { OpenPrChoice, type PrFacts } from "../../services/pr-model";
import {
  PrRefreshService,
  type RefreshKind,
} from "../../services/pr-refresh-service";
import {
  findWorkspaceSession,
  workspaceSessionTarget,
} from "../../services/session-identity";
import { TmuxPaneInfo, TmuxService } from "../../services/tmux";
import { workspaceIdentityKey } from "../lifecycle";
import { compareWorktreeOrder } from "../tree-helpers";
import { TmuxClientDiscovery, TmuxSessionInfo } from "../types";

/**
 * Scans publish in request order. Each scan takes its sequence number when it
 * starts, so `update` can refuse a result older than the one it shows while
 * still handing a superseded snapshot to the lifecycle that requested it.
 */
export const ObservedRepos = Schema.Struct({
  seq: Schema.Finite,
  repos: Schema.NullOr(Schema.mutable(Schema.Array(RepoInfo))),
});
export type ObservedRepos = typeof ObservedRepos.Type;
export const ObservedSessions = Schema.Struct({
  seq: Schema.Finite,
  sessions: Schema.mutable(Schema.Array(TmuxSessionInfo)),
  panes: Schema.ReadonlyMap(
    Schema.String,
    Schema.mutable(Schema.Array(TmuxPaneInfo)),
  ),
  failed: Schema.Boolean,
});
export type ObservedSessions = typeof ObservedSessions.Type;
export const ObservedClients = Schema.Struct({
  seq: Schema.Finite,
  discovery: TmuxClientDiscovery,
});
export type ObservedClients = typeof ObservedClients.Type;

interface TuiObservationApi {
  readonly nextSeq: Effect.Effect<number>;
  readonly repositories: Effect.Effect<ObservedRepos>;
  readonly sessions: Effect.Effect<ObservedSessions>;
  readonly clients: Effect.Effect<ObservedClients>;
}
export const TuiObservation = Context.Service<TuiObservationApi>(
  "wct/tui/TuiObservation",
);

export const TuiObservationLayer = Layer.effect(
  TuiObservation,
  Effect.gen(function* () {
    const observation = yield* LocalObservationService;
    const counter = yield* Ref.make(0);
    const nextSeq = Ref.updateAndGet(counter, (n) => n + 1);
    return TuiObservation.of({
      nextSeq,
      repositories: Effect.gen(function* () {
        const seq = yield* nextSeq;
        const repos = yield* observation.repositories.pipe(
          Effect.map((infos) =>
            infos.map((repo) => ({
              ...repo,
              worktrees: repo.worktrees.toSorted(compareWorktreeOrder),
            })),
          ),
          // Previous repos stay displayed; the next poll or watch event retries.
          Effect.orElseSucceed(() => null),
        );
        return { seq, repos };
      }),
      sessions: Effect.gen(function* () {
        const seq = yield* nextSeq;
        return yield* observation.sessions.pipe(
          Effect.map(({ sessions, panes }): ObservedSessions => ({
            seq,
            sessions,
            panes,
            failed: false,
          })),
          Effect.orElseSucceed((): ObservedSessions => ({
            seq,
            sessions: [],
            panes: new Map(),
            failed: true,
          })),
        );
      }),
      clients: Effect.gen(function* () {
        const seq = yield* nextSeq;
        const discovery = yield* observation.clients.pipe(
          Effect.map((clients): TmuxClientDiscovery => {
            const [only] = clients;
            if (clients.length === 0 || !only) return { type: "none" };
            if (clients.length === 1) return { type: "single", client: only };
            return { type: "multiple" };
          }),
          Effect.orElseSucceed((): TmuxClientDiscovery => ({ type: "error" })),
        );
        return { seq, discovery };
      }),
    });
  }),
);

/**
 * Acquisition waits are cancelled from input, so their signals live outside
 * the Model, keyed by Workspace Identity.
 */
interface WaitCancellationsApi {
  readonly register: (key: WorkspaceIdentityKey) => Effect.Effect<AbortSignal>;
  readonly release: (
    key: WorkspaceIdentityKey,
    signal: AbortSignal,
  ) => Effect.Effect<void>;
  readonly cancel: (key: WorkspaceIdentityKey) => Effect.Effect<void>;
  readonly cancelAll: Effect.Effect<void>;
}
export const WaitCancellations = Context.Service<WaitCancellationsApi>(
  "wct/tui/WaitCancellations",
);

export const WaitCancellationsLayer = Layer.sync(WaitCancellations, () => {
  const controllers = new Map<WorkspaceIdentityKey, AbortController>();
  let closing = false;
  return WaitCancellations.of({
    register: (key) =>
      Effect.sync(() => {
        const controller = new AbortController();
        controllers.set(key, controller);
        if (closing) controller.abort();
        return controller.signal;
      }),
    release: (key, signal) =>
      Effect.sync(() => {
        if (controllers.get(key)?.signal === signal) controllers.delete(key);
      }),
    cancel: (key) =>
      Effect.sync(() => {
        controllers.get(key)?.abort();
      }),
    cancelAll: Effect.sync(() => {
      // Quit cancels waits registered later too, so a preparing action cannot
      // reach a conflicting owner after the drain has started.
      closing = true;
      for (const controller of controllers.values()) controller.abort();
    }),
  });
});

export const PrState = Schema.Struct({
  associations: Schema.ReadonlyMap(
    WorkspaceIdentityKeySchema,
    WorkspacePrEntry,
  ),
  picker: Schema.optional(
    Schema.ReadonlyMap(
      Schema.String,
      Schema.Struct({
        loading: Schema.Boolean,
        hasMore: Schema.Boolean,
        error: Schema.optional(Schema.String),
      }),
    ),
  ),
  openPrs: Schema.ReadonlyMap(Schema.String, Schema.Array(OpenPrChoice)),
  errors: Schema.ReadonlyMap(Schema.String, Schema.String),
  refreshing: Schema.ReadonlySet(Schema.String),
});
export type PrState = typeof PrState.Type;

export const emptyPrState = (): PrState => ({
  associations: new Map(),
  picker: new Map(),
  openPrs: new Map(),
  errors: new Map(),
  refreshing: new Set(),
});

export interface PrHubApi {
  /** The latest state first, then every change. */
  readonly state: Stream.Stream<PrState>;
  readonly updateRepositories: (
    repos: readonly RepoInfo[],
  ) => Effect.Effect<void>;
  readonly refresh: (
    kind: RefreshKind,
    repoPath?: string,
  ) => Effect.Effect<void>;
  readonly setExplicit: (
    repoPath: string,
    branch: string,
    pr: PrFacts,
  ) => Effect.Effect<void, WctError>;
  readonly clearExplicit: (
    repoPath: string,
    branch: string,
    target: ClearPrTarget,
  ) => Effect.Effect<void, WctError>;
}
export const PrHub = Context.Service<PrHubApi>("wct/tui/PrHub");

interface HydratedRegistration {
  id: RegistrationId;
  branches: Map<string, "hydrated" | "suppressed">;
  openPrs: boolean;
  base?: string;
  cachedChoices?: { baseRepository: string; payload: OpenPrChoice[] };
}

function associationForBase(entry: WorkspacePrEntry, base: string | undefined) {
  if (!base) return entry;
  if (
    !entry.explicit &&
    entry.pr &&
    entry.pr.baseRepository.toLowerCase() !== base
  )
    return null;
  const candidates = entry.candidates.filter(
    (pr) => pr.baseRepository.toLowerCase() === base,
  );
  if (candidates.length === entry.candidates.length) return entry;
  return {
    ...entry,
    candidates,
    newerOpenPr: candidates.some(
      (pr) => pr.number === entry.newerOpenPr && pr.state === "OPEN",
    )
      ? entry.newerOpenPr
      : null,
  };
}

export const PrHubLayer = Layer.effect(
  PrHub,
  Effect.gen(function* () {
    const cache = yield* PrCacheService;
    const refreshService = yield* PrRefreshService;
    const pubsub = yield* PubSub.unbounded<PrState>({ replay: 1 });
    let current = emptyPrState();
    const publish = (next: PrState) => {
      current = next;
      PubSub.publishUnsafe(pubsub, next);
    };
    publish(current);
    const observe =
      <K extends keyof PrState>(field: K) =>
      (update: (previous: PrState[K]) => PrState[K]) =>
        publish({ ...current, [field]: update(current[field]) });
    const processed = new Map<string, HydratedRegistration>();
    const session = yield* refreshService.openSession({
      baseResolved: (path, id, base) => {
        const registration = processed.get(path);
        if (
          !registration ||
          registration.id !== id ||
          registration.base === base
        )
          return;
        registration.base = base;
        const choices = registration.cachedChoices;
        registration.cachedChoices = undefined;
        const openPrs = new Map(current.openPrs);
        if (choices?.baseRepository === base)
          openPrs.set(path, choices.payload);
        else openPrs.delete(path);
        const associations = new Map(current.associations);
        const prefix = workspaceIdentityKey(path, "");
        for (const [key, entry] of current.associations) {
          if (!key.startsWith(prefix)) continue;
          const scoped = associationForBase(entry, base);
          if (scoped) associations.set(key, scoped);
          else associations.delete(key);
        }
        publish({ ...current, openPrs, associations });
      },
      associations: observe("associations"),
      picker: (update) =>
        publish({
          ...current,
          picker: update(current.picker ?? new Map()),
        }),
      openPrs: observe("openPrs"),
      errors: observe("errors"),
      refreshing: observe("refreshing"),
    });

    const hydrate = (repos: readonly RepoInfo[]) =>
      Effect.gen(function* () {
        const reset = new Set<string>();
        const excluded = new Set<WorkspaceIdentityKey>();
        const formerDefaults = new Map<
          WorkspaceIdentityKey,
          WorkspacePrEntry
        >();
        const associations = new Map<WorkspaceIdentityKey, WorkspacePrEntry>();
        const openPrs = new Map<
          string,
          {
            registration: HydratedRegistration;
            baseRepository: string;
            payload: OpenPrChoice[];
          }
        >();
        const present = new Set(repos.map((repo) => repo.repoPath));
        for (const path of processed.keys()) {
          if (present.has(path)) continue;
          processed.delete(path);
          reset.add(path);
        }
        for (const repo of repos) {
          const previous = processed.get(repo.repoPath);
          const registration: HydratedRegistration =
            previous?.id === repo.id
              ? previous
              : { id: repo.id, branches: new Map(), openPrs: false };
          if (previous && previous !== registration) reset.add(repo.repoPath);
          processed.set(repo.repoPath, registration);
          const paths = new Map(
            repo.worktrees.map((wt) => [wt.branch, wt.path]),
          );
          // Refreshes can evict absent Workspaces while their persisted cache survives.
          for (const branch of registration.branches.keys())
            if (!paths.has(branch)) registration.branches.delete(branch);
          const branches: string[] = [];
          for (const branch of paths.keys()) {
            const status = registration.branches.get(branch);
            if (!status) {
              branches.push(branch);
            } else if (branch === repo.defaultBranch) {
              // Suppression applies even if another branch's cache read fails.
              registration.branches.set(branch, "suppressed");
            } else if (status === "suppressed") {
              branches.push(branch);
              const key = workspaceIdentityKey(repo.repoPath, branch);
              const entry = current.associations.get(key);
              if (entry && !entry.explicit && !entry.pr)
                formerDefaults.set(key, entry);
            }
          }
          const includeOpenPrs = !registration.openPrs;
          if (!includeOpenPrs && branches.length === 0) continue;
          const cached = yield* cache
            .getHydration(repo.repoPath, branches, includeOpenPrs)
            .pipe(Effect.option);
          if (cached._tag === "None") continue;
          if (includeOpenPrs && cached.value.openPrs) {
            const { baseRepository, payload } = cached.value.openPrs;
            const choices = {
              baseRepository,
              payload: payload.map((pr) => ({ ...pr, baseRepository })),
            };
            if (!registration.base) registration.cachedChoices = choices;
            else if (registration.base === choices.baseRepository)
              openPrs.set(repo.repoPath, { registration, ...choices });
          }
          for (const { branch, cached: saved } of cached.value.workspaces) {
            if (!saved) continue;
            if (
              registration.branches.get(branch) === "suppressed" &&
              !saved.explicit &&
              saved.pr
            ) {
              const path = paths.get(branch);
              if (!path) continue;
              const matches = yield* session.matchesPushDestination(
                path,
                branch,
                saved.pr,
              );
              if (!matches) continue;
            }
            const entry =
              branch === repo.defaultBranch
                ? defaultBranchCandidates(saved)
                : saved;
            if (
              branch === repo.defaultBranch &&
              !entry.explicit &&
              !entry.candidates.length
            )
              continue;
            associations.set(
              workspaceIdentityKey(repo.repoPath, branch),
              entry,
            );
          }
          registration.openPrs = true;
          for (const branch of branches)
            registration.branches.set(
              branch,
              branch === repo.defaultBranch ? "suppressed" : "hydrated",
            );
        }
        for (const repo of repos) {
          if (repo.defaultBranch) {
            const key = workspaceIdentityKey(repo.repoPath, repo.defaultBranch);
            const entry = current.associations.get(key);
            if (!entry || entry.explicit || reset.has(repo.repoPath)) continue;
            const choices = defaultBranchCandidates(entry);
            if (choices === entry) continue;
            excluded.add(key);
            if (choices.candidates.length) associations.set(key, choices);
          }
        }
        if (
          reset.size === 0 &&
          excluded.size === 0 &&
          associations.size === 0 &&
          openPrs.size === 0
        )
          return;
        const nextAssociations = new Map(
          [...current.associations].filter(
            ([key]) =>
              !excluded.has(key) && !reset.has(key.slice(0, key.indexOf("\0"))),
          ),
        );
        for (const [key, entry] of associations) {
          const existing = nextAssociations.get(key);
          // A refresh or explicit selection can supersede the former default's
          // candidate list while the cache read is pending.
          if (
            existing &&
            (existing !== formerDefaults.get(key) ||
              !entry.pr ||
              entry.fetchedAt < existing.fetchedAt)
          )
            continue;
          const path = key.slice(0, key.indexOf("\0"));
          const scoped = associationForBase(entry, processed.get(path)?.base);
          if (scoped) nextAssociations.set(key, scoped);
        }
        const nextOpenPrs = new Map(current.openPrs);
        for (const path of reset) nextOpenPrs.delete(path);
        // Later hydration reads can yield while the picker changes repositories.
        for (const [key, { registration, baseRepository, payload }] of openPrs)
          if (
            processed.get(key) === registration &&
            registration.base === baseRepository &&
            !nextOpenPrs.has(key)
          )
            nextOpenPrs.set(key, payload);
        publish({
          ...current,
          associations: nextAssociations,
          openPrs: nextOpenPrs,
        });
      });

    return PrHub.of({
      state: Stream.fromPubSub(pubsub),
      updateRepositories: (repos) => {
        const branches = repos.map((repo) => ({
          ...repo,
          worktrees: repo.worktrees.filter((wt) => !wt.isDetached),
        }));
        return Effect.andThen(
          hydrate(branches),
          session.updateRepositories(branches),
        );
      },
      refresh: (kind, repoPath) => session.refresh(kind, repoPath),
      setExplicit: (repoPath, branch, pr) =>
        session.setExplicit(repoPath, branch, pr),
      clearExplicit: (repoPath, branch, target) =>
        session.clearExplicit(repoPath, branch, target),
    });
  }),
);

export const AgentObservation = Schema.Struct({
  snapshot: AgentSnapshot,
  now: Schema.Finite,
});
export type AgentObservation = typeof AgentObservation.Type;

interface AgentObserverApi {
  /** Observes `targets` about once a second, starting from the last snapshot. */
  readonly observe: (
    targets: ReadonlySet<string>,
  ) => Stream.Stream<AgentObservation>;
  readonly verifyGeneration: (
    repos: readonly RepoInfo[],
    paneId: string,
    generation: string,
  ) => Effect.Effect<boolean>;
}
export const AgentObserver = Context.Service<AgentObserverApi>(
  "wct/tui/AgentObserver",
);

// Reasons that mean the generation was not re-established by process
// inspection during this observation.
const UNVERIFIED_REASONS = new Set([
  "discovery_unavailable",
  "process_inspection_unavailable",
  "validation_unavailable",
  "arguments_unavailable",
  "runtime_unavailable",
]);

export function agentSessionNames(
  repos: readonly RepoInfo[],
  sessions: readonly TmuxSessionInfo[],
): string[] {
  return [
    ...new Set(
      repos.flatMap((repo) =>
        repo.worktrees.flatMap((worktree) => {
          const session = findWorkspaceSession(
            sessions,
            workspaceSessionTarget(repo.repoPath, worktree),
          );
          return session ? [session.name] : [];
        }),
      ),
    ),
  ].sort();
}

export const AgentObserverLayer = Layer.effect(
  AgentObserver,
  Effect.gen(function* () {
    const agents = yield* AgentService;
    const tmux = yield* TmuxService;
    const latest = yield* Ref.make(emptyAgentSnapshot());
    const cycle = (targets: ReadonlySet<string>) =>
      Effect.gen(function* () {
        const previous = yield* Ref.get(latest);
        const next = yield* agents.observe(targets, previous).pipe(
          Effect.catchDefect(() =>
            Clock.currentTimeMillis.pipe(
              Effect.map((now): AgentSnapshot => ({
                memberships: previous.memberships,
                observations: new Map(
                  [...previous.observations].map(([id, prior]) => [
                    id,
                    reconcileAgent(
                      prior,
                      prior.agent,
                      prior.generation,
                      undefined,
                      now,
                      "runtime_unavailable",
                    ),
                  ]),
                ),
              })),
            ),
          ),
        );
        yield* Ref.set(latest, next);
        const now = yield* Clock.currentTimeMillis;
        return { snapshot: next, now };
      });
    return AgentObserver.of({
      // Cycles start a second apart; one that overruns starts the next at once.
      observe: (targets) =>
        Stream.unwrap(
          Effect.map(Ref.make<number | null>(null), (lastStart) =>
            Stream.fromEffectRepeat(
              Effect.gen(function* () {
                const previous = yield* Ref.get(lastStart);
                if (previous !== null) {
                  const now = yield* Clock.currentTimeMillis;
                  yield* Effect.sleep(Math.max(0, previous + 1000 - now));
                }
                yield* Ref.set(lastStart, yield* Clock.currentTimeMillis);
                return yield* cycle(targets);
              }),
            ),
          ),
        ),
      verifyGeneration: (repos, paneId, generation) =>
        Effect.gen(function* () {
          // Observe every registered session: the service evicts cached
          // evidence for panes outside the requested set.
          const owned = yield* tmux.listSessions;
          const sessions = new Set(agentSessionNames(repos, owned ?? []));
          const snapshot = yield* agents.observe(
            sessions,
            emptyAgentSnapshot(),
          );
          const observation = snapshot.observations.get(paneId);
          // A capture error takes precedence over validation_unavailable in
          // the reported reason, so it can hide a skipped post-capture recheck.
          return (
            observation?.generation === generation &&
            !UNVERIFIED_REASONS.has(observation.reason) &&
            !observation.reason.startsWith("capture_")
          );
        }).pipe(Effect.orElseSucceed(() => false)),
    });
  }),
);
