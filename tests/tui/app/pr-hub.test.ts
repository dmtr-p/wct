import { Database } from "bun:sqlite";
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, Layer, ManagedRuntime, Option, Stream } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { commandError, type WctError } from "../../../src/errors";
import { runMigrations } from "../../../src/services/db";
import { GitHubService } from "../../../src/services/github-service";
import {
  RegistrationId,
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
} from "../../../src/services/identities";
import type { RepoInfo } from "../../../src/services/local-observation-service";
import {
  type ExplicitPrAssociation,
  livePrCacheService,
  PrCacheService,
  type PrCacheServiceApi,
  type PrDiscoverySnapshot,
  sqlGetOpenPrs,
  sqlGetWorkspace,
  sqlSetOpenPrs,
  type WorkspacePrEntry,
} from "../../../src/services/pr-cache-service";
import { normalizeGhPr } from "../../../src/services/pr-discovery";
import type { OpenPrChoice, PrFacts } from "../../../src/services/pr-model";
import {
  makePrRefreshService,
  PrRefreshService,
  type RefreshKind,
} from "../../../src/services/pr-refresh-service";
import {
  PrHub,
  type PrHubApi,
  PrHubLayer,
  type PrState,
} from "../../../src/tui/app/services";

vi.mock("../../../src/services/pr-discovery", async () => ({
  ...(await vi.importActual<
    typeof import("../../../src/services/pr-discovery")
  >("../../../src/services/pr-discovery")),
  resolvePushDestination: (_cwd: string, branch: string) =>
    Effect.promise(async () => {
      activeDestinations++;
      peakDestinations = Math.max(peakDestinations, activeDestinations);
      try {
        if (destinationGate) await destinationGate;
      } finally {
        activeDestinations--;
      }
    }).pipe(
      Effect.flatMap(() =>
        failWorkspaceReads
          ? Effect.fail(commandError("pr_error", "workspace unavailable"))
          : Effect.succeed(
              branch === "unknown"
                ? null
                : (destinations.get(branch) ?? {
                    repository: "fork/repo",
                    branch,
                  }),
            ),
      ),
    ),
}));
vi.mock("../../../src/services/pr-details", () => ({
  fetchPrDetails: (
    _cwd: string,
    _base: string,
    prs: PrFacts[],
    includeReviews: (pr: PrFacts) => boolean,
  ) =>
    Effect.sync(() => {
      detailCalls.push(prs.map((pr) => pr.number));
      reviewCalls.push(
        ...prs
          .filter((pr) => pr.state === "OPEN" && includeReviews(pr))
          .map((pr) => pr.number),
      );
      return prs.map((pr) => ({
        ...pr,
        checks: [],
        checksComplete: !(detailError ?? detailErrors.get(pr.number)),
        lastError: detailError ?? detailErrors.get(pr.number) ?? null,
      }));
    }),
}));

function rawPr(
  number: number,
  state = "OPEN",
  branch = "feature",
  head = "fork/repo",
  headOid: string | null = `oid-${number}`,
) {
  return {
    number,
    state,
    title: `PR ${number}`,
    headRefName: branch,
    headRepository: { nameWithOwner: head },
    headRefOid: headOid,
    updatedAt: new Date(Date.now() + number).toISOString(),
  };
}

let history: ReturnType<typeof rawPr>[];
let listError: string | null;
let detailError: string | null;
let getError: string | null;
let base: string;
let holdList: Promise<void> | null;
let heldRepo: string | null;
let failDiscoveryWrites: boolean;
let removedRegistration: boolean;
let failWorkspaceReads: boolean;
let discoveryWrites: number;
let baseError: string | null;
let destinationGate: Promise<void> | null;
const destinations = new Map<string, { repository: string; branch: string }>();
let activeDestinations: number;
let peakDestinations: number;
const detailErrors = new Map<number, string>();
const detailCalls: number[][] = [];
const reviewCalls: number[] = [];
const discoveryCache = new Map<string, PrDiscoverySnapshot>();
const openCache = new Map<string, OpenPrChoice[]>();
const workspaceCache = new Map<WorkspaceIdentityKey, WorkspacePrEntry>();
const explicitCache = new Map<WorkspaceIdentityKey, ExplicitPrAssociation>();
const key = workspaceIdentityKey;

const baseRead = vi.fn<GitHubService["resolveBaseRepo"]>(() =>
  Effect.suspend(() =>
    baseError
      ? Effect.fail(commandError("pr_error", baseError))
      : Effect.succeed(base),
  ),
);
const get = vi.fn((_cwd: string, _base: string, number: number) =>
  Effect.suspend(() =>
    getError
      ? Effect.fail(commandError("pr_error", getError))
      : Effect.succeed(
          history.find((pr) => pr.number === number) ?? rawPr(number, "MERGED"),
        ),
  ),
);
const batchGet = vi.fn(
  (cwd: string, repository: string, numbers: readonly number[]) =>
    Effect.forEach(
      numbers,
      (number) =>
        get(cwd, repository, number).pipe(
          Effect.map((raw) => ({ number, raw, error: null as string | null })),
          Effect.catch((error) =>
            Effect.succeed({ number, raw: null, error: error.message }),
          ),
        ),
      { concurrency: 1 },
    ),
);
const branchHistory = vi.fn(
  (branch: string): Effect.Effect<unknown[], WctError> =>
    Effect.succeed(
      history
        .filter((pr) => pr.headRefName === branch)
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, 20),
    ),
);
const list = vi.fn<GitHubService["listBranchPrs"]>(
  (cwd, _base, branches, openOnly) =>
    Effect.gen(function* () {
      if (holdList && (!heldRepo || heldRepo === cwd))
        yield* Effect.promise(() => holdList ?? Promise.resolve());
      if (listError) return yield* commandError("pr_error", listError);
      const results = new Map<string, { nodes: unknown[]; error?: string }>();
      for (const head of branches)
        results.set(
          head,
          yield* branchHistory(head).pipe(
            Effect.match({
              onSuccess: (nodes) => ({
                nodes: openOnly?.has(head)
                  ? nodes.filter(
                      (node) => (node as { state: string }).state === "OPEN",
                    )
                  : nodes,
              }),
              onFailure: (error) => ({ nodes: [], error: error.message }),
            }),
          ),
        );
      return results;
    }),
);
const picker = vi.fn<GitHubService["listOpenPrs"]>(() =>
  Effect.succeed({
    nodes: history
      .filter((pr) => pr.state === "OPEN")
      .map(({ number, title, state, headRefName }) => ({
        number,
        title,
        state,
        headRefName,
      })),
  }),
);
const supportsRepository = vi.fn<GitHubService["supportsRepository"]>(() =>
  Effect.succeed(true),
);
const github = GitHubService.of({
  supportsRepository,
  isGhInstalled: Effect.succeed(true),
  resolvePr: () =>
    Effect.succeed({
      branch: "feature",
      prNumber: 1,
      isCrossRepository: false,
    }),
  addForkRemote: () => Effect.void,
  fetchBranch: () => Effect.void,
  openPrInBrowser: () => Effect.void,
  findRemoteForRepo: () => Effect.succeed(null),
  resolveBaseRepo: baseRead,
  listBranchPrs: list,
  listOpenPrs: picker,
  getRawPrs: batchGet,
});

const hydrationRead = vi.fn<PrCacheServiceApi["getHydration"]>(
  (path, branches, includeOpenPrs) =>
    Effect.sync(() => {
      const choices = includeOpenPrs ? openCache.get(path) : undefined;
      return {
        workspaces: branches.map((branch) => ({
          branch,
          cached: workspaceCache.get(key(path, branch)) ?? null,
        })),
        openPrs: choices
          ? {
              baseRepository: "base/repo",
              payload: choices,
              fetchedAt: 1,
              lastError: null,
            }
          : null,
      };
    }),
);
const cache = PrCacheService.of({
  ...livePrCacheService,
  withWriteBatch: (writes) => writes,
  getHydration: hydrationRead,
  getWorkspaceInputs: (path, branches) =>
    Effect.sync(() =>
      branches.map((branch) => ({
        branch,
        explicit: explicitCache.get(key(path, branch)) ?? null,
        cached: workspaceCache.get(key(path, branch)) ?? null,
      })),
    ),
  getDiscovery: (path) => Effect.sync(() => discoveryCache.get(path) ?? null),
  setDiscovery: (path, snapshot) =>
    Effect.sync(() => {
      discoveryWrites++;
      if (failDiscoveryWrites) throw new Error("cache write failed");
      if (removedRegistration) return false;
      discoveryCache.set(path, snapshot);
      return true;
    }),
  setWorkspace: (path, branch, entry) =>
    Effect.sync(() => {
      workspaceCache.set(key(path, branch), entry);
    }),
  setWorkspaceError: (path, branch, message) =>
    Effect.sync(() => {
      const entry = workspaceCache.get(key(path, branch));
      if (entry)
        workspaceCache.set(key(path, branch), { ...entry, lastError: message });
    }),
  setExplicit: (path, branch, association) =>
    Effect.sync(() => {
      explicitCache.set(key(path, branch), association);
    }),
  clearExplicit: (path, branch) =>
    Effect.sync(() => {
      explicitCache.delete(key(path, branch));
    }),
  setOpenPrs: (path, prs) =>
    Effect.sync(() => {
      openCache.set(path, prs);
    }),
  pruneWorkspaces: (path, branches) =>
    Effect.sync(() => {
      for (const identity of explicitCache.keys())
        if (
          identity.startsWith(key(path, "")) &&
          !branches.includes(identity.slice(path.length + 1))
        )
          explicitCache.delete(identity);
    }),
});

function repo(path = "/tmp/repo", branches: string[] = []): RepoInfo {
  return {
    id: RegistrationId(path),
    repoPath: path,
    project: "same-name",
    profileNames: [],
    worktrees: branches.map((branch) => ({
      branch,
      path: `${path}/${branch}`,
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    })),
  };
}

function repoWithMainWorktree(branch = "feature"): RepoInfo {
  const result = repo("/tmp/repo", [branch, "second"]);
  return {
    ...result,
    worktrees: result.worktrees.map((wt, index) =>
      index === 0 ? { ...wt, path: result.repoPath, isMainWorktree: true } : wt,
    ),
  };
}

function prData(state: PrState) {
  const data = new Map<WorkspaceIdentityKey, PrFacts>();
  for (const [identity, entry] of state.associations)
    if (entry.pr)
      data.set(identity, {
        ...entry.pr,
        lastError: entry.lastError ?? entry.pr.lastError,
      });
  return data;
}

const runtimes = new Set<ManagedRuntime.ManagedRuntime<PrHubApi, never>>();

function mount(repos: RepoInfo[], prCache: PrCacheServiceApi = cache) {
  const runtime = ManagedRuntime.make(
    PrHubLayer.pipe(
      Layer.provide(Layer.effect(PrRefreshService, makePrRefreshService)),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(GitHubService, github),
          Layer.succeed(PrCacheService, prCache),
          BunServices.layer,
        ),
      ),
    ),
  );
  runtimes.add(runtime);
  const pending = new Set<Promise<unknown>>();
  const run = <A, E>(effect: Effect.Effect<A, E, PrHubApi>) => {
    const promise = runtime.runPromise(effect);
    pending.add(promise);
    const done = () => pending.delete(promise);
    void promise.then(done, done);
    return promise;
  };
  const state = async () =>
    Option.getOrThrow(
      await runtime.runPromise(PrHub.use((hub) => Stream.runHead(hub.state))),
    );
  const hub = {
    update: (next: RepoInfo[]) =>
      run(PrHub.use((h) => h.updateRepositories(next))),
    forkUpdate: (next: RepoInfo[]) =>
      runtime.runFork(PrHub.use((h) => h.updateRepositories(next))),
    refresh: (kind: RefreshKind = "manual", repoPath?: string) =>
      run(PrHub.use((h) => h.refresh(kind, repoPath))),
    forkRefresh: (kind: RefreshKind, repoPath?: string) =>
      runtime.runFork(PrHub.use((h) => h.refresh(kind, repoPath))),
    setExplicit: (repoPath: string, branch: string, pr: PrFacts) =>
      run(
        PrHub.use((h) =>
          h.setExplicit(repoPath, branch, pr, RegistrationId(repoPath)),
        ),
      ),
    clearExplicit: (repoPath: string, branch: string) =>
      run(
        PrHub.use((h) =>
          h.clearExplicit(repoPath, branch, {
            registrationId: RegistrationId(repoPath),
            link: explicitCache.get(key(repoPath, branch)) ?? {
              baseRepository: base,
              number: 1,
            },
          }),
        ),
      ),
    state,
    prData: async () => prData(await state()),
    waitForIdle: () =>
      vi.waitFor(
        async () => {
          await Promise.allSettled(pending);
          expect(pending.size).toBe(0);
          expect((await state()).refreshing.size).toBe(0);
        },
        { interval: 1 },
      ),
    close: async () => {
      runtimes.delete(runtime);
      await runtime.dispose();
    },
  };
  void hub.update(repos);
  return hub;
}
type Hub = ReturnType<typeof mount>;

async function poll(hub: Hub) {
  vi.advanceTimersByTime(120_000);
  await hub.refresh("poll");
  await hub.waitForIdle();
}

function cachedWorkspace(
  number: number,
  branch = "feature",
  state: "MERGED" | "OPEN" = "MERGED",
): WorkspacePrEntry {
  const pr = normalizeGhPr(rawPr(number, state, branch), "base/repo", 1);
  if (!pr) throw new Error("Invalid fixture");
  return {
    pr,
    candidates: state === "OPEN" ? [pr] : [],
    newerOpenPr: null,
    fetchedAt: 1,
    lastError: null,
  };
}

