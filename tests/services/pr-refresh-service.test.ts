import { Database } from "bun:sqlite";
import { it } from "@effect/vitest";
import { Deferred, Effect, Exit, Fiber, Scheduler, Scope } from "effect";
import { TestClock } from "effect/testing";
import { expect, vi } from "vitest";
import { commandError, type WctError } from "../../src/errors";
import { runMigrations } from "../../src/services/db";
import type { GitHubService } from "../../src/services/github-service";
import {
  RegistrationId,
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
} from "../../src/services/identities";
import {
  livePrCacheService,
  type PrCacheServiceApi,
  sqlGetExplicit,
  sqlGetWorkspace,
  sqlPruneWorkspaces,
  sqlSetExplicit,
  sqlSetWorkspace,
  sqlSetWorkspaceError,
  type WorkspacePrEntry,
} from "../../src/services/pr-cache-service";
import {
  type PrRefreshRepository,
  PrRefreshService,
} from "../../src/services/pr-refresh-service";
import * as processService from "../../src/services/process";
import { wctTestLayer } from "../helpers/effect-vitest";
import { prFacts } from "../helpers/pr";

const repo: PrRefreshRepository = {
  id: RegistrationId("one"),
  repoPath: "/repo",
  worktrees: [],
};

const workspaceCache = Effect.gen(function* () {
  const db = yield* Effect.acquireRelease(
    Effect.sync(() => new Database(":memory:")),
    (db) => Effect.sync(() => db.close()),
  );
  runMigrations(db);
  const prCache: Partial<PrCacheServiceApi> = {
    getWorkspaceInputs: (path, requested) =>
      Effect.sync(() =>
        requested.map((branch) => ({
          branch,
          explicit: sqlGetExplicit(db, path, branch),
          cached: sqlGetWorkspace(db, path, branch),
        })),
      ),
    setWorkspace: (path, branch, entry) =>
      Effect.sync(() => sqlSetWorkspace(db, path, branch, entry)),
    setWorkspaceError: (path, branch, error) =>
      Effect.sync(() => sqlSetWorkspaceError(db, path, branch, error)),
    pruneWorkspaces: (path, present) =>
      Effect.sync(() => sqlPruneWorkspaces(db, path, present)),
  };
  return { db, prCache };
});

function fixture(
  fail = false,
  options: {
    waitForStart?: boolean;
    supportsRepository?: GitHubService["supportsRepository"];
    pickerPrs?: unknown[];
    stopping?: Deferred.Deferred<void>;
    cleanup?: Deferred.Deferred<void>;
    resolveBaseRepo?: () => Effect.Effect<string, WctError>;
    getRawPrs?: GitHubService["getRawPrs"];
    prCache?: Partial<PrCacheServiceApi>;
    repository?: PrRefreshRepository;
    discoveryPrs?: unknown[];
  } = {},
) {
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    let scans = 0;
    let resolutions = 0;
    const scanModes: string[] = [];
    let publications = 0;
    let workspacePublications = 0;
    const openPublications: number[][] = [];
    let picker: ReadonlyMap<
      string,
      { loading: boolean; hasMore: boolean; error?: string }
    > = new Map();
    const errors = new Map<string, string>();
    let associations: ReadonlyMap<WorkspaceIdentityKey, WorkspacePrEntry> =
      new Map();
    const layer = wctTestLayer({
      github: {
        supportsRepository:
          options.supportsRepository ?? (() => Effect.succeed(true)),
        isGhInstalled: Effect.succeed(true),
        resolvePr: () => Effect.die("unused"),
        addForkRemote: () => Effect.void,
        fetchBranch: () => Effect.void,
        openPrInBrowser: () => Effect.void,
        resolveBaseRepo: () =>
          Effect.suspend(() => {
            resolutions++;
            return options.resolveBaseRepo?.() ?? Effect.succeed("owner/repo");
          }),
        listOpenPrs: () =>
          Effect.succeed(
            options.pickerPrs
              ? { nodes: options.pickerPrs, cursor: "next" }
              : { nodes: [] },
          ),
        listBranchPrs: (_cwd, base, branches) =>
          Effect.gen(function* () {
            scans++;
            scanModes.push(base);
            if (scans === 1) {
              // A waiter may cancel the read as soon as it observes started.
              yield* Deferred.succeed(started, undefined).pipe(
                Effect.andThen(Deferred.await(release)),
                Effect.ensuring(
                  Effect.gen(function* () {
                    if (options.stopping)
                      yield* Deferred.succeed(options.stopping, undefined);
                    if (options.cleanup) yield* Deferred.await(options.cleanup);
                    yield* Deferred.succeed(stopped, undefined);
                  }),
                ),
              );
            }
            if (fail)
              return yield* commandError("pr_error", "discovery failed");
            return new Map(
              branches.map((branch) => [
                branch,
                {
                  nodes: (options.discoveryPrs ?? []).filter(
                    (value) =>
                      (value as { headRefName: string }).headRefName === branch,
                  ),
                },
              ]),
            );
          }),
        getRawPrs: options.getRawPrs ?? (() => Effect.succeed([])),
        findRemoteForRepo: () => Effect.succeed(null),
      },
      prCache: {
        ...livePrCacheService,
        withWriteBatch: (writes) => writes,
        getDiscovery: () => Effect.succeed(null),
        getWorkspaceInputs: () => Effect.succeed([]),
        setDiscovery: () => Effect.succeed(true),
        setOpenPrs: () => Effect.void,
        pruneWorkspaces: () => Effect.void,
        ...options.prCache,
      },
    });
    const service = yield* PrRefreshService.pipe(Effect.provide(layer));
    const openSession = () =>
      Effect.gen(function* () {
        const scope = yield* Scope.fork(yield* Effect.scope);
        const session = yield* service
          .openSession({
            picker: (update) => {
              picker = update(picker);
            },
            associations: (update) => {
              associations = update(associations);
              workspacePublications++;
              publications++;
            },
            openPrs: (update) => {
              publications++;
              openPublications.push(
                [...update(new Map()).values()].flat().map((pr) => pr.number),
              );
            },
            refreshing: () => {},
            errors: (update) => {
              const next = update(errors);
              errors.clear();
              for (const [key, value] of next) errors.set(key, value);
            },
          })
          .pipe(Scope.provide(scope));
        return { session, close: Scope.close(scope, Exit.void) };
      });
    const { session, close } = yield* openSession();
    const initial = yield* Effect.forkChild(
      session.updateRepositories([options.repository ?? repo]),
      {
        startImmediately: true,
      },
    );
    if (options.waitForStart !== false) yield* Deferred.await(started);
    return {
      session,
      close,
      openSession,
      initial,
      started,
      release,
      stopped,
      errors,
      association: (branch: string) =>
        associations.get(workspaceIdentityKey(repo.repoPath, branch)),
      scans: () => scans,
      resolutions: () => resolutions,
      scanModes,
      publications: () => publications,
      workspacePublications: () => workspacePublications,
      openPublications,
      picker: () => picker.get(repo.repoPath),
    };
  });
}