function cachedChoice(number: number): OpenPrChoice {
  return {
    baseRepository: "base/repo",
    number,
    title: `Cached PR ${number}`,
    state: "OPEN",
    headRefName: "feature",
  };
}

function gate() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function holdHydration(path: string) {
  const started = gate();
  const held = gate();
  const delayed: PrCacheServiceApi = {
    ...cache,
    getHydration: (repoPath, branches, includeOpenPrs) =>
      hydrationRead(repoPath, branches, includeOpenPrs).pipe(
        Effect.tap(() =>
          repoPath === path
            ? Effect.promise(() => {
                started.release();
                return held.promise;
              })
            : Effect.void,
        ),
      ),
  };
  return { cache: delayed, started: started.promise, release: held.release };
}

beforeEach(() => {
  supportsRepository.mockReset();
  vi.useFakeTimers({ toFake: ["Date"] });
  history = [];
  listError = detailError = getError = baseError = null;
  destinationGate = null;
  destinations.clear();
  activeDestinations = peakDestinations = 0;
  base = "base/repo";
  holdList = null;
  heldRepo = null;
  failDiscoveryWrites = removedRegistration = failWorkspaceReads = false;
  discoveryWrites = 0;
  detailErrors.clear();
  detailCalls.length = 0;
  reviewCalls.length = 0;
  discoveryCache.clear();
  openCache.clear();
  workspaceCache.clear();
  explicitCache.clear();
  for (const mock of [
    baseRead,
    batchGet,
    hydrationRead,
    list,
    branchHistory,
    picker,
    get,
  ])
    mock.mockClear();
});

afterEach(async () => {
  holdList = null;
  destinationGate = null;
  await Promise.all([...runtimes].map((runtime) => runtime.dispose()));
  runtimes.clear();
  vi.useRealTimers();
});