it.effect(
  "skips unsupported remotes and detects a newly added GitHub remote",
  () =>
    Effect.gen(function* () {
      const { prCache } = yield* workspaceCache;
      let support: Effect.Effect<boolean, WctError> = Effect.succeed(false);
      const pr = {
        number: 7,
        title: "Feature",
        headRefName: "feature",
        updatedAt: "2026-10-15T00:00:00Z",
      };
      const f = yield* fixture(false, {
        waitForStart: false,
        supportsRepository: () => support,
        repository: {
          ...repo,
          worktrees: [
            {
              branch: "feature",
              path: "/missing-wct-repo",
              isMainWorktree: true,
            },
          ],
        },
        prCache,
        discoveryPrs: [{ ...pr, state: "MERGED" }],
        pickerPrs: [{ ...pr, state: "OPEN" }],
      });
      yield* Fiber.join(f.initial);
      yield* f.session.refresh("manual");
      yield* f.session.refresh("picker");
      expect(f.resolutions()).toBe(0);
      expect(f.scans()).toBe(0);
      expect(f.errors.size).toBe(0);
      support = Effect.succeed(true);
      yield* Deferred.succeed(f.release, undefined);
      yield* f.session.refresh("poll");
      expect(f.resolutions()).toBe(1);
      expect(f.scans()).toBe(1);
      yield* f.session.refresh("picker");
      expect(f.openPublications.at(-1)).toEqual([7]);
      expect(f.picker()?.hasMore).toBe(true);
      expect(f.association("feature")?.candidates[0]?.number).toBe(7);
      support = Effect.fail(
        commandError("pr_error", "Unable to inspect Git remotes"),
      );
      yield* f.session.refresh("poll");
      expect(f.errors.get(repo.repoPath)).toContain(
        "Unable to inspect Git remotes",
      );
      expect(f.association("feature")?.candidates[0]?.number).toBe(7);
      support = Effect.succeed(false);
      yield* f.session.refresh("manual");
      expect(f.picker()).toEqual({
        loading: false,
        hasMore: false,
        error: undefined,
      });
      expect(f.openPublications.at(-1)).toEqual([]);
      expect(f.association("feature")).toBeUndefined();
      expect(f.errors.size).toBe(0);
      yield* f.session.refresh("pickerRefresh");
      expect(f.resolutions()).toBe(1);
      expect(f.scans()).toBe(1);
    }),
);

it.effect(
  "picker cancels a pending tree scan when the GitHub remote disappears",
  () =>
    Effect.gen(function* () {
      let supported = true;
      const f = yield* fixture(false, {
        supportsRepository: () => Effect.succeed(supported),
      });
      supported = false;
      yield* f.session.refresh("picker");
      expect(yield* Deferred.isDone(f.stopped)).toBe(true);
      yield* Fiber.join(f.initial);
      expect(f.workspacePublications()).toBe(1);
      expect(f.errors.size).toBe(0);
    }),
);