describe("PrHub hydration", () => {
  test("holds saved associations until support is confirmed", async () => {
    const path = "/tmp/repo";
    const held = gate();
    const saved = cachedWorkspace(7);
    workspaceCache.set(key(path, "feature"), saved);
    supportsRepository.mockReturnValueOnce(
      Effect.promise(() => held.promise).pipe(Effect.as(false)),
    );
    const hub = mount([repo(path, ["feature"])]);
    try {
      await vi.waitFor(() => expect(supportsRepository).toHaveBeenCalled());
      expect((await hub.state()).associations.size).toBe(0);
    } finally {
      held.release();
    }
    await hub.waitForIdle();
    expect((await hub.state()).associations.size).toBe(0);
    expect(workspaceCache.get(key(path, "feature"))).toBe(saved);
  });

  test("an unchanged scan cannot restore a saved link after a failed read and unsupported check", async () => {
    const path = "/tmp/repo";
    const project = repo(path, ["feature"]);
    const identity = key(path, "feature");
    const saved = { ...cachedWorkspace(7), explicit: true };
    workspaceCache.set(identity, saved);
    hydrationRead.mockReturnValueOnce(
      Effect.fail(commandError("pr_cache_error", "unavailable")),
    );
    supportsRepository.mockReturnValueOnce(Effect.succeed(false));
    const hub = mount([project]);
    await hub.waitForIdle();
    await hub.update([project]);
    expect((await hub.state()).associations.has(identity)).toBe(false);
    expect(workspaceCache.get(identity)).toBe(saved);
    baseError = "offline";
    await hub.refresh("manual");
    expect((await hub.prData()).get(identity)?.number).toBe(7);
  });

  test("recovers saved associations on a poll without a registry scan while GitHub is offline", async () => {
    const path = "/tmp/repo";
    const identity = key(path, "feature");
    workspaceCache.set(identity, cachedWorkspace(7));
    baseError = "offline";
    supportsRepository.mockReturnValueOnce(Effect.succeed(false));
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    expect((await hub.prData()).has(identity)).toBe(false);
    await poll(hub);
    expect((await hub.prData()).get(identity)?.number).toBe(7);
    expect((await hub.state()).errors.get(path)).toContain("offline");
  });

  test("offline recovery respects the last base verified by the picker", async () => {
    const path = "/tmp/repo";
    const identity = key(path, "feature");
    workspaceCache.set(identity, cachedWorkspace(7));
    baseError = "offline";
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    expect((await hub.prData()).get(identity)?.number).toBe(7);
    baseError = null;
    base = "different/repo";
    await hub.refresh("pickerRefresh", path);
    expect((await hub.prData()).has(identity)).toBe(false);
    supportsRepository.mockReturnValueOnce(Effect.succeed(false));
    await hub.refresh("manual");
    baseError = "offline again";
    await hub.refresh("manual");
    expect((await hub.prData()).has(identity)).toBe(false);
    expect(workspaceCache.get(identity)?.pr?.number).toBe(7);
  });

  test("a poll retries a failed recovery read for a former default", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const identity = key(project.repoPath, "second");
    workspaceCache.set(identity, cachedWorkspace(7, "second"));
    baseError = "offline";
    supportsRepository.mockReturnValueOnce(Effect.succeed(false));
    const hub = mount([project]);
    await hub.waitForIdle();
    hydrationRead.mockReturnValueOnce(
      Effect.fail(commandError("pr_cache_error", "busy")),
    );
    await hub.update([{ ...project, defaultBranch: "feature" }]);
    expect((await hub.prData()).has(identity)).toBe(false);
    await poll(hub);
    expect((await hub.prData()).get(identity)?.number).toBe(7);
  });

  test("verifies a former default when remote inspection recovers offline", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const identity = key(project.repoPath, "second");
    workspaceCache.set(identity, cachedWorkspace(7, "second"));
    baseError = "offline";
    supportsRepository.mockReturnValueOnce(
      Effect.fail(commandError("pr_error", "inspection failed")),
    );
    const hub = mount([project]);
    await hub.waitForIdle();
    await hub.update([{ ...project, defaultBranch: "feature" }]);
    expect((await hub.prData()).get(identity)?.number).toBe(7);
  });

  test("an interrupted registration replacement releases the original pending associations", async () => {
    const path = "/tmp/repo";
    const project = repo(path, ["feature"]);
    const other = repo("/tmp/other");
    const held = holdHydration(other.repoPath);
    const inspection = gate();
    baseError = "offline";
    workspaceCache.set(key(path, "feature"), cachedWorkspace(7));
    supportsRepository.mockReturnValueOnce(
      Effect.promise(() => inspection.promise).pipe(Effect.as(true)),
    );
    const hub = mount([project], held.cache);
    await vi.waitFor(() => expect(supportsRepository).toHaveBeenCalled());
    const update = hub.forkUpdate([
      { ...project, id: RegistrationId("replacement") },
      other,
    ]);
    try {
      await held.started;
      inspection.release();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect((await hub.prData()).has(key(path, "feature"))).toBe(false);
      await Effect.runPromise(Fiber.interrupt(update));
    } finally {
      inspection.release();
      held.release();
    }
    await hub.waitForIdle();
    expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(7);
  });

  test("does not read the cache or GitHub for an empty registry", async () => {
    const hub = mount([]);
    await hub.waitForIdle();
    expect(list).not.toHaveBeenCalled();
    expect(hydrationRead).not.toHaveBeenCalled();
    expect((await hub.state()).associations.size).toBe(0);
  });

  test("only hydrates a (detached) branch when Git reports a named branch", async () => {
    const path = "/tmp/repo";
    const named = repo(path, ["(detached)"]);
    const hub = mount([
      {
        ...named,
        worktrees: named.worktrees.map((wt) => ({ ...wt, isDetached: true })),
      },
    ]);
    await hub.waitForIdle();
    expect(hydrationRead.mock.calls).toEqual([[path, [], true]]);
    await hub.update([named]);
    await hub.waitForIdle();
    expect(hydrationRead).toHaveBeenLastCalledWith(path, ["(detached)"], false);
  });

  test.each(["hit", "miss"])(
    "hydrates a cache %s once across startup and unchanged registry scans",
    async (result) => {
      const path = "/tmp/repo";
      const branches = Array.from({ length: 20 }, (_, i) => `branch-${i}`);
      if (result === "hit") {
        for (const branch of branches)
          workspaceCache.set(key(path, branch), cachedWorkspace(1, branch));
        openCache.set(path, [cachedChoice(1)]);
      }
      listError = "offline";
      const hub = mount([repo(path, branches)]);
      await hub.waitForIdle();
      expect(hydrationRead.mock.calls).toEqual([[path, branches, true]]);
      const { associations, openPrs } = await hub.state();
      for (let index = 0; index < 3; index++) {
        vi.advanceTimersByTime(5000);
        void hub.update([
          { ...repo(path, branches), project: `renamed-${index}` },
        ]);
        await hub.waitForIdle();
      }
      expect(hydrationRead).toHaveBeenCalledTimes(1);
      const after = await hub.state();
      expect(after.associations).toBe(associations);
      expect(after.openPrs).toBe(openPrs);
      expect(associations.size).toBe(result === "hit" ? 20 : 0);
      expect(openPrs.get(path)).toEqual(
        result === "hit" ? [cachedChoice(1)] : undefined,
      );
    },
  );

  test("hydrates only new Workspaces and registrations while preserving in-memory facts", async () => {
    const path = "/tmp/repo";
    workspaceCache.set(key(path, "feature"), cachedWorkspace(1));
    openCache.set(path, [cachedChoice(1)]);
    listError = "offline";
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    workspaceCache.set(key(path, "feature"), cachedWorkspace(99));
    openCache.set(path, [cachedChoice(99)]);
    workspaceCache.set(key(path, "new"), cachedWorkspace(2, "new"));
    workspaceCache.set(key("/tmp/other", "feature"), cachedWorkspace(3));
    openCache.set("/tmp/other", [cachedChoice(3)]);
    const held = gate();
    holdList = held.promise;
    void hub.update([
      repo(path, ["feature", "new"]),
      repo("/tmp/other", ["feature"]),
    ]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    expect(hydrationRead.mock.calls).toEqual([
      [path, ["feature"], true],
      [path, ["new"], false],
      ["/tmp/other", ["feature"], true],
    ]);
    const data = await hub.prData();
    expect(data.get(key(path, "feature"))?.number).toBe(1);
    expect(data.get(key(path, "new"))?.number).toBe(2);
    expect(data.get(key("/tmp/other", "feature"))?.number).toBe(3);
    const { openPrs } = await hub.state();
    expect(openPrs.get(path)).toEqual([cachedChoice(1)]);
    expect(openPrs.get("/tmp/other")).toEqual([cachedChoice(3)]);
    held.release();
    await hub.waitForIdle();
  });

  test.each([true, false])(
    "rehydrates reappearing Workspaces while offline (inspection failure: %s)",
    async (inspectionFailure) => {
      const path = "/tmp/repo";
      history = [rawPr(1)];
      const hub = mount([repo(path, ["feature"])]);
      await hub.waitForIdle();
      expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(1);
      void hub.update([
        {
          ...repo(path),
          ...(inspectionFailure
            ? { error: "Failed to inspect repository" }
            : {}),
        },
      ]);
      await hub.waitForIdle();
      // A failed inspection cannot tell whether the Workspace still exists.
      expect((await hub.state()).associations.has(key(path, "feature"))).toBe(
        inspectionFailure,
      );
      if (!inspectionFailure) {
        // Another TUI can populate the cache after successful removal prunes it.
        workspaceCache.clear();
        workspaceCache.set(key(path, "feature"), cachedWorkspace(2));
      }
      vi.advanceTimersByTime(31_000);
      listError = "offline";
      void hub.update([repo(path, ["feature"])]);
      await hub.waitForIdle();
      expect(hydrationRead.mock.calls).toEqual([
        [path, ["feature"], true],
        [path, ["feature"], false],
      ]);
      expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(
        inspectionFailure ? 1 : 2,
      );
      expect((await hub.state()).errors.get(path)).toContain("offline");
      void hub.update([repo(path, ["feature"])]);
      await hub.waitForIdle();
      expect(hydrationRead).toHaveBeenCalledTimes(2);
    },
  );

  test.each(["saves", "clears"])(
    "adopts a link another session %s during a failed inspection while offline",
    async (action) => {
      const path = "/tmp/repo";
      const id = key(path, "feature");
      const link = (number: number) => ({ baseRepository: base, number });
      const explicit = (number: number) => ({
        ...cachedWorkspace(number),
        explicit: true,
        link: link(number),
      });
      history = [rawPr(1)];
      explicitCache.set(id, link(1));
      workspaceCache.set(id, explicit(1));
      const hub = mount([repo(path, ["feature"])]);
      await hub.waitForIdle();
      expect((await hub.state()).associations.get(id)?.link?.number).toBe(1);
      void hub.update([{ ...repo(path), error: "Failed to inspect" }]);
      await hub.waitForIdle();
      expect((await hub.state()).associations.get(id)?.link?.number).toBe(1);
      if (action === "saves") {
        explicitCache.set(id, link(2));
        workspaceCache.set(id, explicit(2));
      } else {
        explicitCache.delete(id);
        workspaceCache.delete(id);
      }
      vi.advanceTimersByTime(31_000);
      listError = "offline";
      void hub.update([repo(path, ["feature"])]);
      await hub.waitForIdle();
      const recovered = (await hub.state()).associations.get(id);
      expect(recovered?.link?.number).toBe(action === "saves" ? 2 : undefined);
      if (action === "saves") expect(recovered?.pr?.number).toBe(2);
    },
  );

  test("a former default drops a link cleared during a failed inspection while offline", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const path = project.repoPath;
    const id = key(path, "second");
    const link = { baseRepository: base, number: 1 };
    history = [rawPr(1)];
    explicitCache.set(id, link);
    workspaceCache.set(id, { ...cachedWorkspace(1), explicit: true, link });
    const hub = mount([project]);
    await hub.waitForIdle();
    const renamed = { ...project, defaultBranch: "feature" };
    void hub.update([renamed]);
    await hub.waitForIdle();
    expect((await hub.state()).associations.get(id)?.link?.number).toBe(1);
    void hub.update([
      { ...renamed, worktrees: [], error: "Failed to inspect" },
    ]);
    await hub.waitForIdle();
    explicitCache.delete(id);
    workspaceCache.set(id, cachedWorkspace(7, "second"));
    vi.advanceTimersByTime(31_000);
    listError = "offline";
    void hub.update([renamed]);
    await hub.waitForIdle();
    const recovered = (await hub.state()).associations.get(id);
    expect(recovered?.link).toBeUndefined();
    expect(recovered?.pr?.number).toBe(7);
  });

  test.each([true, false])(
    "resets hydration on re-registration (observed removal: %s)",
    async (observeRemoval) => {
      const path = "/tmp/repo";
      workspaceCache.set(key(path, "feature"), cachedWorkspace(1));
      workspaceCache.set(key(path, "old"), cachedWorkspace(9, "old"));
      openCache.set(path, [cachedChoice(1)]);
      listError = "offline";
      const hub = mount([repo(path, ["feature", "old"])]);
      await hub.waitForIdle();
      if (observeRemoval) {
        void hub.update([]);
        await hub.waitForIdle();
        const removed = await hub.state();
        expect(removed.associations.size).toBe(0);
        expect(removed.openPrs.size).toBe(0);
      }
      workspaceCache.clear();
      workspaceCache.set(key(path, "feature"), cachedWorkspace(2));
      openCache.set(path, [cachedChoice(2)]);
      const held = gate();
      holdList = held.promise;
      void hub.update([
        { ...repo(path, ["feature"]), id: RegistrationId("new-registration") },
      ]);
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
      expect(hydrationRead.mock.calls).toEqual([
        [path, ["feature", "old"], true],
        [path, ["feature"], true],
      ]);
      expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(2);
      const state = await hub.state();
      expect(state.associations.has(key(path, "old"))).toBe(false);
      expect(state.openPrs.get(path)).toEqual([cachedChoice(2)]);
      held.release();
      await hub.waitForIdle();
    },
  );

  test("retries failed hydration on a registry update and remembers the successful miss", async () => {
    const unavailable = Effect.fail(
      commandError("pr_cache_error", "unavailable"),
    );
    hydrationRead
      .mockReturnValueOnce(unavailable)
      .mockReturnValueOnce(unavailable);
    listError = "offline";
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    void hub.update([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect(hydrationRead).toHaveBeenCalledTimes(2);
    void hub.update([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect(hydrationRead).toHaveBeenCalledTimes(3);
    void hub.update([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect(hydrationRead).toHaveBeenCalledTimes(3);
  });

  test("a cancelled registry update retries cache reads that never reached the tree", async () => {
    const project = repo("/tmp/repo", ["feature"]);
    const entry = cachedWorkspace(7);
    workspaceCache.set(key(project.repoPath, "feature"), entry);
    baseError = "offline";
    const hub = mount([]);
    await hub.waitForIdle();
    hydrationRead
      .mockReturnValueOnce(
        Effect.succeed({
          workspaces: [{ branch: "feature", cached: entry }],
          openPrs: null,
        }),
      )
      .mockReturnValueOnce(Effect.never);
    const pending = hub.forkUpdate([project, repo("/tmp/other")]);
    try {
      await vi.waitFor(() => expect(hydrationRead).toHaveBeenCalledTimes(2));
      expect((await hub.state()).associations.size).toBe(0);
    } finally {
      await Effect.runPromise(Fiber.interrupt(pending));
    }

    await hub.update([project]);
    expect(hydrationRead).toHaveBeenCalledTimes(3);
    expect(
      (await hub.prData()).get(key(project.repoPath, "feature"))?.number,
    ).toBe(7);
  });

  test("a hydration retry cannot restore choices after a base change during another cache read", async () => {
    const path = "/tmp/repo";
    const held = gate();
    hydrationRead.mockReturnValueOnce(
      Effect.fail(commandError("pr_cache_error", "unavailable")),
    );
    const hub = mount([repo(path)]);
    await hub.waitForIdle();
    hydrationRead
      .mockReturnValueOnce(
        Effect.succeed({
          workspaces: [],
          openPrs: {
            baseRepository: "base/repo",
            payload: [cachedChoice(1)],
            fetchedAt: 1,
            lastError: null,
          },
        }),
      )
      .mockReturnValueOnce(
        Effect.promise(async () => {
          await held.promise;
          return { workspaces: [], openPrs: null };
        }),
      );
    const pending = hub.update([repo(path), repo("/tmp/other")]);
    try {
      await vi.waitFor(() => expect(hydrationRead).toHaveBeenCalledTimes(3));
      base = "different/repo";
      await hub.refresh("manual", path);
    } finally {
      held.release();
    }
    await pending;
    expect((await hub.state()).openPrs.has(path)).toBe(false);
  });

  test("a hydration retry cannot overwrite newer GitHub facts already in memory", async () => {
    hydrationRead.mockReturnValueOnce(
      Effect.fail(commandError("pr_cache_error", "unavailable")),
    );
    history = [rawPr(1)];
    const path = "/tmp/repo";
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(1);
    await hub.refresh("picker", path);
    const before = await hub.state();
    const association = before.associations.get(key(path, "feature"));
    const choices = before.openPrs.get(path);
    workspaceCache.set(key(path, "feature"), cachedWorkspace(99));
    openCache.set(path, [cachedChoice(99)]);
    void hub.update([repo(path, ["feature"])]);
    await hub.waitForIdle();
    expect(hydrationRead).toHaveBeenCalledTimes(2);
    const after = await hub.state();
    expect(after.associations.get(key(path, "feature"))).toBe(association);
    expect(after.openPrs.get(path)).toBe(choices);
  });

  test("hydrates cached Open modal choices at startup and retains them when discovery fails", async () => {
    const database = new Database(":memory:");
    runMigrations(database);
    const repoPath = "/tmp/repo";
    const choices: OpenPrChoice[] = [
      {
        number: 7,
        title: "Cached PR",
        state: "OPEN",
        headRefName: "feature",
        baseRepository: "base/repo",
      },
    ];
    sqlSetOpenPrs(database, repoPath, "base/repo", choices);
    const held = gate();
    holdList = held.promise;
    listError = "offline";
    try {
      const hub = mount(
        [repo(repoPath, ["feature"])],
        PrCacheService.of({
          ...cache,
          getHydration: (path, branches, includeOpenPrs) =>
            Effect.sync(() => ({
              workspaces: branches.map((branch) => ({
                branch,
                cached: sqlGetWorkspace(database, path, branch),
              })),
              openPrs: includeOpenPrs ? sqlGetOpenPrs(database, path) : null,
            })),
        }),
      );
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      await vi.waitFor(async () =>
        expect((await hub.state()).refreshing.has(repoPath)).toBe(true),
      );
      expect((await hub.state()).openPrs.get(repoPath)).toEqual(choices);

      held.release();
      await hub.waitForIdle();
      const state = await hub.state();
      expect(state.errors.get(repoPath)).toContain("offline");
      expect(state.openPrs.get(repoPath)).toEqual(choices);
      expect(state.associations.size).toBe(0);
    } finally {
      held.release();
      database.close();
    }
  });
});

describe("PrHub discovery", () => {
  test("skips automatic matches on the default branch across refreshes", async () => {
    const project = {
      ...repoWithMainWorktree("master"),
      defaultBranch: "master",
    };
    const master = key(project.repoPath, "master");
    const second = key(project.repoPath, "second");
    history = [rawPr(1, "CLOSED", "master"), rawPr(2, "OPEN", "second")];
    const hub = mount([project]);
    await hub.waitForIdle();
    await hub.refresh("manual");
    expect(list.mock.calls.at(-1)?.[3]?.has("master")).toBe(true);
    expect((await hub.state()).associations.has(master)).toBe(false);
    expect((await hub.prData()).get(second)?.number).toBe(2);

    await hub.update([{ ...project, defaultBranch: "second" }]);
    expect((await hub.state()).associations.get(second)).toMatchObject({
      pr: null,
      candidates: [{ number: 2 }],
    });
    expect((await hub.prData()).get(master)?.number).toBe(1);
  });

  test("keeps an explicit default branch link through online refreshes until cleared", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    history = [rawPr(1, "CLOSED", "second"), rawPr(2, "OPEN", "second")];
    explicitCache.set(branch, { baseRepository: base, number: 1 });
    const hub = mount([project]);
    await hub.waitForIdle();
    await hub.refresh("manual");
    expect((await hub.state()).associations.get(branch)).toMatchObject({
      explicit: true,
      pr: { number: 1, state: "CLOSED" },
    });

    await hub.clearExplicit(project.repoPath, project.defaultBranch);
    const choices = { pr: null, explicit: false, candidates: [{ number: 2 }] };
    expect((await hub.state()).associations.get(branch)).toMatchObject(choices);
    await poll(hub);
    expect((await hub.state()).associations.get(branch)).toMatchObject(choices);
  });

  test("keeps open default branch candidates available online and offline", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    history = [
      rawPr(1, "CLOSED", "second"),
      rawPr(2, "OPEN", "second"),
      rawPr(3, "OPEN", "second"),
    ];
    const hub = mount([project]);
    await hub.waitForIdle();
    const choices = {
      pr: null,
      explicit: false,
      candidates: [{ number: 3 }, { number: 2 }],
    };
    expect((await hub.state()).associations.get(branch)).toMatchObject(choices);
    await hub.close();
    baseError = "offline";
    const restarted = mount([project]);
    await restarted.waitForIdle();
    expect((await restarted.state()).associations.get(branch)).toMatchObject(
      choices,
    );
  });

  test("clearing a default branch link survives a failed action refresh", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    history = [rawPr(1, "CLOSED", "second"), rawPr(2, "OPEN", "second")];
    explicitCache.set(branch, { baseRepository: base, number: 1 });
    const hub = mount([project]);
    await hub.waitForIdle();
    expect((await hub.prData()).get(branch)?.number).toBe(1);
    listError = "offline";
    await hub.clearExplicit(project.repoPath, project.defaultBranch);
    expect((await hub.state()).errors.get(project.repoPath)).toContain(
      "offline",
    );
    const entry = (await hub.state()).associations.get(branch);
    expect(entry).toMatchObject({
      explicit: false,
      pr: null,
      candidates: [{ number: 2 }],
    });
    expect(entry?.link).toBeUndefined();
  });

  test("rehydrates the previous default branch when it changes offline", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(1, "second"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    await hub.update([project]);
    expect(hydrationRead).toHaveBeenCalledTimes(1);
    expect((await hub.state()).associations.has(branch)).toBe(false);

    await hub.update([{ ...project, defaultBranch: "feature" }]);
    expect(hydrationRead).toHaveBeenLastCalledWith(
      project.repoPath,
      ["second"],
      false,
    );
    expect((await hub.prData()).get(branch)?.number).toBe(1);
  });

  test.each([false, true])(
    "restores the cached open match after a default change offline (retry hydration: %s)",
    async (retry) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
      const branch = key(project.repoPath, "second");
      workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
      baseError = "offline";
      const hub = mount([project]);
      await hub.waitForIdle();
      expect((await hub.state()).associations.get(branch)).toMatchObject({
        pr: null,
        candidates: [{ number: 7 }],
      });

      const updated = { ...project, defaultBranch: "feature" };
      if (retry) {
        hydrationRead.mockReturnValueOnce(
          Effect.fail(commandError("pr_cache_error", "busy")),
        );
        await hub.update([updated]);
        expect((await hub.prData()).has(branch)).toBe(false);
      }
      await hub.update([updated]);
      expect((await hub.prData()).get(branch)).toMatchObject({
        number: 7,
        lastError: "offline",
      });
      expect(list).not.toHaveBeenCalled();
    },
  );

  test.each([false, true])(
    "a failed first default read retries without bypassing push validation (unchanged scan: %s)",
    async (unchanged) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
      const branch = key(project.repoPath, "second");
      workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
      baseError = "offline";
      hydrationRead.mockReturnValueOnce(
        Effect.fail(commandError("pr_cache_error", "busy")),
      );
      const hub = mount([project]);
      await hub.waitForIdle();
      if (unchanged) {
        await hub.update([project]);
        expect((await hub.state()).associations.get(branch)).toMatchObject({
          pr: null,
          candidates: [{ number: 7 }],
        });
      }
      destinations.set("second", {
        repository: "different/repo",
        branch: "second",
      });
      await hub.update([{ ...project, defaultBranch: "feature" }]);
      expect((await hub.prData()).has(branch)).toBe(false);
      expect(peakDestinations).toBe(1);
    },
  );

  test.each(["set", "clear"])(
    "a successful link %s supersedes an earlier cache read even if the action refresh fails",
    async (action) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
      const branch = key(project.repoPath, "second");
      const saved = cachedWorkspace(7, "second", "OPEN");
      const link = { baseRepository: base, number: 7 };
      if (action === "clear") explicitCache.set(branch, link);
      workspaceCache.set(
        branch,
        action === "clear" ? { ...saved, explicit: true, link } : saved,
      );
      baseError = "offline";
      const other = repo("/tmp/other");
      const held = holdHydration(other.repoPath);
      const hub = mount([project], held.cache);
      await hub.waitForIdle();
      const pending = hub.update([
        { ...project, defaultBranch: "feature" },
        other,
      ]);
      try {
        await held.started;
        if (action === "clear")
          await hub.clearExplicit(project.repoPath, "second");
        else {
          const pr = cachedWorkspace(9, "second").pr;
          if (!pr) throw new Error("Invalid fixture");
          await hub.setExplicit(project.repoPath, "second", pr);
        }
      } finally {
        held.release();
        await pending;
      }
      expect(explicitCache.get(branch)?.number).toBe(
        action === "set" ? 9 : undefined,
      );
      const entry = (await hub.state()).associations.get(branch);
      expect(entry?.pr).toBeNull();
      expect(entry?.explicit).toBeFalsy();
      expect(entry?.link).toBeUndefined();
      expect(peakDestinations).toBe(0);
    },
  );

  test.each(["default again", "re-registered"])(
    "a pending restore cannot publish during a new cache read when %s",
    async (change) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
      const updated = { ...project, defaultBranch: "feature" };
      const branch = key(project.repoPath, "second");
      workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
      baseError = "offline";
      const other = repo("/tmp/other");
      const held = holdHydration(other.repoPath);
      const hub = mount([project], held.cache);
      await hub.waitForIdle();
      const git = gate();
      destinationGate = git.promise;
      const pending = hub.update([updated]);
      await vi.waitFor(() => expect(activeDestinations).toBe(1));
      const next =
        change === "default again"
          ? project
          : { ...updated, id: RegistrationId("new") };
      if (change === "re-registered") workspaceCache.clear();
      const scan = hub.update([next, other]);
      try {
        await held.started;
        git.release();
        await pending;
        expect((await hub.prData()).has(branch)).toBe(false);
      } finally {
        git.release();
        held.release();
        await scan;
      }
      expect((await hub.prData()).has(branch)).toBe(false);
    },
  );

  test("an interrupted scan revokes the old check and the next eligible scan revalidates it", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const updated = { ...project, defaultBranch: "feature" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
    baseError = "offline";
    const other = repo("/tmp/other");
    const held = holdHydration(other.repoPath);
    const hub = mount([project], held.cache);
    await hub.waitForIdle();
    const git = gate();
    destinationGate = git.promise;
    const pending = hub.update([updated]);
    try {
      await vi.waitFor(() => expect(activeDestinations).toBe(1));
      const scan = hub.forkUpdate([project, other]);
      await held.started;
      await Effect.runPromise(Fiber.interrupt(scan));
    } finally {
      held.release();
      git.release();
      await pending;
    }
    expect((await hub.prData()).has(branch)).toBe(false);
    const retry = gate();
    destinationGate = retry.promise;
    const next = hub.update([updated]);
    try {
      await vi.waitFor(() => expect(activeDestinations).toBe(1));
      expect((await hub.prData()).has(branch)).toBe(false);
    } finally {
      retry.release();
      await next;
    }
    expect((await hub.prData()).get(branch)?.number).toBe(7);
    expect(list).not.toHaveBeenCalled();
  });

  test("a failed Git check retries offline on an unchanged scan", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const updated = { ...project, defaultBranch: "feature" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    failWorkspaceReads = true;
    await hub.update([updated]);
    expect((await hub.prData()).has(branch)).toBe(false);
    failWorkspaceReads = false;
    await hub.update([updated]);
    expect((await hub.prData()).get(branch)?.number).toBe(7);
    expect(hydrationRead).toHaveBeenCalledTimes(2);
    expect(baseRead).toHaveBeenCalledTimes(1);
  });

  test("a picker base change invalidates a pending restore even if the next lookup fails", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const updated = { ...project, defaultBranch: "feature" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    const git = gate();
    destinationGate = git.promise;
    const pending = hub.update([updated]);
    try {
      await vi.waitFor(() => expect(activeDestinations).toBe(1));
      baseError = null;
      base = "another/repo";
      await hub.refresh("pickerRefresh", project.repoPath);
      expect((await hub.state()).associations.get(branch)?.candidates).toEqual(
        [],
      );
      baseError = "offline again";
      await hub.refresh("pickerRefresh", project.repoPath);
      expect((await hub.state()).picker?.get(project.repoPath)?.error).toBe(
        baseError,
      );
    } finally {
      git.release();
      await pending;
    }
    await hub.update([updated]);
    expect((await hub.prData()).has(branch)).toBe(false);
    expect(list).not.toHaveBeenCalled();
  });

  test("a slow former-default check survives an interrupted scan without delaying other repositories", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    const held = gate();
    destinationGate = held.promise;
    const updated = { ...project, defaultBranch: "feature" };
    const first = hub.forkUpdate([updated]);
    try {
      await vi.waitFor(() => expect(activeDestinations).toBe(1));
      await Effect.runPromise(Fiber.interrupt(first));
      const other = repo("/tmp/other", ["new"]);
      workspaceCache.set(key(other.repoPath, "new"), cachedWorkspace(8, "new"));
      void hub.update([updated, other]);
      await vi.waitFor(() =>
        expect(baseRead).toHaveBeenCalledWith(other.repoPath),
      );
      expect((await hub.prData()).get(key(other.repoPath, "new"))?.number).toBe(
        8,
      );
      expect((await hub.prData()).has(branch)).toBe(false);
      expect(activeDestinations).toBe(1);
      expect(hydrationRead).toHaveBeenCalledTimes(3);
    } finally {
      held.release();
    }
    await vi.waitFor(async () =>
      expect((await hub.prData()).get(branch)?.number).toBe(7),
    );
  });

  test.each(["republished", "default again", "re-registered", "linked"])(
    "a pending offline match respects the current Workspace when %s",
    async (change) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
      const branch = key(project.repoPath, "second");
      workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
      baseError = "offline";
      const hub = mount([project]);
      await hub.waitForIdle();
      const held = gate();
      destinationGate = held.promise;
      const updated = { ...project, defaultBranch: "feature" };
      const pending = hub.update([updated]);
      try {
        await vi.waitFor(() => expect(activeDestinations).toBe(1));
        if (change === "default again") await hub.update([project]);
        else if (change === "re-registered") {
          workspaceCache.clear();
          await hub.update([{ ...updated, id: RegistrationId("new") }]);
        } else if (change === "linked") {
          const pr = cachedWorkspace(9, "second").pr;
          if (!pr) throw new Error("Invalid fixture");
          await hub.setExplicit(project.repoPath, "second", pr);
        } else {
          const before = (await hub.state()).associations.get(branch);
          await hub.refresh("manual", project.repoPath);
          const after = (await hub.state()).associations.get(branch);
          expect(after).not.toBe(before);
          expect(after).toEqual(before);
        }
      } finally {
        held.release();
        await pending;
      }
      expect((await hub.prData()).get(branch)?.number).toBe(
        change === "republished" ? 7 : undefined,
      );
    },
  );

  test("a live refresh can rule out a match while its offline validation is pending", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    const held = gate();
    destinationGate = held.promise;
    const pending = hub.update([{ ...project, defaultBranch: "feature" }]);
    try {
      await vi.waitFor(() => expect(activeDestinations).toBe(1));
      destinationGate = null;
      baseError = null;
      history = [rawPr(8, "OPEN", "second"), rawPr(9, "OPEN", "second")];
      await hub.refresh("manual", project.repoPath);
      expect((await hub.state()).associations.get(branch)?.pr).toBeNull();
    } finally {
      held.release();
      await pending;
    }
    const entry = (await hub.state()).associations.get(branch);
    expect(entry?.pr).toBeNull();
    expect(entry?.candidates.map((pr) => pr.number)).toEqual([9, 8]);
  });

  test("newer candidates take precedence over an older cached automatic match", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, {
      ...cachedWorkspace(7, "second", "OPEN"),
      fetchedAt: 10,
    });
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    workspaceCache.set(branch, cachedWorkspace(4, "second", "OPEN"));
    await hub.update([{ ...project, defaultBranch: "feature" }]);
    expect((await hub.state()).associations.get(branch)).toMatchObject({
      pr: null,
      candidates: [{ number: 7 }],
      fetchedAt: 10,
    });
    expect(peakDestinations).toBe(0);
  });

  test("a former default can hydrate an explicit link without cached PR facts", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    const saved = cachedWorkspace(7, "second", "OPEN");
    workspaceCache.set(branch, saved);
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    const link = { baseRepository: base, number: 8 };
    workspaceCache.set(branch, { ...saved, explicit: true, link, pr: null });
    await hub.update([{ ...project, defaultBranch: "feature" }]);
    expect((await hub.state()).associations.get(branch)).toMatchObject({
      pr: null,
      explicit: true,
      link,
      candidates: [{ number: 7 }],
    });
    expect(peakDestinations).toBe(0);
  });

  test("restores the intervening default's merged PR after a failed offline cache read", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "feature" };
    const branch = key(project.repoPath, "second");
    workspaceCache.set(branch, cachedWorkspace(2, "second"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    expect((await hub.prData()).get(branch)?.number).toBe(2);

    hydrationRead.mockReturnValueOnce(
      Effect.fail(commandError("pr_cache_error", "busy")),
    );
    await hub.update([{ ...project, defaultBranch: "second" }]);
    expect((await hub.state()).associations.has(branch)).toBe(false);

    await hub.update([project]);
    expect((await hub.prData()).get(branch)?.number).toBe(2);
    expect(hydrationRead).toHaveBeenLastCalledWith(
      project.repoPath,
      ["second"],
      false,
    );
    await hub.update([project]);
    expect(hydrationRead).toHaveBeenCalledTimes(3);
  });

  test.each([
    { repository: "other/repo", branch: "second" },
    { repository: "fork/repo", branch: "renamed" },
  ])(
    "keeps the former default's PR unselected offline after a push change to $repository/$branch",
    async (destination) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
      const branch = key(project.repoPath, "second");
      workspaceCache.set(branch, cachedWorkspace(7, "second", "OPEN"));
      baseError = "offline";
      const hub = mount([project]);
      await hub.waitForIdle();
      destinations.set("second", destination);

      await hub.update([{ ...project, defaultBranch: "feature" }]);
      destinations.clear();
      await hub.update([{ ...project, defaultBranch: "feature" }]);
      expect((await hub.state()).associations.get(branch)).toMatchObject({
        pr: null,
        candidates: [{ number: 7 }],
      });
      expect(list).not.toHaveBeenCalled();
    },
  );

  test.each(["before", "during"])(
    "rechecks a branch that stopped being the default %s loss of GitHub support",
    async (when) => {
      const project = { ...repoWithMainWorktree(), defaultBranch: "feature" };
      const identity = key(project.repoPath, "second");
      workspaceCache.set(identity, cachedWorkspace(7, "second"));
      destinations.set("second", {
        repository: "other/repo",
        branch: "second",
      });
      baseError = "offline";
      const prior = { ...project, defaultBranch: "second" };
      const hub = mount([when === "before" ? prior : project]);
      await hub.waitForIdle();
      if (when === "before") {
        await hub.update([project]);
        expect((await hub.prData()).has(identity)).toBe(false);
      }
      supportsRepository.mockReturnValueOnce(Effect.succeed(false));
      await hub.refresh("manual");
      if (when === "during") {
        supportsRepository
          .mockReturnValueOnce(Effect.succeed(false))
          .mockReturnValueOnce(Effect.succeed(false));
        await hub.update([prior]);
        await hub.update([project]);
      }
      peakDestinations = 0;
      await hub.refresh("manual");
      expect(peakDestinations).toBeGreaterThan(0);
      expect((await hub.prData()).has(identity)).toBe(false);
      expect((await hub.state()).errors.get(project.repoPath)).toContain(
        "offline",
      );
    },
  );

  test("does not restore a former default's merged PR without a known push destination", async () => {
    const project = {
      ...repoWithMainWorktree("unknown"),
      defaultBranch: "unknown",
    };
    const branch = key(project.repoPath, "unknown");
    workspaceCache.set(branch, cachedWorkspace(1, "unknown"));
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();

    await hub.update([{ ...project, defaultBranch: "second" }]);
    expect((await hub.state()).associations.has(branch)).toBe(false);
  });

  test("only restores explicit default branch links while offline", async () => {
    const project = { ...repoWithMainWorktree(), defaultBranch: "second" };
    const branch = key(project.repoPath, "second");
    const cached = cachedWorkspace(1, "second");
    workspaceCache.set(branch, cached);
    baseError = "offline";
    const hub = mount([project]);
    await hub.waitForIdle();
    expect((await hub.state()).associations.has(branch)).toBe(false);
    await hub.close();

    workspaceCache.set(branch, { ...cached, explicit: true });
    explicitCache.set(branch, { baseRepository: base, number: 1 });
    const linked = mount([project]);
    await linked.waitForIdle();
    expect((await linked.prData()).get(branch)?.number).toBe(1);
  });

  test("automatically associates and persists main and linked worktree PRs", async () => {
    history = [
      rawPr(1),
      rawPr(2, "OPEN", "second"),
      rawPr(3, "OPEN", "feature", "other/repo"),
    ];
    const hub = mount([repoWithMainWorktree()]);
    await hub.waitForIdle();
    await poll(hub);
    const data = await hub.prData();
    for (const [branch, number] of [
      ["feature", 1],
      ["second", 2],
    ] as const) {
      const identity = key("/tmp/repo", branch);
      expect(data.get(identity)).toMatchObject({
        baseRepository: "base/repo",
        headRepository: "fork/repo",
        number,
      });
      expect(workspaceCache.get(identity)).toMatchObject({
        explicit: false,
        pr: { number },
        lastError: null,
      });
    }
    expect((await hub.state()).errors.size).toBe(0);
  });

  test.each([
    {
      reason: "unknown Push Destination",
      branch: "unknown",
      prs: [rawPr(1, "OPEN", "unknown")],
      candidates: [1],
    },
    {
      reason: "different head repository",
      branch: "feature",
      prs: [rawPr(1, "OPEN", "feature", "other/repo")],
      candidates: [],
    },
    {
      reason: "ambiguous open PRs",
      branch: "feature",
      prs: [rawPr(1), rawPr(3)],
      candidates: [1, 3],
    },
  ])(
    "keeps a main-worktree association unresolved with $reason",
    async ({ branch, prs, candidates }) => {
      history = [...prs, rawPr(2, "OPEN", "second")];
      const hub = mount([repoWithMainWorktree(branch)]);
      await hub.waitForIdle();
      const state = await hub.state();
      const entry = state.associations.get(key("/tmp/repo", branch));
      expect(entry).toMatchObject({ pr: null, explicit: false });
      expect(
        entry?.candidates.map((pr) => pr.number).sort((a, b) => a - b),
      ).toEqual(candidates);
      expect(prData(state).get(key("/tmp/repo", "second"))?.number).toBe(2);
    },
  );

  test("keeps fork identities and ambiguous candidates, including an unknown Push Destination", async () => {
    history = [
      rawPr(1),
      rawPr(2, "OPEN", "feature", "other/repo"),
      rawPr(3),
      rawPr(4, "CLOSED", "unknown", "other/repo"),
    ];
    const hub = mount([repo("/tmp/repo", ["feature", "unknown"])]);
    await hub.waitForIdle();
    await poll(hub);
    const { associations } = await hub.state();
    const entry = associations.get(key("/tmp/repo", "feature"));
    expect(entry?.pr).toBeNull();
    expect(entry?.explicit).toBe(false);
    expect(
      entry?.candidates.map((pr) => pr.number).sort((a, b) => a - b),
    ).toEqual([1, 3]);
    const unknown = associations.get(key("/tmp/repo", "unknown"));
    expect(unknown?.pr).toBeNull();
    expect(unknown?.candidates.map((pr) => pr.number)).toEqual([4]);
    expect(get).not.toHaveBeenCalled();
  });

  test("batches branch lookups and keeps fork identities separate", async () => {
    history = [
      rawPr(1, "OPEN", "feature", "other/repo"),
      rawPr(2, "MERGED", "feature"),
      rawPr(3, "CLOSED", "feature", "other/repo"),
      rawPr(4, "OPEN", "second"),
      rawPr(5, "MERGED", "unrelated"),
    ];
    const hub = mount([repo("/tmp/repo", ["feature", "second"])]);
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledExactlyOnceWith(
      "/tmp/repo",
      "base/repo",
      ["feature", "second"],
      new Set(),
    );
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      2,
    );
    expect(
      discoveryCache.get("/tmp/repo")?.prs.map((pr) => pr.number),
    ).not.toContain(5);
    await hub.refresh("poll");
    await hub.waitForIdle();
    expect(branchHistory).toHaveBeenCalledTimes(2);
  });

  test.each(["main", "local"])(
    "a shared remote head gets history with %s first while the default stays unselected",
    async (first) => {
      const path = "/tmp/repo";
      destinations.set("main", { repository: "fork/repo", branch: "shared" });
      destinations.set("local", { repository: "Other/Repo", branch: "shared" });
      history = [
        rawPr(1, "OPEN", "shared"),
        rawPr(2, "CLOSED", "shared"),
        rawPr(3, "MERGED", "shared", "other/repo"),
      ];
      const branches = first === "main" ? ["main", "local"] : ["local", "main"];
      const hub = mount([{ ...repo(path, branches), defaultBranch: "main" }]);
      await hub.waitForIdle();
      expect(list).toHaveBeenCalledExactlyOnceWith(
        path,
        base,
        ["shared"],
        new Set(),
      );
      const { associations } = await hub.state();
      expect(associations.get(key(path, "main"))).toMatchObject({
        pr: null,
        candidates: [{ number: 1 }],
      });
      expect(associations.get(key(path, "local"))).toMatchObject({
        pr: { number: 3 },
        candidates: [{ number: 3 }],
      });
      expect(reviewCalls).toEqual([]);
    },
  );

  test("a mismatched head invalidates only its branch and retries within the fresh window", async () => {
    const path = "/tmp/repo";
    history = [rawPr(1), rawPr(2, "OPEN", "second")];
    branchHistory.mockReturnValueOnce(
      Effect.succeed([rawPr(3), rawPr(4, "OPEN", "other")]),
    );
    const hub = mount([repoWithMainWorktree()]);
    await hub.waitForIdle();
    expect(
      (await hub.state()).associations.get(key(path, "feature")),
    ).toMatchObject({
      pr: null,
      candidates: [],
      lastError: "Incomplete branch PR data",
    });
    expect(discoveryCache.get(path)?.queriedBranches).toEqual(["second"]);
    expect((await hub.prData()).get(key(path, "second"))?.number).toBe(2);
    await hub.refresh("poll");
    expect(list).toHaveBeenLastCalledWith(path, base, ["feature"], new Set());
    expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(1);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test.each([
    { repository: "other/repo", branch: "feature" },
    { repository: "fork/repo", branch: "renamed" },
  ])(
    "a failed lookup after pushing to $repository/$branch drops the old match and candidates",
    async (destination) => {
      const path = "/tmp/repo";
      history = [rawPr(1), rawPr(2, "MERGED")];
      const hub = mount([repo(path, ["feature"])]);
      await hub.waitForIdle();
      expect((await hub.prData()).get(key(path, "feature"))?.number).toBe(1);
      destinations.set("feature", destination);
      branchHistory.mockReturnValueOnce(
        Effect.fail(commandError("pr_error", "unavailable")),
      );
      await poll(hub);
      expect(
        (await hub.state()).associations.get(key(path, "feature")),
      ).toMatchObject({
        pr: null,
        candidates: [],
        lastError: "unavailable",
      });
      expect(batchGet).not.toHaveBeenCalled();
    },
  );

  test("a failed history read keeps the cached match stale and leaves other branches healthy", async () => {
    history = [rawPr(1, "MERGED"), rawPr(2, "OPEN", "second")];
    const hub = mount([repo("/tmp/repo", ["feature", "second"])]);
    await hub.waitForIdle();
    branchHistory.mockReturnValueOnce(
      Effect.fail(commandError("pr_error", "history unavailable")),
    );
    await poll(hub);
    const { associations } = await hub.state();
    expect(associations.get(key("/tmp/repo", "feature"))).toMatchObject({
      pr: { number: 1 },
      lastError: "history unavailable",
    });
    expect(associations.get(key("/tmp/repo", "second"))).toMatchObject({
      pr: { number: 2 },
      lastError: null,
    });
    expect(workspaceCache.get(key("/tmp/repo", "feature"))?.lastError).toBe(
      "history unavailable",
    );
  });

  test("a failed poll preserves explicit hints and ambiguous open candidates in the cache", async () => {
    const path = "/tmp/repo";
    const linked = key(path, "feature");
    const ambiguous = key(path, "second");
    history = [
      rawPr(1, "MERGED"),
      rawPr(2),
      rawPr(3, "OPEN", "second"),
      rawPr(4, "OPEN", "second"),
    ];
    explicitCache.set(linked, { baseRepository: "base/repo", number: 1 });
    const hub = mount([repo(path, ["feature", "second"])]);
    await hub.waitForIdle();
    const failure = Effect.fail(
      commandError("pr_error", "history unavailable"),
    );
    branchHistory.mockReturnValueOnce(failure).mockReturnValueOnce(failure);
    await poll(hub);
    for (const entries of [(await hub.state()).associations, workspaceCache]) {
      expect(entries.get(linked)).toMatchObject({
        pr: { number: 1 },
        newerOpenPr: 2,
        lastError: "history unavailable",
      });
      expect(
        entries
          .get(linked)
          ?.candidates.map((pr) => pr.number)
          .sort((a, b) => a - b),
      ).toEqual([1, 2]);
      expect(entries.get(ambiguous)).toMatchObject({
        pr: null,
        candidates: [{ number: 4 }, { number: 3 }],
        lastError: "history unavailable",
      });
    }
    history = [rawPr(1, "MERGED")];
    await poll(hub);
    expect(workspaceCache.get(linked)).toMatchObject({
      newerOpenPr: null,
      lastError: null,
    });
    expect(workspaceCache.get(ambiguous)?.candidates).toEqual([]);
  });

  test("only lists repository PRs when the picker requests a page", async () => {
    history = [rawPr(1), rawPr(2, "MERGED")];
    const hub = mount([repo()]);
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(1);
    expect(branchHistory).not.toHaveBeenCalled();
    expect(picker).not.toHaveBeenCalled();
    await hub.refresh("picker", "/tmp/repo");
    expect(baseRead).toHaveBeenCalledTimes(1);
    const { openPrs } = await hub.state();
    expect(openPrs.get("/tmp/repo")).toEqual([
      {
        number: 1,
        title: "PR 1",
        state: "OPEN",
        headRefName: "feature",
        baseRepository: "base/repo",
      },
    ]);
    expect(openCache.get("/tmp/repo")).toEqual(openPrs.get("/tmp/repo"));
    await poll(hub);
    await poll(hub);
    expect(list).toHaveBeenCalledTimes(3);
    expect(get).not.toHaveBeenCalled();
    expect(picker).toHaveBeenCalledTimes(1);
    expect(baseRead).toHaveBeenCalledTimes(1);
  });

  test("a busy tree does not block the picker and repeated page requests share one read", async () => {
    const tree = gate();
    const page = gate();
    holdList = tree.promise;
    picker.mockReturnValueOnce(
      Effect.promise(async () => {
        await page.promise;
        return { nodes: [cachedChoice(7)] };
      }),
    );
    const path = "/tmp/repo";
    const hub = mount([repo(path, ["feature"])]);
    try {
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
      const first = hub.refresh("picker", path);
      await vi.waitFor(() => expect(picker).toHaveBeenCalledTimes(1));
      const refresh = hub.refresh("pickerRefresh", path);
      const repeat = hub.refresh("pickerRefresh", path);
      expect((await hub.state()).picker?.get(path)?.loading).toBe(true);
      page.release();
      await Promise.all([first, refresh, repeat]);
      expect(picker).toHaveBeenCalledTimes(1);
      expect((await hub.state()).openPrs.get(path)).toEqual([cachedChoice(7)]);
      expect((await hub.state()).refreshing.has(path)).toBe(true);
    } finally {
      page.release();
      tree.release();
      await hub.waitForIdle();
    }
  });

  test.each(["tree", "picker"])(
    "an older tree lookup cannot override picker revalidation when %s finishes first",
    async (first) => {
      const path = "/tmp/repo";
      const tree = gate();
      const page = gate();
      history = [rawPr(1)];
      baseRead
        .mockReturnValueOnce(
          Effect.promise(async () => {
            await tree.promise;
            return "old/repo";
          }),
        )
        .mockReturnValueOnce(
          Effect.promise(async () => {
            await page.promise;
            return "new/repo";
          }),
        );
      const hub = mount([repo(path, ["feature"])]);
      try {
        await vi.waitFor(() => expect(baseRead).toHaveBeenCalledTimes(1));
        const refresh = hub.refresh("pickerRefresh", path);
        await vi.waitFor(() => expect(baseRead).toHaveBeenCalledTimes(2));
        if (first === "tree") {
          tree.release();
          await Bun.sleep(0);
          expect(list).not.toHaveBeenCalled();
          page.release();
        } else {
          page.release();
          await refresh;
          tree.release();
        }
        await hub.waitForIdle();
        expect(picker).toHaveBeenCalledExactlyOnceWith(
          path,
          "new/repo",
          undefined,
        );
        expect(list.mock.calls[0]?.[1]).toBe("new/repo");
        expect((await hub.state()).openPrs.get(path)?.[0]?.baseRepository).toBe(
          "new/repo",
        );
      } finally {
        tree.release();
        page.release();
      }
    },
  );

  test("picker base changes immediately remove automatic matches and keep explicit links while the tree is blocked", async () => {
    const path = "/tmp/repo";
    const automatic = key(path, "feature");
    const linked = key(path, "second");
    history = [
      rawPr(7),
      rawPr(8, "MERGED", "second"),
      rawPr(9, "OPEN", "second"),
    ];
    explicitCache.set(linked, { baseRepository: base, number: 8 });
    const hub = mount([repo(path, ["feature", "second"])]);
    await hub.waitForIdle();
    const before = (await hub.state()).associations;
    expect(before.get(automatic)?.pr?.number).toBe(7);
    expect(before.get(linked)?.newerOpenPr).toBe(9);
    base = "different/repo";
    list.mockReturnValueOnce(Effect.never);
    await hub.refresh("pickerRefresh", path);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    const state = await hub.state();
    expect(state.openPrs.get(path)?.[0]?.baseRepository).toBe(base);
    expect(state.associations.has(automatic)).toBe(false);
    expect(state.associations.get(linked)).toMatchObject({
      explicit: true,
      pr: { number: 8, baseRepository: "base/repo" },
      candidates: [],
      newerOpenPr: null,
    });
  });

  test("picker revalidation replaces a tree scan already reading the old base", async () => {
    const path = "/tmp/repo";
    const identity = key(path, "feature");
    history = [rawPr(7)];
    list.mockReturnValueOnce(Effect.never);
    const hub = mount([repo(path, ["feature"])]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    expect(list.mock.calls[0]?.[1]).toBe("base/repo");
    base = "different/repo";
    await hub.refresh("pickerRefresh", path);
    await vi.waitFor(async () => {
      expect((await hub.prData()).get(identity)?.baseRepository).toBe(base);
    });
    expect(list.mock.calls.map((call) => call[1])).toEqual(["base/repo", base]);
    expect(discoveryCache.get(path)?.baseRepository).toBe(base);
    expect(workspaceCache.get(identity)?.pr?.baseRepository).toBe(base);
  });

  test("a changed base restarts the pending picker on the new first page", async () => {
    const path = "/tmp/repo";
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    picker
      .mockReturnValueOnce(
        Effect.succeed({ nodes: [cachedChoice(1)], cursor: "old" }),
      )
      .mockReturnValueOnce(Effect.never)
      .mockReturnValueOnce(Effect.succeed({ nodes: [cachedChoice(2)] }));
    await hub.refresh("picker", path);
    const pending = hub.refresh("pickerMore", path);
    await vi.waitFor(() => expect(picker).toHaveBeenCalledTimes(2));
    base = "different/repo";
    await hub.refresh("manual", path);
    await pending;
    await vi.waitFor(async () =>
      expect((await hub.state()).openPrs.get(path)).toEqual([
        { ...cachedChoice(2), baseRepository: base },
      ]),
    );
    const state = await hub.state();
    expect(state.picker?.get(path)).toMatchObject({
      loading: false,
      hasMore: false,
    });
    expect(picker).toHaveBeenCalledTimes(3);
    expect(picker).toHaveBeenLastCalledWith(path, base, undefined);
  });

  test("a previous base's saved choices stay hidden when the picker cannot load", async () => {
    const path = "/tmp/repo";
    openCache.set(path, [cachedChoice(99)]);
    base = "different/repo";
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    expect((await hub.state()).openPrs.has(path)).toBe(false);
    picker.mockReturnValueOnce(
      Effect.fail(commandError("pr_error", "offline")),
    );
    await hub.refresh("picker", path);
    expect((await hub.state()).openPrs.has(path)).toBe(false);
  });

  test("a cache write error leaves the fetched page usable", async () => {
    const path = "/tmp/repo";
    history = [rawPr(1)];
    const hub = mount([repo()], {
      ...cache,
      setOpenPrs: () =>
        Effect.fail(commandError("pr_cache_error", "storage unavailable")),
    });
    await hub.waitForIdle();
    await hub.refresh("picker", path);
    const state = await hub.state();
    expect(state.openPrs.get(path)?.[0]?.number).toBe(1);
    expect(state.picker?.get(path)?.error).toBeUndefined();
  });

  test("picker freshness lasts thirty seconds from page completion", async () => {
    const hub = mount([repo()]);
    await hub.waitForIdle();
    picker.mockReturnValueOnce(
      Effect.sync(() => {
        vi.advanceTimersByTime(45_000);
        return { nodes: [cachedChoice(1)] };
      }),
    );
    await hub.refresh("picker");
    vi.advanceTimersByTime(29_999);
    await hub.refresh("picker");
    expect(picker).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(1);
    await hub.refresh("picker");
    expect(picker).toHaveBeenCalledTimes(2);
    expect(openCache.get("/tmp/repo")).toEqual([]);
  });

  test("a malformed next page leaves choices and cursor intact for retry", async () => {
    const path = "/tmp/repo";
    const hub = mount([repo(path)]);
    await hub.waitForIdle();
    picker
      .mockReturnValueOnce(
        Effect.succeed({ nodes: [cachedChoice(1)], cursor: "next" }),
      )
      .mockReturnValueOnce(
        Effect.succeed({
          nodes: [cachedChoice(2), { ...cachedChoice(3), state: "CLOSED" }],
          cursor: "skip",
        }),
      )
      .mockReturnValueOnce(Effect.succeed({ nodes: [cachedChoice(4)] }));
    await hub.refresh("picker");
    await hub.refresh("pickerMore");
    const state = await hub.state();
    expect(state.picker?.get(path)).toMatchObject({
      loading: false,
      hasMore: true,
      error: "Incomplete open PR data",
    });
    expect(state.openPrs.get(path)).toEqual([cachedChoice(1)]);
    expect(openCache.get(path)).toEqual([cachedChoice(1)]);
    await hub.refresh("pickerMore");
    expect(picker).toHaveBeenLastCalledWith(path, base, "next");
    expect(openCache.get(path)).toEqual([cachedChoice(1), cachedChoice(4)]);
    expect((await hub.state()).picker?.get(path)?.error).toBeUndefined();
    await hub.refresh("pickerMore");
    expect(picker).toHaveBeenCalledTimes(3);
  });

  test("appends picker pages, deduplicates results, and resets on refresh", async () => {
    const hub = mount([repo()]);
    await hub.waitForIdle();
    picker
      .mockReturnValueOnce(
        Effect.succeed({ nodes: [cachedChoice(1)], cursor: "next" }),
      )
      .mockReturnValueOnce(
        Effect.succeed({ nodes: [cachedChoice(1), cachedChoice(2)] }),
      );
    await hub.refresh("picker", "/tmp/repo");
    expect((await hub.state()).picker?.get("/tmp/repo")?.hasMore).toBe(true);
    await hub.refresh("pickerMore", "/tmp/repo");
    expect(picker).toHaveBeenLastCalledWith("/tmp/repo", "base/repo", "next");
    expect(openCache.get("/tmp/repo")).toEqual([
      cachedChoice(1),
      cachedChoice(2),
    ]);
    expect((await hub.state()).picker?.get("/tmp/repo")?.hasMore).toBe(false);
    await hub.refresh("pickerRefresh", "/tmp/repo");
    expect(openCache.get("/tmp/repo")).toEqual([]);
  });

  test("explicit picker refresh revalidates the base and scopes identical PR numbers", async () => {
    const path = "/tmp/repo";
    history = [rawPr(7)];
    const hub = mount([repo(path)]);
    await hub.waitForIdle();
    await hub.refresh("picker", path);
    const selected = (await hub.state()).openPrs.get(path)?.[0];
    base = "different/repo";
    await hub.refresh("pickerRefresh", path);
    expect(picker).toHaveBeenLastCalledWith(path, base, undefined);
    await vi.waitFor(() =>
      expect(discoveryCache.get(path)?.baseRepository).toBe(base),
    );
    expect(selected).toMatchObject({ number: 7, baseRepository: "base/repo" });
    expect((await hub.state()).openPrs.get(path)?.[0]).toMatchObject({
      number: 7,
      baseRepository: base,
    });
  });

  test("picker errors preserve the page and leave Workspace state healthy", async () => {
    history = [rawPr(1)];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    await hub.refresh("picker", "/tmp/repo");
    picker.mockReturnValueOnce(
      Effect.fail(commandError("pr_error", "offline")),
    );
    await hub.refresh("pickerRefresh", "/tmp/repo");
    const state = await hub.state();
    expect(state.picker?.get("/tmp/repo")?.error).toBe("offline");
    expect(state.openPrs.get("/tmp/repo")).toHaveLength(1);
    expect(state.errors.size).toBe(0);
    expect(
      state.associations.get(key("/tmp/repo", "feature"))?.lastError,
    ).toBeNull();
  });

  test("routine polls make no summary or check calls for dozens of terminal candidates", async () => {
    history = Array.from({ length: 60 }, (_, i) => rawPr(i + 1, "MERGED"));
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    const initiallyDetailed = detailCalls.flat();
    expect(initiallyDetailed).toHaveLength(1);
    detailCalls.length = 0;
    await poll(hub);
    await poll(hub);
    expect(list).toHaveBeenCalledTimes(3);
    expect(batchGet).not.toHaveBeenCalled();
    expect(list.mock.calls[1]?.[3]).toEqual(new Set(["feature"]));
    expect(detailCalls).toEqual([]);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      initiallyDetailed[0],
    );
  });

  test("status changes skip PR reconciliation while a moved checkout triggers it", async () => {
    const project = repo("/tmp/repo", ["feature"]);
    const inputs = vi.fn(cache.getWorkspaceInputs);
    const hub = mount([project], { ...cache, getWorkspaceInputs: inputs });
    await hub.waitForIdle();
    const [tree] = project.worktrees;
    if (!tree) throw new Error("Missing fixture worktree");
    project.worktrees[0] = { ...tree, changedFiles: tree.changedFiles + 1 };
    await hub.update([project]);
    expect(inputs).toHaveBeenCalledTimes(1);
    project.worktrees[0] = { ...tree, path: "/tmp/moved" };
    await hub.update([project]);
    expect(inputs).toHaveBeenCalledTimes(2);
  });

  test("shares the push-destination limit across repositories", async () => {
    const held = gate();
    destinationGate = held.promise;
    const repos = Array.from({ length: 8 }, (_, i) =>
      repo(`/tmp/repo-${i}`, ["feature"]),
    );
    const hub = mount(repos);
    try {
      await vi.waitFor(() => expect(activeDestinations).toBe(4));
      expect(list).not.toHaveBeenCalled();
    } finally {
      held.release();
      destinationGate = null;
    }
    await hub.waitForIdle();
    expect(peakDestinations).toBe(4);
    expect(activeDestinations).toBe(0);
  });

  test("bounds push-destination work for large worktree lists", async () => {
    const held = gate();
    destinationGate = held.promise;
    const hub = mount([
      repo(
        "/tmp/repo",
        Array.from({ length: 40 }, (_, index) => `feature-${index}`),
      ),
    ]);
    await vi.waitFor(() => expect(activeDestinations).toBe(4));
    held.release();
    destinationGate = null;
    await hub.waitForIdle();
    expect(peakDestinations).toBe(4);
  });

  test("only associated PRs request review details in a mixed check batch", async () => {
    history = [rawPr(1), rawPr(2), rawPr(3, "OPEN", "second")];
    const hub = mount([repo("/tmp/repo", ["feature", "second"])]);
    await hub.waitForIdle();
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls.flat().toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
    expect(reviewCalls).toEqual([3]);
  });

  test.each(["details unavailable", null])(
    "missing reviews keep cached review context when the check error is %s",
    async (error) => {
      const path = "/tmp/repo";
      const workspace = key(path, "feature");
      history = [rawPr(1)];
      const cached = normalizeGhPr(history[0], base, 1);
      if (!cached) throw new Error("Missing fixture PR");
      const reviews = {
        requests: [{ login: "alice", excerpt: "Fix the fallback", url: "" }],
        approvals: 0,
        more: false,
      };
      const threads = { unresolved: 1, more: false };
      workspaceCache.set(workspace, {
        ...cachedWorkspace(1),
        pr: { ...cached, checks: [], checksComplete: true, reviews, threads },
      });
      detailError = error;
      const hub = mount([repo(path, ["feature"])]);
      await hub.waitForIdle();
      expect((await hub.prData()).get(workspace)).toMatchObject({
        reviews,
        threads,
        checksComplete: true,
        lastError: detailError,
      });
    },
  );

  test.each(["MERGED", "CLOSED"])(
    "failed details cannot replace newly discovered %s facts with cached OPEN facts",
    async (state) => {
      history = [{ ...rawPr(1), headRefOid: "old-head" }];
      const hub = mount([repo("/tmp/repo", ["feature"])]);
      await hub.waitForIdle();
      detailError = "details unavailable";
      history = [rawPr(1, state)];
      await poll(hub);
      const pr = (await hub.prData()).get(key("/tmp/repo", "feature"));
      expect(pr?.state).toBe(state);
      expect(pr?.checksComplete).toBe(false);
      expect(pr?.lastError).toBe(detailError);
    },
  );

  test("terminal associations with unknown heads do not reuse complete checks on later polls", async () => {
    history = [
      {
        ...rawPr(1, "MERGED", "feature", "fork/repo", null),
        updatedAt: new Date(Date.now() - 60_000).toISOString(),
      },
      rawPr(2, "MERGED", "other"),
    ];
    const first = mount([repo("/tmp/repo", ["feature"])]);
    await first.waitForIdle();
    expect(detailCalls).toEqual([[1]]);
    await poll(first);
    expect(detailCalls).toEqual([[1], [1]]);
    await first.close();
    const reopened = mount([repo("/tmp/repo", ["feature"])]);
    await reopened.waitForIdle();
    expect(list).toHaveBeenCalledTimes(2);
    expect(detailCalls).toEqual([[1], [1], [1]]);
  });

  test("a PR merged between polls is discovered without manual refresh", async () => {
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    history.push(rawPr(1, "MERGED"));
    await poll(hub);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.state).toBe(
      "MERGED",
    );
    expect(list).toHaveBeenCalledTimes(2);
    expect(batchGet).not.toHaveBeenCalled();
  });

  test("looks up an automatic match by number when it disappears from open results", async () => {
    history = [
      rawPr(1, "OPEN"),
      rawPr(2, "MERGED"),
      rawPr(3, "CLOSED", "other"),
    ];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      1,
    );
    history[0] = rawPr(1, "MERGED");
    await poll(hub);
    expect(list).toHaveBeenCalledTimes(2);
    expect(get).toHaveBeenCalledExactlyOnceWith("/tmp/repo", "base/repo", 1);
    expect(branchHistory).toHaveBeenCalledTimes(2);
    expect(list.mock.calls[1]?.[3]).toEqual(new Set(["feature"]));
    const state = await hub.state();
    expect(prData(state).get(key("/tmp/repo", "feature"))?.state).toBe(
      "MERGED",
    );
    expect(state.openPrs.has("/tmp/repo")).toBe(false);
  });

  test("a poll detects competing open PRs for an automatic match", async () => {
    history = [rawPr(1)];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    history.push(rawPr(2));
    await poll(hub);
    expect(
      (await hub.state()).associations.get(key("/tmp/repo", "feature")),
    ).toMatchObject({
      pr: null,
      candidates: [{ number: 2 }, { number: 1 }],
    });
    expect(batchGet).not.toHaveBeenCalled();
  });

  test("a new fork sharing an open-only head gets all states within the fresh window", async () => {
    const path = "/tmp/repo";
    destinations.set("second", { repository: "other/repo", branch: "feature" });
    history = [rawPr(1, "MERGED"), rawPr(2, "CLOSED", "feature", "other/repo")];
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    await poll(hub);
    expect(discoveryCache.get(path)?.openOnlyBranches).toEqual(["feature"]);
    await hub.update([repo(path, ["feature", "second"])]);
    await hub.waitForIdle();
    expect(list).toHaveBeenLastCalledWith(
      path,
      "base/repo",
      ["feature"],
      new Set(),
    );
    expect((await hub.prData()).get(key(path, "second"))?.number).toBe(2);
    expect(discoveryCache.get(path)?.openOnlyBranches).toEqual([]);
  });

  test("a failed head read still publishes and persists the by-number lifecycle", async () => {
    const path = "/tmp/repo";
    history = [rawPr(7)];
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    history = [rawPr(7, "CLOSED")];
    branchHistory.mockReturnValueOnce(
      Effect.fail(commandError("pr_error", "head unavailable")),
    );
    await poll(hub);
    for (const entries of [(await hub.state()).associations, workspaceCache])
      expect(entries.get(key(path, "feature"))).toMatchObject({
        pr: { number: 7, state: "CLOSED" },
        lastError: "head unavailable",
      });
  });

  test.each(["OPEN", "CLOSED"])(
    "a failed explicit %s lookup retains only the same identity until retry",
    async (state) => {
      const path = "/tmp/repo";
      const identity = key(path, "feature");
      history = [rawPr(7, state)];
      explicitCache.set(identity, { baseRepository: "base/repo", number: 7 });
      const hub = mount([repo(path, ["feature"])]);
      await hub.waitForIdle();
      getError = "lookup failed";
      await poll(hub);
      for (const entries of [(await hub.state()).associations, workspaceCache])
        expect(entries.get(identity)).toMatchObject({
          pr: { number: 7, state },
          lastError: getError,
        });
      getError = null;
      history = [rawPr(7, "MERGED")];
      await poll(hub);
      expect(workspaceCache.get(identity)).toMatchObject({
        pr: { number: 7, state: "MERGED" },
        lastError: null,
      });
      explicitCache.set(identity, { baseRepository: "base/repo", number: 8 });
      getError = "lookup failed";
      await poll(hub);
      expect(workspaceCache.get(identity)?.pr).toBeNull();
    },
  );

  test.each(["feature", "review/feature"])(
    "truncated open results keep candidates for %s without automatic selection",
    async (head) => {
      destinations.set("feature", { repository: "fork/repo", branch: head });
      list.mockReturnValueOnce(
        Effect.succeed(
          new Map([
            [
              head,
              {
                nodes: [
                  rawPr(1, "OPEN", head),
                  rawPr(2, "OPEN", head, "other/repo"),
                ],
                truncated: true,
              },
            ],
          ]),
        ),
      );
      const hub = mount([repo("/tmp/repo", ["feature"])]);
      await hub.waitForIdle();
      expect(
        (await hub.state()).associations.get(key("/tmp/repo", "feature")),
      ).toMatchObject({
        pr: null,
        candidates: [{ number: 1 }],
        lastError: expect.stringContaining("explicitly"),
      });
    },
  );

  test("reconciliation replaces an earlier open page when a new Workspace needs all states", async () => {
    const path = "/tmp/repo";
    destinations.set("second", { repository: "other/repo", branch: "feature" });
    history = [rawPr(1, "MERGED")];
    const hub = mount([repo(path, ["feature"])]);
    await hub.waitForIdle();
    const held = gate();
    list.mockReturnValueOnce(
      Effect.promise(async () => {
        await held.promise;
        return new Map([["feature", { nodes: [rawPr(7)] }]]);
      }),
    );
    vi.advanceTimersByTime(120_000);
    const pending = hub.refresh("poll");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    const changed = hub.update([repo(path, ["feature", "second"])]);
    try {
      await vi.waitFor(() => expect(hydrationRead).toHaveBeenCalledTimes(2));
    } finally {
      held.release();
    }
    await Promise.all([pending, changed]);
    await hub.waitForIdle();
    expect(list).toHaveBeenLastCalledWith(
      path,
      "base/repo",
      ["feature"],
      new Set(),
    );
    expect(discoveryCache.get(path)?.prs.map((pr) => pr.number)).toEqual([1]);
    expect(workspaceCache.get(key(path, "feature"))?.pr?.number).toBe(1);
  });

  test.each([false, true])(
    "fresh branch candidates survive a failed explicit lookup (truncated: %s)",
    async (truncated) => {
      const identity = key("/tmp/repo", "feature");
      history = [rawPr(7, "CLOSED")];
      explicitCache.set(identity, { baseRepository: "base/repo", number: 7 });
      const hub = mount([repo("/tmp/repo", ["feature"])]);
      await hub.waitForIdle();
      history.push(rawPr(8));
      if (truncated)
        list.mockReturnValueOnce(
          Effect.succeed(
            new Map([["feature", { nodes: [rawPr(8)], truncated: true }]]),
          ),
        );
      getError = "lookup failed";
      await poll(hub);
      for (const entries of [(await hub.state()).associations, workspaceCache])
        expect(entries.get(identity)).toMatchObject({
          pr: { number: 7, state: "CLOSED" },
          lastError: getError,
          candidates: [{ number: 8 }, { number: 7 }],
          newerOpenPr: 8,
        });
    },
  );

  test("polls keep an explicit open choice and recheck known alternatives", async () => {
    const identity = key("/tmp/repo", "feature");
    history = [rawPr(7), rawPr(8)];
    explicitCache.set(identity, { baseRepository: "base/repo", number: 7 });
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    await poll(hub);
    expect(workspaceCache.get(identity)).toMatchObject({
      pr: { number: 7 },
      candidates: [{ number: 8 }, { number: 7 }],
    });
    history = [rawPr(7), rawPr(8, "CLOSED")];
    await poll(hub);
    expect(
      workspaceCache.get(identity)?.candidates.map((pr) => pr.number),
    ).toEqual([7]);
  });

  test("polling preserves a closed explicit link and its newer open PR hint", async () => {
    history = [rawPr(1, "CLOSED"), rawPr(2)];
    const identity = key("/tmp/repo", "feature");
    explicitCache.set(identity, { baseRepository: "base/repo", number: 1 });
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    await hub.refresh("manual");
    await poll(hub);
    expect((await hub.state()).associations.get(identity)).toMatchObject({
      pr: { number: 1 },
      newerOpenPr: 2,
      candidates: [{ number: 2 }, { number: 1 }],
    });
  });

  test("polls refresh a linked closed PR by number until it reopens", async () => {
    history = [rawPr(1, "CLOSED")];
    explicitCache.set(key("/tmp/repo", "feature"), {
      baseRepository: "base/repo",
      number: 1,
    });
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    await poll(hub);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.state).toBe(
      "CLOSED",
    );
    history = [rawPr(1)];
    await poll(hub);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.state).toBe(
      "OPEN",
    );
    expect(get).toHaveBeenCalledTimes(1);
    expect(picker).not.toHaveBeenCalled();
  });

  test("a new session reuses a fresh merged match and then polls for open PRs", async () => {
    history = [rawPr(1, "MERGED")];
    const first = mount([repo("/tmp/repo", ["feature"])]);
    await first.waitForIdle();
    await first.close();
    list.mockClear();
    baseRead.mockClear();
    batchGet.mockClear();
    detailCalls.length = 0;
    const second = mount([repo("/tmp/repo", ["feature"])]);
    await second.waitForIdle();
    expect(list).not.toHaveBeenCalled();
    expect(baseRead).not.toHaveBeenCalled();
    expect(detailCalls).toEqual([]);
    expect(
      (await second.prData()).get(key("/tmp/repo", "feature"))?.number,
    ).toBe(1);
    await poll(second);
    expect(list).toHaveBeenCalledExactlyOnceWith(
      "/tmp/repo",
      base,
      ["feature"],
      new Set(["feature"]),
    );
  });

  test("branch discovery finds PRs closed while the TUI was not running", async () => {
    const first = mount([repo("/tmp/repo", ["feature"])]);
    await first.waitForIdle();
    await first.close();
    vi.advanceTimersByTime(120_000);
    history = [rawPr(2, "CLOSED")];
    const second = mount([repo("/tmp/repo", ["feature"])]);
    await second.waitForIdle();
    expect(
      (await second.prData()).get(key("/tmp/repo", "feature"))?.number,
    ).toBe(2);
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("new Workspaces query missing branches even with a fresh discovery snapshot", async () => {
    history = [rawPr(1, "MERGED", "old")];
    const hub = mount([repo()]);
    await hub.waitForIdle();
    void hub.update([repo("/tmp/repo", ["old", "feature"])]);
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(2);
    expect((await hub.prData()).get(key("/tmp/repo", "old"))?.number).toBe(1);
    history.push(rawPr(2, "CLOSED"));
    await poll(hub);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      2,
    );
    await hub.refresh("manual", "/tmp/repo");
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(4);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      2,
    );
  });

  test("mixed-case repository identities share a detail batch and use canonical spelling", async () => {
    base = "Owner/Repo";
    history = [rawPr(1)];
    explicitCache.set(key("/tmp/repo", "feature"), {
      baseRepository: "OWNER/REPO",
      number: 2,
    });
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect(detailCalls).toHaveLength(1);
    expect(detailCalls[0]?.toSorted((a, b) => a - b)).toEqual([1, 2]);
    expect(
      new Set(
        discoveryCache.get("/tmp/repo")?.prs.map((pr) => pr.baseRepository),
      ),
    ).toEqual(new Set(["owner/repo"]));
  });

  test("discovery is persisted once per refresh and not rewritten for a fresh read", async () => {
    history = [rawPr(1, "MERGED")];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect(discoveryWrites).toBe(1);
    await poll(hub);
    expect(discoveryWrites).toBe(2);
    await hub.refresh("poll");
    await hub.waitForIdle();
    expect(discoveryWrites).toBe(2);
  });

  test("in-flight discovery cannot recreate a removed project's cache before the registry view updates", async () => {
    const held = gate();
    holdList = held.promise;
    const hub = mount([repo()]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    removedRegistration = true;
    discoveryCache.clear();
    holdList = null;
    held.release();
    await hub.waitForIdle();
    expect(discoveryCache.size).toBe(0);
    void hub.update([]);
    await hub.waitForIdle();
    removedRegistration = false;
    void hub.update([{ ...repo(), id: RegistrationId("new-registration") }]);
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(2);
  });

  test("a replacement registration discards branch results even when the UI missed removal", async () => {
    history = [rawPr(1)];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    discoveryCache.clear();
    workspaceCache.clear();
    history.push(rawPr(2));
    void hub.update([
      {
        ...repo("/tmp/repo", ["feature"]),
        id: RegistrationId("new-registration"),
      },
    ]);
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(2);
    expect(
      discoveryCache
        .get("/tmp/repo")
        ?.prs.map((pr) => pr.number)
        .toSorted(),
    ).toEqual([1, 2]);
  });

  test("worktree changes in one repository do not restart another repository's discovery", async () => {
    const held = gate();
    heldRepo = "/tmp/a";
    holdList = held.promise;
    const hub = mount([repo("/tmp/a"), repo("/tmp/b")]);
    await vi.waitFor(async () => {
      expect(list).toHaveBeenCalledTimes(2);
      expect((await hub.state()).refreshing.has("/tmp/b")).toBe(false);
    });
    const changed = hub.update([repo("/tmp/a"), repo("/tmp/b", ["feature"])]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(3));
    expect(list.mock.calls.filter((call) => call[0] === "/tmp/a")).toHaveLength(
      1,
    );
    expect(list.mock.calls.filter((call) => call[0] === "/tmp/b")).toHaveLength(
      2,
    );
    holdList = null;
    held.release();
    await changed;
    await hub.waitForIdle();
    expect(discoveryCache.has("/tmp/a")).toBe(true);
  });
});