it.effect(
  "refresh replaces corrupt Workspace caches without blocking healthy branches",
  () =>
    Effect.gen(function* () {
      const { db, prCache } = yield* workspaceCache;
      const branches = ["broken", "healthy"];
      db.run("INSERT INTO workspace_pr_cache VALUES (?, ?, ?, ?, ?)", [
        repo.repoPath,
        "broken",
        "null",
        123,
        "offline",
      ]);
      sqlSetWorkspace(db, repo.repoPath, "healthy", {
        pr: null,
        candidates: [],
        newerOpenPr: null,
        fetchedAt: 123,
        lastError: null,
      });
      const f = yield* fixture(false, {
        repository: {
          ...repo,
          worktrees: branches.map((branch) => ({
            branch,
            path: `/missing-wct-cache-fixture/${branch}`,
            isMainWorktree: false,
          })),
        },
        discoveryPrs: branches.map((branch, index) => ({
          number: index + 1,
          title: branch,
          state: "MERGED",
          headRefName: branch,
          updatedAt: "2026-10-15T00:00:00Z",
        })),
        prCache,
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      expect(f.errors.size).toBe(0);
      for (const branch of branches) {
        expect(sqlGetWorkspace(db, repo.repoPath, branch)).toMatchObject({
          candidates: [{ title: branch }],
          lastError: null,
        });
      }
      yield* f.session.refresh("manual");
      expect(f.errors.size).toBe(0);
      expect(f.scans()).toBe(2);
    }),
);

it.effect(
  "manual requests run behind failed automatic discovery and share a failed manual attempt",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture(true);
      const first = yield* Effect.forkChild(f.session.refresh("manual"), {
        startImmediately: true,
      });
      const second = yield* Effect.forkChild(f.session.refresh("manual"), {
        startImmediately: true,
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(first);
      yield* Fiber.join(second);
      expect(f.scans()).toBe(2);
      expect(f.errors.get("/repo")).toContain("discovery failed");
    }),
);

it.effect(
  "cancelling a waiter preserves discovery and does not start its queued refresh",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      const waiter = yield* Effect.forkChild(f.session.refresh("manual"), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(waiter);
      expect(yield* Deferred.isDone(f.stopped)).toBe(false);
      yield* Deferred.succeed(f.release, undefined);
      yield* f.session.refresh("poll");
      expect(f.scans()).toBe(1);
      expect(f.publications()).toBeGreaterThan(0);
    }),
);

it.effect("worktree metadata changes reuse repository discovery", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Effect.forkChild(
      f.session.updateRepositories([{ ...repo, error: "local scan failed" }]),
      { startImmediately: true },
    );
    expect(yield* Deferred.isDone(f.stopped)).toBe(false);
    yield* Deferred.succeed(f.release, undefined);
    yield* f.session.refresh("poll");
    expect(f.scans()).toBe(1);
  }),
);

it.effect.each(["discovery", "workspace pruning"] as const)(
  "a failed %s write retains discovery and retries storage without discovery backoff",
  (stage) =>
    Effect.gen(function* () {
      let failing = true;
      let writes = 0;
      const write = Effect.suspend(() => {
        writes++;
        return failing ? Effect.die(new Error("storage failed")) : Effect.void;
      });
      const prCache: Partial<PrCacheServiceApi> =
        stage === "discovery"
          ? { setDiscovery: () => write.pipe(Effect.as(true)) }
          : { pruneWorkspaces: () => write };
      const f = yield* fixture(false, { prCache });
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      expect(f.errors.get(repo.repoPath)).toContain("storage failed");
      expect(writes).toBe(1);
      failing = false;
      yield* f.session.refresh("poll");
      expect(writes).toBe(2);
      expect(f.errors.size).toBe(0);
      expect(f.scans()).toBe(1);
      yield* TestClock.adjust(30_000);
      yield* f.session.refresh("poll");
      expect(f.scanModes).toEqual(["owner/repo", "owner/repo"]);
      expect(f.errors.size).toBe(0);
    }),
);

it.effect(
  "replacement registration interrupts obsolete discovery and starts new work",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* f.session.updateRepositories([
        { ...repo, id: RegistrationId("two") },
      ]);
      yield* f.session.refresh("poll");
      expect(yield* Deferred.isDone(f.stopped)).toBe(true);
      expect(f.scans()).toBe(2);
    }),
);

it.effect(
  "completing the acquisition scope releases the session automatically",
  () =>
    Effect.gen(function* () {
      const f = yield* Effect.scoped(fixture());
      yield* Fiber.join(f.initial);
      expect(yield* Deferred.isDone(f.stopped)).toBe(true);
      expect(f.publications()).toBe(0);
      yield* f.session.refresh("manual");
      expect(f.scans()).toBe(1);
    }),
);

it.effect(
  "interrupting the session owner releases discovery and external waiters",
  () =>
    Effect.gen(function* () {
      const ready =
        yield* Deferred.make<Effect.Success<ReturnType<typeof fixture>>>();
      const owner = yield* Effect.forkChild(
        Effect.gen(function* () {
          const f = yield* fixture();
          yield* Deferred.succeed(ready, f);
          return yield* Effect.never;
        }).pipe(Effect.scoped),
      );
      const f = yield* Deferred.await(ready);
      const waiter = yield* Effect.forkChild(f.session.refresh("manual"), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(owner);
      yield* Fiber.join(waiter);
      expect(yield* Deferred.isDone(f.stopped)).toBe(true);
      expect(f.publications()).toBe(0);
      expect(f.scans()).toBe(1);
    }),
);

it.effect(
  "closing a session interrupts owned discovery without closing another session",
  () =>
    Effect.gen(function* () {
      const first = yield* fixture();
      const second = yield* fixture();
      yield* first.close;
      expect(yield* Deferred.isDone(first.stopped)).toBe(true);
      expect(first.publications()).toBe(0);
      expect(yield* Deferred.isDone(second.stopped)).toBe(false);
      yield* Deferred.succeed(second.release, undefined);
      yield* second.session.refresh("poll");
      expect(second.publications()).toBeGreaterThan(0);
    }),
);

it.effect("closing before task startup settles every external waiter", () =>
  Effect.gen(function* () {
    const f = yield* fixture(false, { waitForStart: false });
    const first = yield* Effect.forkChild(f.session.refresh("manual"), {
      startImmediately: true,
    });
    const second = yield* Effect.forkChild(f.session.refresh("manual"), {
      startImmediately: true,
    });
    expect(f.scans()).toBe(0);
    yield* f.close;
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    expect(f.scans()).toBe(0);
    expect(f.publications()).toBe(0);
  }),
);

it.effect(
  "an interrupted replacement leaves the staged cache read uncommitted for retry",
  () =>
    Effect.gen(function* () {
      const stopping = yield* Deferred.make<void>();
      const cleanup = yield* Deferred.make<void>();
      const f = yield* fixture(false, { stopping, cleanup });
      const replacement = [{ ...repo, id: RegistrationId("two") }];
      let reads = 0;
      let commits = 0;
      const prepare = Effect.sync(() => {
        reads++;
        return () => {
          commits++;
          return new Map<WorkspaceIdentityKey, WorkspacePrEntry>();
        };
      });
      const scan = yield* Effect.forkChild(
        f.session.updateRepositories(replacement, prepare),
      );
      yield* Deferred.await(stopping);
      const interrupted = yield* Effect.forkChild(Fiber.interrupt(scan), {
        startImmediately: true,
      });
      yield* Deferred.succeed(cleanup, undefined);
      yield* Fiber.join(interrupted);
      expect(reads).toBe(1);
      expect(commits).toBe(0);
      yield* f.session.updateRepositories(replacement, prepare);
      expect(reads).toBe(2);
      expect(commits).toBe(1);
    }),
);

it.effect("overlapping replacements cannot erase a newer registration", () =>
  Effect.gen(function* () {
    const stopping = yield* Deferred.make<void>();
    const cleanup = yield* Deferred.make<void>();
    const f = yield* fixture(false, { stopping, cleanup });
    const older = yield* Effect.forkChild(
      f.session.updateRepositories([{ ...repo, id: RegistrationId("two") }]),
      { startImmediately: true },
    );
    yield* Deferred.await(stopping);
    const newer = yield* Effect.forkChild(
      f.session.updateRepositories([{ ...repo, id: RegistrationId("three") }]),
      { startImmediately: true },
    );
    yield* Deferred.succeed(cleanup, undefined);
    yield* Fiber.join(older);
    yield* Fiber.join(newer);
    const scans = f.scans();
    yield* f.session.updateRepositories([
      { ...repo, id: RegistrationId("three") },
    ]);
    yield* f.session.refresh("poll");
    expect(f.scans()).toBe(scans);
    expect(f.errors.size).toBe(0);
  }),
);

it.effect.each([3, 4, 6])(
  "concurrent automatic callers reserve only one discovery flight (budget %i)",
  (budget) =>
    Effect.gen(function* () {
      const f = yield* fixture(false, { waitForStart: false });
      const callers = yield* Effect.forEach(
        Array.from({ length: 16 }),
        () => Effect.forkChild(f.session.refresh("poll")),
        { concurrency: 1 },
      );
      yield* Deferred.await(f.started);
      yield* Deferred.succeed(f.release, undefined);
      yield* Effect.forEach(callers, (fiber) => Fiber.join(fiber), {
        concurrency: "unbounded",
      });
      expect(f.scans()).toBe(1);
    }).pipe(Effect.provideService(Scheduler.MaxOpsBeforeYield, budget)),
);

it.effect("base resolution expires ten minutes after success", () =>
  Effect.gen(function* () {
    const f = yield* fixture();
    yield* Deferred.succeed(f.release, undefined);
    yield* Fiber.join(f.initial);
    yield* f.session.refresh("action");
    expect(f.resolutions()).toBe(1);
    yield* TestClock.adjust(599_999);
    yield* f.session.refresh("action");
    expect(f.resolutions()).toBe(1);
    yield* TestClock.adjust(1);
    yield* f.session.refresh("action");
    expect(f.resolutions()).toBe(2);
  }),
);

it.effect("manual bypass resolves once for concurrent manual waiters", () =>
  Effect.gen(function* () {
    const resolving = yield* Deferred.make<void>();
    const releaseBase = yield* Deferred.make<void>();
    let calls = 0;
    const f = yield* fixture(false, {
      resolveBaseRepo: () =>
        Effect.gen(function* () {
          if (++calls === 2) {
            yield* Deferred.succeed(resolving, undefined);
            yield* Deferred.await(releaseBase);
          }
          return "owner/repo";
        }),
    });
    yield* Deferred.succeed(f.release, undefined);
    yield* Fiber.join(f.initial);
    const first = yield* Effect.forkChild(f.session.refresh("manual"), {
      startImmediately: true,
    });
    yield* Deferred.await(resolving);
    const second = yield* Effect.forkChild(f.session.refresh("manual"), {
      startImmediately: true,
    });
    yield* Deferred.succeed(releaseBase, undefined);
    yield* Fiber.join(first);
    yield* Fiber.join(second);
    expect(f.resolutions()).toBe(2);
    yield* f.session.refresh("action");
    expect(f.resolutions()).toBe(2);
    yield* f.session.refresh("manual");
    expect(f.resolutions()).toBe(3);
  }),
);

it.effect(
  "replacement interrupts an obsolete base lookup and resolves anew",
  () =>
    Effect.gen(function* () {
      const resolving = yield* Deferred.make<void>();
      const interrupted = yield* Deferred.make<void>();
      let calls = 0;
      const f = yield* fixture(false, {
        waitForStart: false,
        resolveBaseRepo: () =>
          Effect.gen(function* () {
            if (++calls === 1) {
              yield* Deferred.succeed(resolving, undefined);
              return yield* Effect.never.pipe(
                Effect.ensuring(Deferred.succeed(interrupted, undefined)),
              );
            }
            return "owner/repo";
          }),
      });
      yield* Deferred.await(resolving);
      yield* Deferred.succeed(f.release, undefined);
      yield* f.session.updateRepositories([
        { ...repo, id: RegistrationId("two") },
      ]);
      yield* Deferred.await(interrupted);
      yield* Fiber.join(f.initial);
      expect(f.resolutions()).toBe(2);
      expect(f.scans()).toBe(1);
      yield* f.session.updateRepositories([repo]);
      expect(f.resolutions()).toBe(3);
    }),
);

it.effect.each(["action", "manual"] as const)(
  "failed base resolution is not cached for %s retries",
  (kind) =>
    Effect.gen(function* () {
      let failing = true;
      const f = yield* fixture(false, {
        waitForStart: false,
        resolveBaseRepo: () =>
          failing
            ? commandError("pr_error", "resolution failed")
            : Effect.succeed("owner/repo"),
      });
      yield* Fiber.join(f.initial);
      expect(f.resolutions()).toBe(1);
      expect(f.errors.get(repo.repoPath)).toContain("resolution failed");
      yield* f.session.refresh("poll");
      expect(f.resolutions()).toBe(1);
      yield* f.session.refresh(kind);
      expect(f.resolutions()).toBe(2);
      failing = false;
      yield* Deferred.succeed(f.release, undefined);
      yield* f.session.refresh(kind);
      expect(f.resolutions()).toBe(3);
      expect(f.scans()).toBe(1);
      expect(f.errors.size).toBe(0);
    }),
);

it.effect("automatic resolution retries when discovery backoff expires", () =>
  Effect.gen(function* () {
    const f = yield* fixture(false, {
      waitForStart: false,
      resolveBaseRepo: () => commandError("pr_error", "resolution failed"),
    });
    yield* Fiber.join(f.initial);
    yield* TestClock.adjust(599_999);
    yield* f.session.refresh("poll");
    expect(f.resolutions()).toBe(1);
    yield* TestClock.adjust(1);
    yield* f.session.refresh("poll");
    expect(f.resolutions()).toBe(2);
  }),
);

it.effect(
  "registration replacement and removal invalidate base resolution",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture();
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      yield* f.session.updateRepositories([
        { ...repo, id: RegistrationId("two") },
      ]);
      expect(f.resolutions()).toBe(2);
      yield* f.session.updateRepositories([repo]);
      expect(f.resolutions()).toBe(3);
      yield* f.session.updateRepositories([]);
      yield* f.session.updateRepositories([repo]);
      expect(f.resolutions()).toBe(4);
    }),
);