describe("PrHub refresh requests", () => {
  test("a manual refresh shares the initial branch scan", async () => {
    const held = gate();
    holdList = held.promise;
    const hub = mount([repo()]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const manual = hub.refresh("manual");
    holdList = null;
    held.release();
    await manual;
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(1);
  });

  test("a manual refresh waits for a routine poll and then requests a new scan", async () => {
    const hub = mount([repo()]);
    await hub.waitForIdle();
    const held = gate();
    holdList = held.promise;
    vi.advanceTimersByTime(120_000);
    void hub.refresh("poll");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    const manual = hub.refresh("manual");
    expect(list).toHaveBeenCalledTimes(2);
    holdList = null;
    held.release();
    await manual;
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(3);
  });

  test("interrupting the first poll caller leaves discovery running for a second caller", async () => {
    history = [rawPr(1)];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    vi.advanceTimersByTime(31_000);
    const held = gate();
    holdList = held.promise;
    const firstPoll = hub.forkRefresh("poll", "/tmp/repo");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    const waitingPoll = hub.refresh("poll", "/tmp/repo");
    await Effect.runPromise(Fiber.interrupt(firstPoll));
    history[0] = rawPr(1, "MERGED");
    holdList = null;
    held.release();
    await waitingPoll;
    await hub.waitForIdle();
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.state).toBe(
      "MERGED",
    );
    expect(list).toHaveBeenCalledTimes(2);
  });

  test.each(["history", "workspace"])(
    "queued polls share a failed %s request without retrying it",
    async (failure) => {
      const held = gate();
      holdList = held.promise;
      if (failure === "history") listError = "offline";
      else {
        failWorkspaceReads = true;
        destinationGate = held.promise;
      }
      const hub = mount([repo("/tmp/repo", ["feature"])]);
      await vi.waitFor(() =>
        expect(
          failure === "history" ? list.mock.calls.length : activeDestinations,
        ).toBe(1),
      );
      const waiting = [hub.refresh("poll"), hub.refresh("poll")];
      holdList = null;
      held.release();
      await Promise.all(waiting);
      await hub.waitForIdle();
      expect(list).toHaveBeenCalledTimes(failure === "history" ? 1 : 0);
      expect((await hub.state()).errors.size).toBe(1);
    },
  );

  test("failed base resolution backs off automatic requests but manual refresh retries", async () => {
    baseError = "not authenticated";
    const hub = mount([repo()]);
    await hub.waitForIdle();
    await poll(hub);
    await poll(hub);
    expect(baseRead).toHaveBeenCalledTimes(1);
    expect(list).not.toHaveBeenCalled();
    baseError = null;
    await hub.refresh("manual");
    await hub.waitForIdle();
    expect(baseRead).toHaveBeenCalledTimes(2);
    expect(list).toHaveBeenCalledTimes(1);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test("manual refresh bypasses the discovery retry delay", async () => {
    listError = "offline";
    const hub = mount([repo()]);
    await hub.waitForIdle();
    listError = null;
    await hub.refresh("manual");
    await poll(hub);
    expect(list).toHaveBeenCalledTimes(3);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test("manual refresh can discover a changed base repository during discovery backoff", async () => {
    listError = "offline";
    const hub = mount([repo()]);
    await hub.waitForIdle();
    listError = null;
    base = "new/repo";
    await poll(hub);
    expect(baseRead).toHaveBeenCalledTimes(1);
    await hub.refresh("manual");
    await hub.waitForIdle();
    expect(list.mock.calls.map((call) => call[1])).toEqual([
      "base/repo",
      "new/repo",
    ]);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test("manual failure retains associations as stale and a later refresh clears the error", async () => {
    history = [rawPr(1, "OPEN")];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      1,
    );
    listError = "incomplete pagination";
    await hub.refresh("manual");
    await hub.waitForIdle();
    const stale = await hub.state();
    expect(stale.errors.get("/tmp/repo")).toContain(listError);
    expect(
      stale.associations.get(key("/tmp/repo", "feature"))?.lastError,
    ).toContain(listError);
    expect(prData(stale).get(key("/tmp/repo", "feature"))?.number).toBe(1);
    listError = null;
    await poll(hub);
    expect(list).toHaveBeenCalledTimes(3);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test("targeted refresh isolates repositories with the same display name", async () => {
    listError = "offline";
    const hub = mount([repo("/tmp/a"), repo("/tmp/b")]);
    await hub.waitForIdle();
    list.mockClear();
    listError = "retry failed";
    await hub.refresh("manual", "/tmp/a");
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(1);
    const { errors } = await hub.state();
    expect(errors.get("/tmp/a")).toContain("retry failed");
    expect(errors.get("/tmp/b")).toContain("offline");
    list.mockClear();
    await hub.refresh("manual", "same-name");
    expect(list).not.toHaveBeenCalled();
  });

  test("a manual refresh sharing a branch scan still refreshes external and terminal PRs", async () => {
    history = [rawPr(1, "MERGED")];
    explicitCache.set(key("/tmp/repo", "feature"), {
      baseRepository: "external/repo",
      number: 8,
    });
    const held = gate();
    holdList = held.promise;
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const manual = hub.refresh("manual");
    holdList = null;
    held.release();
    await manual;
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(1);
    expect(batchGet).toHaveBeenCalledTimes(2);
    expect(detailCalls.flat().filter((number) => number === 8)).toHaveLength(2);
  });

  test("queued manual discovery uses current Workspaces and preserves their Explicit PR Associations", async () => {
    const held = gate();
    holdList = held.promise;
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(1));
    const manual = hub.refresh("manual");
    explicitCache.set(key("/tmp/repo", "second"), {
      baseRepository: "base/repo",
      number: 2,
    });
    history = [rawPr(2, "MERGED", "second")];
    void hub.update([repo("/tmp/repo", ["feature", "second"])]);
    holdList = null;
    held.release();
    await manual;
    await hub.waitForIdle();
    expect(explicitCache.get(key("/tmp/repo", "second"))?.number).toBe(2);
    expect(
      (await hub.state()).associations.get(key("/tmp/repo", "second")),
    ).toMatchObject({ explicit: true, pr: { number: 2 } });
  });

  test("a topology change during manual discovery cannot prune new explicit choices", async () => {
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    const held = gate();
    holdList = held.promise;
    const manual = hub.refresh("manual");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    explicitCache.set(key("/tmp/repo", "second"), {
      baseRepository: "base/repo",
      number: 2,
    });
    history = [rawPr(2, "MERGED", "second")];
    void hub.update([repo("/tmp/repo", ["feature", "second"])]);
    holdList = null;
    held.release();
    await manual;
    await hub.waitForIdle();
    expect(explicitCache.get(key("/tmp/repo", "second"))?.number).toBe(2);
    expect(
      (await hub.state()).associations.get(key("/tmp/repo", "second")),
    ).toMatchObject({ explicit: true, pr: { number: 2 } });
  });
});

describe("PrHub Explicit PR Associations", () => {
  test("preserves a main-worktree Explicit PR Association through pruning and refresh failures", async () => {
    history = [rawPr(1), rawPr(2, "OPEN", "second")];
    const identity = key("/tmp/repo", "feature");
    const explicit = { baseRepository: "external/repo", number: 8 };
    explicitCache.set(identity, explicit);
    explicitCache.set(key("/tmp/repo", "removed"), explicit);
    const hub = mount([repoWithMainWorktree()]);
    await hub.waitForIdle();
    const assertAssociations = async (lastError: string | null) => {
      const { associations } = await hub.state();
      for (const [branch, number] of [
        ["feature", 8],
        ["second", 2],
      ] as const) {
        const workspace = key("/tmp/repo", branch);
        expect(associations.get(workspace)).toMatchObject({
          pr: { number },
          explicit: branch === "feature",
          lastError,
        });
        expect(workspaceCache.get(workspace)).toMatchObject({
          pr: { number },
          lastError,
        });
      }
      expect(explicitCache.get(identity)).toEqual(explicit);
    };
    await assertAssociations(null);
    expect((await hub.prData()).get(identity)).toMatchObject({
      baseRepository: "external/repo",
      state: "MERGED",
    });
    expect(explicitCache.has(key("/tmp/repo", "removed"))).toBe(false);
    listError = "discovery failed";
    await hub.refresh("manual");
    await hub.waitForIdle();
    await assertAssociations(listError);
    expect((await hub.state()).errors.get("/tmp/repo")).toContain(listError);
    listError = null;
    await poll(hub);
    await assertAssociations(null);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test("a newly linked local OPEN PR updates the association without populating the picker", async () => {
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    get.mockReturnValueOnce(Effect.succeed(rawPr(99)));
    await hub.setExplicit("/tmp/repo", "feature", {
      baseRepository: "base/repo",
      number: 99,
    } as PrFacts);
    await hub.waitForIdle();
    expect(
      (await hub.state()).openPrs.get("/tmp/repo")?.map((pr) => pr.number),
    ).toBeUndefined();
    expect(discoveryCache.get("/tmp/repo")?.prs.map((pr) => pr.number)).toEqual(
      [99],
    );
    expect(picker).not.toHaveBeenCalled();
  });

  test("saving a link checks the registration it was chosen under", async () => {
    const setExplicit = vi.fn(cache.setExplicit);
    const hub = mount([repo("/tmp/repo", ["feature"])], {
      ...cache,
      setExplicit,
    });
    await hub.waitForIdle();
    const link = { baseRepository: "base/repo", number: 1 };
    await hub.setExplicit("/tmp/repo", "feature", link as PrFacts);
    await hub.waitForIdle();
    expect(setExplicit).toHaveBeenCalledExactlyOnceWith(
      "/tmp/repo",
      "feature",
      link,
      RegistrationId("/tmp/repo"),
    );
  });

  test("cleared external Explicit PR Associations are pruned from discovery", async () => {
    explicitCache.set(key("/tmp/repo", "feature"), {
      baseRepository: "external/repo",
      number: 99,
    });
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    expect(discoveryCache.get("/tmp/repo")?.explicitPrs).toHaveLength(1);
    await hub.clearExplicit("/tmp/repo", "feature");
    await hub.waitForIdle();
    expect(discoveryCache.get("/tmp/repo")?.explicitPrs).toEqual([]);
  });

  test("fetches an external Explicit PR Association once for shared Workspaces and retains it after closure", async () => {
    history = [rawPr(1), rawPr(2, "MERGED")];
    const association = { baseRepository: "external/repo", number: 8 };
    explicitCache.set(key("/tmp/repo", "feature"), association);
    explicitCache.set(key("/tmp/repo", "second"), association);
    const hub = mount([repo("/tmp/repo", ["feature", "second"])]);
    await hub.waitForIdle();
    expect(get).toHaveBeenCalledTimes(1);
    expect(get).toHaveBeenLastCalledWith("/tmp/repo", "external/repo", 8);
    await poll(hub);
    expect(get.mock.calls.filter((call) => call[2] === 8)).toHaveLength(1);
    const entry = (await hub.state()).associations.get(
      key("/tmp/repo", "feature"),
    );
    expect(entry?.pr).toMatchObject({
      number: 8,
      state: "MERGED",
      baseRepository: "external/repo",
    });
    expect(entry?.explicit).toBe(true);
    expect(entry?.newerOpenPr).toBe(1);
    await hub.clearExplicit("/tmp/repo", "feature");
    await hub.waitForIdle();
    const state = await hub.state();
    expect(
      state.associations
        .get(key("/tmp/repo", "feature"))
        ?.candidates.map((pr) => pr.baseRepository),
    ).toEqual(["base/repo", "base/repo"]);
    expect(prData(state).get(key("/tmp/repo", "feature"))?.number).toBe(1);
  });

  test("a failed explicit identity leaves healthy associations and persisted discovery available", async () => {
    history = [rawPr(1)];
    explicitCache.set(key("/tmp/repo", "second"), {
      baseRepository: "external/repo",
      number: 8,
    });
    getError = "fork unavailable";
    const hub = mount([repo("/tmp/repo", ["feature", "second"])]);
    await hub.waitForIdle();
    expect(discoveryCache.get("/tmp/repo")?.prs.map((pr) => pr.number)).toEqual(
      [1],
    );
    const state = await hub.state();
    expect(prData(state).get(key("/tmp/repo", "feature"))?.number).toBe(1);
    expect(
      state.associations.get(key("/tmp/repo", "feature"))?.lastError,
    ).toBeNull();
    expect(
      state.associations.get(key("/tmp/repo", "second"))?.lastError,
    ).toContain(getError);
    await poll(hub);
    expect(list).toHaveBeenCalledTimes(2);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.number).toBe(
      1,
    );
  });

  test("a healthy explicit association does not inherit sibling check errors", async () => {
    history = [rawPr(1), rawPr(2)];
    explicitCache.set(key("/tmp/repo", "feature"), {
      baseRepository: "base/repo",
      number: 1,
    });
    detailErrors.set(2, "incomplete sibling checks");
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    await poll(hub);
    const state = await hub.state();
    expect(
      prData(state).get(key("/tmp/repo", "feature"))?.lastError,
    ).toBeNull();
    expect(
      state.associations.get(key("/tmp/repo", "feature"))?.lastError,
    ).toBeNull();
    expect(state.errors.size).toBe(0);
  });

  test("focused identity errors and incomplete details propagate instead of looking fresh", async () => {
    history = [rawPr(1, "OPEN")];
    explicitCache.set(key("/tmp/repo", "feature"), {
      baseRepository: "external/repo",
      number: 8,
    });
    get.mockReturnValueOnce(Effect.succeed(rawPr(8, "OPEN")));
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    getError = "identity unavailable";
    history[0] = rawPr(1, "MERGED");
    await poll(hub);
    expect((await hub.state()).errors.get("/tmp/repo")).toContain(getError);
    getError = null;
    detailError = "incomplete checks";
    await hub.refresh("manual");
    await hub.waitForIdle();
    const state = await hub.state();
    expect(state.errors.get("/tmp/repo")).toBe(detailError);
    expect(state.associations.get(key("/tmp/repo", "feature"))?.lastError).toBe(
      detailError,
    );
    detailError = null;
    await poll(hub);
    expect((await hub.state()).errors.size).toBe(0);
  });

  test.each(["post-merge", "set explicit", "clear explicit"])(
    "%s refresh bypasses automatic discovery backoff",
    async (action) => {
      listError = "offline";
      const hub = mount([repo("/tmp/repo", ["feature"])]);
      await hub.waitForIdle();
      listError = null;
      if (action === "post-merge") await hub.refresh("action", "/tmp/repo");
      else if (action === "set explicit")
        await hub.setExplicit("/tmp/repo", "feature", {
          baseRepository: "base/repo",
          number: 1,
        } as PrFacts);
      else await hub.clearExplicit("/tmp/repo", "feature");
      await hub.waitForIdle();
      expect(list).toHaveBeenCalledTimes(2);
    },
  );

  test("explicit changes and post-submission reads wait for older requests and use focused refresh", async () => {
    history = [rawPr(1)];
    const hub = mount([repo("/tmp/repo", ["feature"])]);
    await hub.waitForIdle();
    const held = gate();
    holdList = held.promise;
    vi.advanceTimersByTime(120_000);
    void hub.refresh("poll");
    await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    const update = hub.setExplicit("/tmp/repo", "feature", {
      baseRepository: "base/repo",
      number: 1,
    } as PrFacts);
    expect(list).toHaveBeenCalledTimes(2);
    holdList = null;
    held.release();
    await update;
    await hub.waitForIdle();
    expect(
      (await hub.state()).associations.get(key("/tmp/repo", "feature"))
        ?.explicit,
    ).toBe(true);
    history[0] = rawPr(1, "MERGED");
    await hub.refresh("action", "/tmp/repo");
    await hub.waitForIdle();
    expect(list).toHaveBeenCalledTimes(4);
    expect((await hub.prData()).get(key("/tmp/repo", "feature"))?.state).toBe(
      "MERGED",
    );
  });
});