it.effect(
  "discovery uses the new base repository after the cached resolution expires",
  () =>
    Effect.gen(function* () {
      let base = "owner/repo";
      const f = yield* fixture(false, {
        resolveBaseRepo: () => Effect.sync(() => base),
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      yield* f.session.refresh("action");
      base = "owner/replacement";
      yield* TestClock.adjust("10 minutes");
      yield* f.session.refresh("action");
      expect(f.scanModes).toEqual([
        "owner/repo",
        "owner/repo",
        "owner/replacement",
      ]);
    }),
);

it.effect(
  "hung Git lookups release their permits so another repository can refresh",
  () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      let started = 0;
      let cleaned = 0;
      let healthyFinished = false;
      const git = vi.spyOn(processService, "execProcess");
      yield* Effect.addFinalizer(() => Effect.sync(() => git.mockRestore()));
      git.mockImplementation((_command, _args, options) =>
        Effect.gen(function* () {
          if (options?.cwd === "/worktrees/healthy") {
            yield* Effect.sleep("2 seconds");
            healthyFinished = true;
            return { stdout: "", stderr: "", exitCode: 0 };
          }
          if (++started === 4) yield* Deferred.succeed(full, undefined);
          return yield* Effect.never.pipe(
            Effect.ensuring(
              Effect.sync(() => {
                cleaned++;
              }),
            ),
          );
        }),
      );
      const worktree = (branch: string) => ({
        branch,
        path: `/worktrees/${branch}`,
        isMainWorktree: false,
      });
      const f = yield* fixture(false, {
        waitForStart: false,
        repository: { ...repo, worktrees: ["a", "b", "c", "d"].map(worktree) },
        prCache: { setWorkspace: () => Effect.void },
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* Deferred.await(full);
      const other = yield* f.openSession();
      const queued = yield* Effect.forkChild(
        other.session.updateRepositories([
          { ...repo, repoPath: "/other", worktrees: [worktree("healthy")] },
        ]),
      );
      yield* TestClock.adjust("9 seconds");
      expect(git).toHaveBeenCalledTimes(4);
      for (const [, , options] of git.mock.calls)
        expect(options?.forceKillAfter).toBe("1 second");
      expect(cleaned).toBe(0);
      expect(healthyFinished).toBe(false);
      yield* TestClock.adjust("1 second");
      expect(cleaned).toBe(4);
      // The queued lookup still has its full deadline after waiting for a permit.
      yield* TestClock.adjust("2 seconds");
      yield* Fiber.join(f.initial);
      yield* Fiber.join(queued);
      expect(healthyFinished).toBe(true);
      expect(f.workspacePublications()).toBe(2);
      expect(f.errors.get(repo.repoPath)).toContain(
        "Push destination lookup timed out",
      );
      expect(f.errors.has("/other")).toBe(false);
      expect(f.association("a")).toMatchObject({
        pr: null,
        lastError: "Push destination lookup timed out",
      });
    }),
  { concurrent: false },
);

it.effect(
  "a timed-out former-default lookup retries on the next scan before selecting the cached match",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const git = vi
        .spyOn(processService, "execProcess")
        .mockReturnValue(
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => git.mockRestore()));
      const project = {
        ...repo,
        worktrees: [
          {
            branch: "feature",
            path: "/worktrees/feature",
            isMainWorktree: false,
          },
        ],
      };
      const f = yield* fixture(false, {
        repository: { ...project, defaultBranch: "feature" },
        waitForStart: false,
        resolveBaseRepo: () => commandError("pr_error", "offline"),
        prCache: { setWorkspaceError: () => Effect.void },
      });
      yield* Fiber.join(f.initial);
      const key = workspaceIdentityKey(repo.repoPath, "feature");
      const saved = {
        pr: prFacts(),
        candidates: [],
        newerOpenPr: null,
        fetchedAt: 1,
        lastError: "offline",
      };
      const update = yield* Effect.forkChild(
        f.session.updateRepositories(
          [project],
          Effect.succeed(() => new Map([[key, saved]])),
        ),
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(update);
      expect(f.association("feature")).toBeUndefined();
      expect(git).toHaveBeenCalledTimes(1);
      for (const stdout of [
        "origin\trefs/heads/feature",
        "push.default\ncurrent\0",
        "git@github.com:owner/repo.git",
      ])
        git.mockReturnValueOnce(
          Effect.succeed({ stdout, stderr: "", exitCode: 0 }),
        );
      yield* f.session.updateRepositories([project]);
      expect(f.association("feature")).toEqual(saved);
      yield* f.session.updateRepositories([project]);
      expect(git).toHaveBeenCalledTimes(4);
    }),
  { concurrent: false },
);

it.effect(
  "a Git timeout keeps only valid automatic associations stale until the next completed lookup",
  () =>
    Effect.gen(function* () {
      const { db, prCache } = yield* workspaceCache;
      const git = vi
        .spyOn(processService, "execProcess")
        .mockReturnValue(Effect.never);
      yield* Effect.addFinalizer(() => Effect.sync(() => git.mockRestore()));
      const branches = ["feature", "cleared", "changed-base", "pinned"];
      const pinned = prFacts({
        number: 8,
        state: "MERGED",
        headRefName: "pinned",
      });
      sqlSetExplicit(db, repo.repoPath, "pinned", pinned);
      for (const branch of branches) {
        const pr =
          branch === "pinned"
            ? pinned
            : prFacts({
                baseRepository:
                  branch === "changed-base" ? "old/repo" : "owner/repo",
                headRefName: branch,
              });
        sqlSetWorkspace(db, repo.repoPath, branch, {
          pr,
          candidates: [pr],
          newerOpenPr: null,
          explicit: branch === "cleared" || branch === "pinned",
          fetchedAt: 123,
          lastError: null,
        });
      }
      const saved = (branch: string) =>
        sqlGetWorkspace(db, repo.repoPath, branch);
      const previous = saved("feature");
      const f = yield* fixture(false, {
        waitForStart: false,
        repository: {
          ...repo,
          worktrees: branches.map((branch) => ({
            branch,
            path: `/worktrees/${branch}`,
            isMainWorktree: false,
          })),
        },
        discoveryPrs: [
          {
            ...pinned,
            headRefOid: pinned.headOid,
            updatedAt: "2026-10-15T00:00:00Z",
          },
        ],
        prCache,
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(f.initial);
      const lastError = "Push destination lookup timed out";
      expect(saved("feature")).toEqual({ ...previous, lastError });
      expect(f.association("feature")).toEqual(saved("feature"));
      for (const branch of ["cleared", "changed-base"]) {
        expect(saved(branch)).toMatchObject({
          pr: null,
          explicit: false,
          lastError,
        });
        expect(f.association(branch)).toEqual(saved(branch));
      }
      expect(f.association("pinned")).toMatchObject({
        explicit: true,
        pr: { number: 8 },
        lastError: null,
      });
      git.mockReturnValue(
        Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
      );
      yield* f.session.refresh("poll");
      expect(f.errors.size).toBe(0);
      expect(saved("feature")).toMatchObject({ pr: null, lastError: null });
      expect(f.association("feature")).toEqual(saved("feature"));
    }),
  { concurrent: false },
);

it.effect(
  "repeated Git timeouts refresh checks and lifecycle by saved PR identity without reassigning the branch",
  () =>
    Effect.gen(function* () {
      const { db, prCache } = yield* workspaceCache;
      const pr = prFacts({ number: 42, headRefName: "feature" });
      sqlSetWorkspace(db, repo.repoPath, "feature", {
        pr,
        candidates: [pr],
        newerOpenPr: null,
        explicit: false,
        fetchedAt: 123,
        lastError: null,
      });
      const raw = {
        ...pr,
        headRefOid: "new-head",
        updatedAt: "2026-10-15T00:00:00Z",
      };
      const discoveryPrs = [{ ...raw, number: 43, id: "PR_43" }];
      const getRawPrs = vi.fn<GitHubService["getRawPrs"]>(() =>
        Effect.succeed([{ number: pr.number, raw, error: null }]),
      );
      const detail = {
        id: pr.id,
        number: pr.number,
        baseRepository: { nameWithOwner: pr.baseRepository },
        headRefOid: raw.headRefOid,
        isMergeQueueEnabled: false,
        commits: {
          nodes: [{ commit: { oid: raw.headRefOid, statusCheckRollup: null } }],
        },
      };
      const exec = vi
        .spyOn(processService, "execProcess")
        .mockImplementation((command) =>
          command === "git"
            ? Effect.never
            : Effect.succeed({
                stdout: JSON.stringify({
                  data: { repository: { p0: detail } },
                }),
                stderr: "",
                exitCode: 0,
              }),
        );
      yield* Effect.addFinalizer(() => Effect.sync(() => exec.mockRestore()));
      const f = yield* fixture(false, {
        waitForStart: false,
        repository: {
          ...repo,
          worktrees: [
            {
              branch: "feature",
              path: "/worktrees/feature",
              isMainWorktree: false,
            },
          ],
        },
        discoveryPrs,
        getRawPrs,
        prCache,
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(f.initial);
      expect(getRawPrs).toHaveBeenCalledExactlyOnceWith(
        repo.repoPath,
        "owner/repo",
        [42],
      );
      const expected = {
        explicit: false,
        fetchedAt: 123,
        lastError: "Push destination lookup timed out",
        pr: {
          number: 42,
          headOid: "new-head",
          checksComplete: true,
          checks: [],
        },
      };
      expect(f.association("feature")).toMatchObject(expected);
      expect(sqlGetWorkspace(db, repo.repoPath, "feature")).toEqual(
        f.association("feature"),
      );

      getRawPrs.mockReturnValueOnce(
        Effect.succeed([
          { number: pr.number, raw: { ...raw, state: "MERGED" }, error: null },
        ]),
      );
      yield* TestClock.adjust("2 minutes");
      const poll = yield* Effect.forkChild(f.session.refresh("poll"));
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(poll);
      expect(getRawPrs).toHaveBeenCalledTimes(2);
      expect(f.association("feature")).toMatchObject({
        ...expected,
        pr: { ...expected.pr, state: "MERGED" },
        candidates: [{ number: 42, state: "MERGED" }],
      });
      expect(sqlGetWorkspace(db, repo.repoPath, "feature")).toEqual(
        f.association("feature"),
      );
    }),
  { concurrent: false },
);

it.effect(
  "sessions share GitHub permits and closing one releases its reads",
  () =>
    Effect.gen(function* () {
      const full = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const resumed = yield* Deferred.make<void>();
      let active = 0;
      let peak = 0;
      let starts = 0;
      const f = yield* fixture(false, {
        waitForStart: false,
        resolveBaseRepo: () =>
          Effect.acquireUseRelease(
            Effect.sync(() => {
              peak = Math.max(peak, ++active);
              return ++starts;
            }),
            (n) =>
              Effect.gen(function* () {
                if (n === 4) yield* Deferred.succeed(full, undefined);
                if (n === 5) yield* Deferred.succeed(resumed, undefined);
                yield* Deferred.await(release);
                return "owner/repo";
              }),
            () =>
              Effect.sync(() => {
                active--;
              }),
          ).pipe(
            Effect.timeout("2 minutes"),
            Effect.mapError((error) =>
              commandError("pr_error", error.message, error),
            ),
          ),
      });
      const others = [1, 2, 3].map((i) => ({
        ...repo,
        repoPath: `/repo-${i}`,
      }));
      const filling = yield* Effect.forkChild(
        f.session.updateRepositories([repo, ...others]),
      );
      yield* Deferred.await(full);
      const second = yield* f.openSession();
      const queued = yield* Effect.forkChild(
        second.session.updateRepositories([{ ...repo, repoPath: "/queued" }]),
      );
      yield* TestClock.adjust("90 seconds");
      expect(starts).toBe(4);
      yield* f.close;
      yield* Deferred.await(resumed);
      // Time spent waiting for a permit does not consume the request deadline.
      yield* TestClock.adjust("90 seconds");
      expect(active).toBe(1);
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      yield* Fiber.join(filling);
      yield* Fiber.join(queued);
      expect(peak).toBe(4);
      expect(active).toBe(0);
      expect(f.scans()).toBe(1);
    }),
);

it.effect("sessions share compatible in-progress base resolutions", () =>
  Effect.gen(function* () {
    const resolving = yield* Deferred.make<void>();
    const releaseBase = yield* Deferred.make<void>();
    const f = yield* fixture(false, {
      waitForStart: false,
      resolveBaseRepo: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(resolving, undefined);
          yield* Deferred.await(releaseBase);
          return "owner/repo";
        }),
    });
    yield* Deferred.await(resolving);
    const second = yield* f.openSession();
    const updating = yield* Effect.forkChild(
      second.session.updateRepositories([repo]),
      {
        startImmediately: true,
      },
    );
    yield* Effect.yieldNow;
    yield* Deferred.succeed(f.release, undefined);
    yield* Deferred.succeed(releaseBase, undefined);
    yield* Fiber.join(f.initial);
    yield* Fiber.join(updating);
    expect(f.resolutions()).toBe(1);
    yield* second.session.refresh("action");
    expect(f.resolutions()).toBe(1);
  }),
);

it.effect("base resolution freshness starts when the lookup completes", () =>
  Effect.gen(function* () {
    const resolving = yield* Deferred.make<void>();
    const releaseBase = yield* Deferred.make<void>();
    const f = yield* fixture(false, {
      waitForStart: false,
      resolveBaseRepo: () =>
        Effect.gen(function* () {
          yield* Deferred.succeed(resolving, undefined);
          yield* Deferred.await(releaseBase);
          return "owner/repo";
        }),
    });
    yield* Deferred.await(resolving);
    yield* TestClock.adjust("5 minutes");
    yield* Deferred.succeed(f.release, undefined);
    yield* Deferred.succeed(releaseBase, undefined);
    yield* Fiber.join(f.initial);
    yield* TestClock.adjust("9 minutes");
    yield* f.session.refresh("action");
    expect(f.resolutions()).toBe(1);
    yield* TestClock.adjust("1 minute");
    yield* f.session.refresh("action");
    expect(f.resolutions()).toBe(2);
  }),
);

it.effect("independent services own independent base resolution caches", () =>
  Effect.gen(function* () {
    const first = yield* fixture();
    const second = yield* fixture();
    yield* Deferred.succeed(first.release, undefined);
    yield* Deferred.succeed(second.release, undefined);
    yield* Fiber.join(first.initial);
    yield* Fiber.join(second.initial);
    expect(first.resolutions()).toBe(1);
    expect(second.resolutions()).toBe(1);
  }),
);

it.effect(
  "a timed-out base lookup settles the owned flight and permits a queued manual retry",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const stopped = yield* Deferred.make<void>();
      let attempts = 0;
      const f = yield* fixture(false, {
        waitForStart: false,
        resolveBaseRepo: () =>
          Effect.suspend(() =>
            ++attempts === 1
              ? Deferred.succeed(started, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.ensuring(Deferred.succeed(stopped, undefined)),
                  Effect.timeout("2 minutes"),
                  Effect.mapError((error) =>
                    commandError("pr_error", error.message, error),
                  ),
                )
              : Effect.succeed("owner/repo"),
          ),
      });
      yield* Deferred.await(started);
      const cancelled = yield* Effect.forkChild(f.session.refresh("manual"), {
        startImmediately: true,
      });
      yield* Fiber.interrupt(cancelled);
      expect(yield* Deferred.isDone(stopped)).toBe(false);
      const manual = yield* Effect.forkChild(f.session.refresh("manual"), {
        startImmediately: true,
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* TestClock.adjust("2 minutes");
      yield* Fiber.join(f.initial);
      yield* Fiber.join(manual);
      expect(yield* Deferred.isDone(stopped)).toBe(true);
      expect(f.resolutions()).toBe(2);
      expect(f.scans()).toBe(1);
      expect(f.errors.size).toBe(0);
    }),
);

it.effect(
  "one failed Workspace cache write does not discard healthy siblings or publication",
  () =>
    Effect.gen(function* () {
      const writes: string[] = [];
      const f = yield* fixture(false, {
        repository: {
          ...repo,
          worktrees: ["before", "broken", "after"].map((branch) => ({
            branch,
            path: "/missing-cache-batch-fixture/" + branch,
            isMainWorktree: false,
          })),
        },
        prCache: {
          setWorkspace: (_path, branch) =>
            Effect.suspend(() => {
              writes.push(branch);
              return branch === "broken"
                ? commandError("pr_cache_error", "broken Workspace write")
                : Effect.void;
            }),
        },
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      expect(writes).toEqual(["before", "broken", "after"]);
      expect(f.workspacePublications()).toBe(1);
      expect(f.errors.get(repo.repoPath)).toContain("broken Workspace write");
      expect(f.scans()).toBe(1);
    }),
);

it.effect(
  "batch acquisition failure still publishes fetched PRs and retries without discovery backoff",
  () =>
    Effect.gen(function* () {
      let failing = true;
      const f = yield* fixture(false, {
        discoveryPrs: [
          {
            number: 1,
            title: "Open PR",
            state: "OPEN",
            headRefName: "feature",
            updatedAt: "2026-10-15T00:00:00Z",
          },
        ],
        prCache: {
          withWriteBatch: (writes) =>
            failing
              ? commandError("pr_cache_error", "batch acquisition failed")
              : writes,
        },
      });
      yield* Deferred.succeed(f.release, undefined);
      yield* Fiber.join(f.initial);
      expect(f.openPublications).toEqual([]);
      expect(f.workspacePublications()).toBe(1);
      expect(f.errors.get(repo.repoPath)).toContain("batch acquisition failed");
      failing = false;
      yield* f.session.refresh("poll");
      expect(f.errors.size).toBe(0);
      expect(f.scans()).toBe(1);
    }),
);
