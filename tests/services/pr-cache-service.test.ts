import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Fiber } from "effect";
import { describe, expect, it, vi } from "vitest";
import { runMigrations } from "../../src/services/db";
import { RegistrationId } from "../../src/services/identities";
import {
  livePrCacheService,
  sqlClearExplicit,
  sqlGetDiscovery,
  sqlGetDiscoveryEffect,
  sqlGetExplicit,
  sqlGetOpenPrs,
  sqlGetWorkspace,
  sqlInvalidate,
  sqlOwnedWrite,
  sqlSetDiscovery,
  sqlSetExplicit,
  sqlSetOpenPrs,
  sqlSetWorkspace,
  sqlSetWorkspaceError,
} from "../../src/services/pr-cache-service";
import { normalizeGhPr } from "../../src/services/pr-discovery";
import type { OpenPrChoice } from "../../src/services/pr-model";
import { prFacts } from "../helpers/pr";

function makeDb(): Database {
  const db = new Database(":memory:");
  db.run("PRAGMA journal_mode=WAL");
  runMigrations(db);
  return db;
}

const PR_A: OpenPrChoice = {
  number: 1,
  title: "feat: add thing",
  state: "OPEN",
  headRefName: "feat/thing",
};

const PR_B: OpenPrChoice = {
  number: 2,
  title: "fix: broken thing",
  state: "OPEN",
  headRefName: "fix/broken",
};

describe("PrCacheService SQL helpers", { concurrent: false }, () => {
  it("rejects a stale clear after relinking or replacing a registration", () => {
    const db = makeDb();
    try {
      db.run("INSERT INTO registry VALUES ('current', '/a', 'repo', 0)");
      const pr = prFacts();
      const target = { registrationId: RegistrationId("current"), link: pr };
      sqlSetExplicit(db, "/a", "master", pr);
      sqlSetWorkspace(db, "/a", "master", {
        pr,
        explicit: true,
        candidates: [pr],
        newerOpenPr: null,
        fetchedAt: 123,
        lastError: null,
      });
      for (const stale of [
        { ...target, registrationId: RegistrationId("old") },
        { ...target, link: prFacts({ number: 99 }) },
        { ...target, link: prFacts({ baseRepository: "other/repo" }) },
      ]) {
        expect(sqlClearExplicit(db, "/a", "master", stale)).toBe(false);
        expect(sqlGetExplicit(db, "/a", "master")?.number).toBe(pr.number);
        expect(sqlGetWorkspace(db, "/a", "master")?.pr?.number).toBe(pr.number);
      }
      expect(sqlClearExplicit(db, "/a", "master", target)).toBe(true);
      expect(sqlGetExplicit(db, "/a", "master")).toBeNull();
      expect(sqlGetWorkspace(db, "/a", "master")?.candidates).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it.each(["null", "42", '"cached"', "true", "[]", "{invalid"])(
    "treats an invalid Workspace envelope as a miss: %s",
    (payload) => {
      const db = makeDb();
      try {
        sqlSetExplicit(db, "/a", "feature", {
          baseRepository: "base/repo",
          number: 42,
        });
        db.run("INSERT INTO workspace_pr_cache VALUES (?, ?, ?, ?, ?)", [
          "/a",
          "feature",
          payload,
          123,
          "offline",
        ]);
        expect(sqlGetWorkspace(db, "/a", "feature")).toBeNull();
        sqlSetWorkspaceError(db, "/a", "feature", "retry failed");
        expect(sqlGetWorkspace(db, "/a", "feature")).toBeNull();
        expect(sqlGetExplicit(db, "/a", "feature")).toEqual({
          baseRepository: "base/repo",
          number: 42,
        });
        const entry = {
          pr: prFacts(),
          candidates: [],
          newerOpenPr: null,
          explicit: true,
          fetchedAt: 456,
          lastError: null,
        };
        sqlSetWorkspace(db, "/a", "feature", entry);
        expect(sqlGetWorkspace(db, "/a", "feature")).toEqual(entry);
      } finally {
        db.close();
      }
    },
  );

  it("hydrates malformed candidates conservatively without losing valid facts or metadata", () => {
    const db = makeDb();
    try {
      const pr = prFacts();
      db.run("INSERT INTO workspace_pr_cache VALUES (?, ?, ?, ?, ?)", [
        "/a",
        "feature",
        JSON.stringify({
          pr: { ...pr, checks: [null] },
          candidates: [null, [], 42, "candidate", {}, pr],
          explicit: true,
          newerOpenPr: 43,
        }),
        123,
        "offline",
      ]);
      expect(sqlGetWorkspace(db, "/a", "feature")).toMatchObject({
        pr: {
          number: pr.number,
          checks: [{ name: "unknown", outcome: "unknown", required: null }],
          checksComplete: false,
        },
        candidates: [pr],
        explicit: true,
        newerOpenPr: 43,
        fetchedAt: 123,
        lastError: "offline",
      });
    } finally {
      db.close();
    }
  });

  it("keeps only well-formed open choices from a mixed modal cache", () => {
    const db = makeDb();
    try {
      db.run("INSERT INTO open_pr_cache VALUES (?, ?, ?, NULL)", [
        "/a",
        JSON.stringify({
          baseRepository: "base/repo",
          choices: [
            null,
            { state: "OPEN" },
            { ...PR_A, number: "1" },
            PR_A,
            { ...PR_B, state: "CLOSED" },
            { ...PR_B, headRefName: null },
            PR_B,
          ],
        }),
        123,
      ]);
      expect(sqlGetOpenPrs(db, "/a")?.payload).toEqual([PR_A, PR_B]);
    } finally {
      db.close();
    }
  });

  it("honors the saved link when restoring PR facts after an offline restart", () => {
    const home = mkdtempSync(join(tmpdir(), "wct-relink-"));
    const originalHome = process.env.HOME;
    try {
      process.env.HOME = home;
      mkdirSync(join(home, ".wct"));
      const db = new Database(join(home, ".wct", "wct.db"));
      const pr = prFacts({ baseRepository: "owner/repo", number: 42 });
      try {
        runMigrations(db);
        sqlSetExplicit(db, "/a", "master", pr);
        const entry = {
          pr,
          explicit: true,
          candidates: [],
          newerOpenPr: null,
          fetchedAt: 123,
          lastError: null,
        };
        sqlSetWorkspace(db, "/a", "master", entry);
        sqlSetWorkspace(db, "/a", "feature", { ...entry, explicit: false });
        db.run("INSERT INTO registry VALUES ('current', '/a', 'repo', 0)");
        sqlSetExplicit(db, "/a", "choices", pr);
        sqlSetWorkspace(db, "/a", "choices", {
          ...entry,
          candidates: [prFacts({ number: 43 })],
          newerOpenPr: 43,
        });
        sqlSetExplicit(db, "/a", "unresolved", pr);
        sqlSetWorkspace(db, "/a", "unresolved", {
          ...entry,
          pr: null,
          candidates: [prFacts({ number: 43 })],
          lastError: "offline",
        });
      } finally {
        db.close();
      }
      const relink = (
        branch: string,
        baseRepository: string,
        number: number,
      ) => {
        Effect.runSync(
          livePrCacheService.setExplicit("/a", branch, {
            baseRepository,
            number,
          }),
        );
        return Effect.runSync(
          livePrCacheService.getHydration("/a", [branch], false),
        ).workspaces[0]?.cached;
      };
      const link = (registrationId: string) =>
        Effect.runSyncExit(
          livePrCacheService.setExplicit(
            "/a",
            "fenced",
            { baseRepository: "owner/repo", number: 5 },
            RegistrationId(registrationId),
          ),
        );
      const fenced = () =>
        Effect.runSync(livePrCacheService.getHydration("/a", ["fenced"], false))
          .workspaces[0]?.cached;
      expect(link("replaced")._tag).toBe("Failure");
      expect(fenced()).toBeNull();
      expect(link("current")._tag).toBe("Success");
      expect(fenced()).toMatchObject({ link: { number: 5 } });
      expect(relink("choices", "other/repo", 7)).toMatchObject({
        explicit: true,
        link: { baseRepository: "other/repo", number: 7 },
        pr: null,
        newerOpenPr: null,
        candidates: [{ number: 43 }],
      });
      Effect.runSync(
        livePrCacheService.clearExplicit("/a", "choices", {
          registrationId: RegistrationId("current"),
          link: { baseRepository: "other/repo", number: 7 },
        }),
      );
      expect(
        Effect.runSync(
          livePrCacheService.getHydration("/a", ["choices"], false),
        ).workspaces[0]?.cached,
      ).toMatchObject({
        explicit: false,
        pr: null,
        newerOpenPr: null,
        candidates: [{ number: 43 }],
      });
      expect(relink("uncached", "owner/repo", 99)).toMatchObject({
        pr: null,
        candidates: [],
        explicit: true,
        link: { baseRepository: "owner/repo", number: 99 },
      });
      for (const branch of ["master", "feature"]) {
        expect(relink(branch, "owner/repo", 43)).toMatchObject({
          pr: null,
          explicit: true,
          link: { baseRepository: "owner/repo", number: 43 },
        });
        expect(relink(branch, "other/repo", 42)).toMatchObject({
          pr: null,
          explicit: true,
          link: { baseRepository: "other/repo", number: 42 },
        });
        expect(relink(branch, "Owner/Repo", 42)).toMatchObject({
          explicit: true,
          pr: { number: 42 },
        });
      }
      expect(
        Effect.runSync(
          livePrCacheService.getHydration("/a", ["unresolved"], false),
        ).workspaces[0]?.cached,
      ).toMatchObject({
        explicit: true,
        pr: null,
        candidates: [{ number: 43 }],
        lastError: "offline",
      });
    } finally {
      process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("hydrates requested Workspaces and modal choices through one connection per batch", () => {
    const home = mkdtempSync(join(tmpdir(), "wct-hydration-"));
    const originalHome = process.env.HOME;
    const branches = Array.from(
      { length: 20 },
      (_, index) => `branch-${index}`,
    );
    const entry = {
      pr: null,
      candidates: [],
      newerOpenPr: null,
      fetchedAt: 123,
      lastError: null,
    };
    try {
      process.env.HOME = home;
      mkdirSync(join(home, ".wct"));
      const db = new Database(join(home, ".wct", "wct.db"));
      try {
        runMigrations(db);
        for (const branch of branches) sqlSetWorkspace(db, "/a", branch, entry);
        sqlSetWorkspace(db, "/a", "unlinked", {
          ...entry,
          explicit: true,
          pr: prFacts(),
        });
        sqlSetWorkspace(db, "/b", branches[0] ?? "", {
          ...entry,
          fetchedAt: 456,
        });
        sqlSetOpenPrs(db, "/a", "base/repo", [PR_A, PR_B]);
        db.run("INSERT INTO workspace_pr_cache VALUES (?, ?, ?, ?, ?)", [
          "/a",
          "broken",
          "null",
          123,
          "offline",
        ]);
        sqlSetExplicit(db, "/a", "broken", {
          baseRepository: "base/repo",
          number: 42,
        });
      } finally {
        db.close();
      }
      const close = vi.spyOn(Database.prototype, "close");
      const query = vi.spyOn(Database.prototype, "query");
      try {
        const loaded = Effect.runSync(
          livePrCacheService.getHydration("/a", [...branches, "missing"], true),
        );
        expect(close).toHaveBeenCalledTimes(1);
        expect(loaded.workspaces).toEqual([
          ...branches.map((branch) => ({
            branch,
            cached: { ...entry, explicit: false },
          })),
          { branch: "missing", cached: null },
        ]);
        expect(loaded.openPrs?.baseRepository).toBe("base/repo");
        expect(loaded.openPrs?.payload).toEqual([PR_A, PR_B]);
        expect(
          query.mock.calls.filter(([sql]) =>
            sql.includes("FROM open_pr_cache"),
          ),
        ).toHaveLength(1);

        query.mockClear();
        expect(
          Effect.runSync(
            livePrCacheService.getHydration("/a", ["unlinked"], false),
          ),
        ).toEqual({
          workspaces: [{ branch: "unlinked", cached: null }],
          openPrs: null,
        });
        expect(close).toHaveBeenCalledTimes(2);
        expect(
          query.mock.calls.some(([sql]) => sql.includes("FROM open_pr_cache")),
        ).toBe(false);
        expect(
          query.mock.calls.filter(([sql]) =>
            sql.includes("FROM workspace_pr_cache"),
          ),
        ).toHaveLength(1);
        expect(
          Effect.runSync(
            livePrCacheService.getWorkspaceInputs("/a", [
              "broken",
              branches[0] ?? "",
            ]),
          ),
        ).toEqual([
          {
            branch: "broken",
            cached: null,
            explicit: { baseRepository: "base/repo", number: 42 },
          },
          {
            branch: branches[0],
            cached: { ...entry, explicit: false },
            explicit: null,
          },
        ]);
      } finally {
        query.mockRestore();
        close.mockRestore();
      }
    } finally {
      process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("yields while hydrating history without mixing concurrent cache revisions", async () => {
    const path = join(tmpdir(), `wct-discovery-yield-${Date.now()}.db`);
    const first = new Database(path);
    const second = new Database(path);
    try {
      first.run("PRAGMA journal_mode=WAL");
      runMigrations(first);
      const prs = Array.from({ length: 300 }, (_, index) =>
        normalizeGhPr(
          {
            number: index + 1,
            title: "original",
            headRefName: "feature",
            state: "MERGED",
          },
          "base/repo",
          1,
        ),
      ).filter((pr) => pr !== null);
      const snapshot = {
        baseRepository: "base/repo",
        prs,
        explicitPrs: [],
        queriedBranches: [],
        openOnlyBranches: [],
        fetchedAt: 1,
      };
      sqlSetDiscovery(first, "/a", snapshot);
      let yielded = false;
      const pending = Effect.runPromise(sqlGetDiscoveryEffect(first, "/a"));
      const otherWrite = new Promise<void>((resolve) =>
        setTimeout(() => {
          yielded = true;
          sqlSetDiscovery(second, "/a", {
            ...snapshot,
            prs: prs.map((pr) => ({ ...pr, title: "new revision" })),
          });
          resolve();
        }, 0),
      );
      const loaded = await pending;
      const yieldedWhileLoading = yielded;
      await otherWrite;
      expect(yieldedWhileLoading).toBe(true);
      expect(loaded?.prs).toHaveLength(300);
      expect(loaded?.prs.every((pr) => pr.title === "original")).toBe(true);
      expect(
        sqlGetDiscovery(first, "/a")?.prs.every(
          (pr) => pr.title === "new revision",
        ),
      ).toBe(true);
    } finally {
      first.close();
      second.close();
      rmSync(path, { force: true });
    }
  });

  it("persists branch coverage and external PRs across connections and invalidates them by repository", () => {
    const path = join(tmpdir(), `wct-discovery-${Date.now()}.db`);
    let first: Database | null = null;
    let second: Database | null = null;
    try {
      first = new Database(path);
      runMigrations(first);
      const pr = normalizeGhPr(
        { number: 1, title: "old", state: "MERGED", headRefName: "feature" },
        "base/repo",
        1,
      );
      if (!pr) throw new Error("Invalid fixture");
      const snapshot = {
        baseRepository: "base/repo",
        prs: [pr],
        explicitPrs: [{ ...pr, baseRepository: "external/repo" }],
        queriedBranches: ["feature"],
        openOnlyBranches: ["main"],
        fetchedAt: 1,
      };
      sqlSetDiscovery(first, "/a", snapshot);
      sqlSetDiscovery(first, "/b", snapshot);
      first.close();
      first = null;
      second = new Database(path);
      expect(sqlGetDiscovery(second, "/a")).toEqual(snapshot);
      sqlInvalidate(second, "/a");
      expect(sqlGetDiscovery(second, "/a")).toBeNull();
      expect(sqlGetDiscovery(second, "/b")).toEqual(snapshot);
    } finally {
      first?.close();
      second?.close();
      rmSync(path, { force: true });
    }
  });

  it("writes only changed PR facts and skips unchanged snapshots", () => {
    const db = makeDb();
    try {
      const pr = normalizeGhPr(
        { number: 1, title: "old", state: "MERGED", headRefName: "feature" },
        "base/repo",
        1,
      );
      if (!pr) throw new Error("Invalid fixture");
      const first = {
        baseRepository: "base/repo",
        prs: [pr],
        explicitPrs: [],
        queriedBranches: [],
        openOnlyBranches: [],
        fetchedAt: 1,
      };
      sqlSetDiscovery(db, "/a", first);
      const changes = () =>
        (db.query("SELECT total_changes() AS count").get() as { count: number })
          .count;
      const before = changes();
      sqlSetDiscovery(db, "/a", first, first);
      expect(changes()).toBe(before);
      const covered = {
        ...first,
        queriedBranches: ["feature", "main"],
        openOnlyBranches: ["review"],
      };
      sqlSetDiscovery(db, "/a", covered, first);
      expect(sqlGetDiscovery(db, "/a")?.openOnlyBranches).toEqual(["review"]);
      expect(changes() - before).toBe(1);
      const reordered = { ...covered, queriedBranches: ["main", "feature"] };
      sqlSetDiscovery(db, "/a", reordered, covered);
      expect(changes() - before).toBe(1);
      const refreshed = { ...reordered, fetchedAt: 2 };
      sqlSetDiscovery(db, "/a", refreshed, reordered);
      expect(changes() - before).toBe(2);
      const next = { ...refreshed, prs: [{ ...pr, title: "changed" }] };
      sqlSetDiscovery(db, "/a", next, refreshed);
      expect(changes() - before).toBe(4);
      expect(sqlGetDiscovery(db, "/a")?.prs[0]?.title).toBe("changed");
    } finally {
      db.close();
    }
  });

  it("rebuilds facts when another connection replaced the previous snapshot", () => {
    const path = join(tmpdir(), `wct-discovery-revision-${Date.now()}.db`);
    const first = new Database(path);
    const second = new Database(path);
    try {
      runMigrations(first);
      const pr = normalizeGhPr(
        { number: 1, title: "old", state: "MERGED", headRefName: "feature" },
        "base/repo",
        1,
      );
      if (!pr) throw new Error("Invalid fixture");
      const original = {
        baseRepository: "base/repo",
        prs: [pr],
        explicitPrs: [],
        queriedBranches: [],
        openOnlyBranches: [],
        fetchedAt: 1,
      };
      sqlSetDiscovery(first, "/a", original);
      const previous = sqlGetDiscovery(first, "/a");
      if (!previous) throw new Error("Missing fixture snapshot");
      sqlSetDiscovery(second, "/a", {
        ...original,
        baseRepository: "new/repo",
        prs: [{ ...pr, baseRepository: "new/repo", number: 2 }],
      });
      const next = { ...previous, fetchedAt: 2 };
      sqlSetDiscovery(first, "/a", next, previous);
      expect(sqlGetDiscovery(second, "/a")).toEqual(next);
      // Equal timestamps still need a new revision when another writer changes facts.
      const loaded = sqlGetDiscovery(first, "/a");
      if (!loaded) throw new Error("Missing fixture snapshot");
      sqlSetDiscovery(second, "/a", {
        ...next,
        prs: [{ ...pr, title: "changed" }],
      });
      sqlSetDiscovery(first, "/a", loaded, loaded);
      expect(sqlGetDiscovery(second, "/a")).toEqual(loaded);
    } finally {
      first.close();
      second.close();
      rmSync(path, { force: true });
    }
  });

  it("fences stale refresh writes after project removal and re-registration", () => {
    const db = makeDb();
    try {
      const snapshot = {
        baseRepository: "base/repo",
        prs: [],
        explicitPrs: [],
        queriedBranches: [],
        openOnlyBranches: [],
        fetchedAt: 1,
      };
      db.run("INSERT INTO registry VALUES (?, ?, ?, ?)", [
        "original",
        "/a",
        "repo",
        1,
      ]);
      expect(
        sqlSetDiscovery(db, "/a", snapshot, null, RegistrationId("original")),
      ).toBe(true);
      db.run("DELETE FROM registry WHERE repo_path = ?", ["/a"]);
      sqlInvalidate(db, "/a");
      expect(
        sqlSetDiscovery(db, "/a", snapshot, null, RegistrationId("original")),
      ).toBe(false);
      expect(
        sqlOwnedWrite(db, "/a", RegistrationId("original"), () =>
          sqlSetOpenPrs(db, "/a", "base/repo", [PR_A]),
        ),
      ).toBe(false);
      expect(sqlGetOpenPrs(db, "/a")).toBeNull();
      db.run("INSERT INTO registry VALUES (?, ?, ?, ?)", [
        "new",
        "/a",
        "repo",
        2,
      ]);
      expect(
        sqlSetDiscovery(db, "/a", snapshot, null, RegistrationId("original")),
      ).toBe(false);
      expect(
        sqlSetDiscovery(db, "/a", snapshot, null, RegistrationId("new")),
      ).toBe(true);
    } finally {
      db.close();
    }
  });

  it("rejects corrupt discovery rather than treating partial history as complete", () => {
    const db = makeDb();
    try {
      for (const payload of [
        "null",
        "{}",
        JSON.stringify({
          baseRepository: "base/repo",
          prs: [null],
          explicitPrs: [],
          queriedBranches: [],
          openOnlyBranches: [],
          fetchedAt: 1,
        }),
      ]) {
        db.run("INSERT OR REPLACE INTO pr_discovery_cache VALUES (?, ?)", [
          "/a",
          payload,
        ]);
        expect(sqlGetDiscovery(db, "/a")).toBeNull();
      }
    } finally {
      db.close();
    }
  });

  it("invalidate removes the repository's Open-modal cache", () => {
    const db = makeDb();
    sqlSetOpenPrs(db, "/to-remove", "base/repo", [PR_A]);
    sqlInvalidate(db, "/to-remove");
    expect(sqlGetOpenPrs(db, "/to-remove")).toBeNull();
    db.close();
  });

  it("two service instances writing to the same on-disk file produce well-formed rows", async () => {
    const dir = tmpdir();
    const dbPath = join(dir, `wct-test-concurrent-${Date.now()}.db`);
    let db1: Database | null = null;
    let db2: Database | null = null;

    try {
      db1 = new Database(dbPath, { create: true });
      db1.run("PRAGMA journal_mode=WAL");
      runMigrations(db1);

      db2 = new Database(dbPath, { readwrite: true, create: false });
      db2.run("PRAGMA journal_mode=WAL");
      runMigrations(db2);

      sqlSetOpenPrs(db1, "/repos/alpha", "base/repo", [PR_A]);
      sqlSetOpenPrs(db2, "/repos/beta", "base/repo", [PR_B]);
      sqlSetOpenPrs(db1, "/repos/alpha", "base/repo", [PR_A, PR_B]);

      const alpha = sqlGetOpenPrs(db2, "/repos/alpha");
      expect(alpha).not.toBeNull();
      expect(alpha?.payload).toEqual([PR_A, PR_B]);

      const beta = sqlGetOpenPrs(db1, "/repos/beta");
      expect(beta).not.toBeNull();
      expect(beta?.payload).toEqual([PR_B]);
      expect(beta?.lastError).toBeNull();
    } finally {
      try {
        db1?.close();
      } catch {
        /* ignore */
      }
      try {
        db2?.close();
      } catch {
        /* ignore */
      }
      try {
        rmSync(dbPath);
      } catch {
        /* ignore */
      }
      try {
        rmSync(`${dbPath}-wal`);
      } catch {
        /* ignore */
      }
      try {
        rmSync(`${dbPath}-shm`);
      } catch {
        /* ignore */
      }
    }
  });
});

describe("scoped PR cache write batches", { concurrent: false }, () => {
  it("shares one connection while isolating failed writes and fencing replacement registrations", () => {
    const home = mkdtempSync(join(tmpdir(), "wct-write-batch-"));
    const originalHome = process.env.HOME;
    const entry = {
      pr: null,
      candidates: [],
      newerOpenPr: null,
      fetchedAt: 123,
      lastError: null,
    };
    try {
      process.env.HOME = home;
      mkdirSync(join(home, ".wct"));
      const db = new Database(join(home, ".wct", "wct.db"));
      try {
        runMigrations(db);
        db.run("INSERT INTO registry VALUES ('one', '/repo', 'repo', 0)");
        sqlSetWorkspace(db, "/repo", "survivor", entry);
        sqlSetExplicit(db, "/repo", "survivor", {
          baseRepository: "owner/repo",
          number: 42,
        });
        db.run(
          "CREATE TRIGGER fail_workspace BEFORE INSERT ON workspace_pr_cache WHEN NEW.branch = 'broken' BEGIN SELECT RAISE(FAIL, 'broken Workspace write'); END",
        );
        const close = vi.spyOn(Database.prototype, "close");
        try {
          const errors = Effect.runSync(
            livePrCacheService.withWriteBatch(
              Effect.gen(function* () {
                yield* livePrCacheService.setOpenPrs(
                  "/repo",
                  [PR_A],
                  "base/repo",
                  RegistrationId("one"),
                );
                const failures: string[] = [];
                for (const branch of ["before", "broken", "after"]) {
                  yield* livePrCacheService
                    .setWorkspace("/repo", branch, entry, RegistrationId("one"))
                    .pipe(
                      Effect.catch((error) =>
                        Effect.sync(() => {
                          failures.push(error.message);
                        }),
                      ),
                    );
                }
                yield* Effect.sync(() => {
                  db.run(
                    "UPDATE registry SET id = 'two' WHERE repo_path = '/repo'",
                  );
                });
                yield* livePrCacheService.setWorkspace(
                  "/repo",
                  "obsolete",
                  entry,
                  RegistrationId("one"),
                );
                yield* livePrCacheService.pruneWorkspaces(
                  "/repo",
                  [],
                  RegistrationId("one"),
                );
                return failures;
              }),
            ),
          );
          expect(close).toHaveBeenCalledTimes(1);
          expect(errors).toHaveLength(1);
          expect(errors[0]).toContain("setWorkspace");
          expect(sqlGetOpenPrs(db, "/repo")?.payload).toEqual([PR_A]);
          for (const branch of ["before", "after", "survivor"])
            expect(sqlGetWorkspace(db, "/repo", branch)).not.toBeNull();
          for (const branch of ["broken", "obsolete"])
            expect(sqlGetWorkspace(db, "/repo", branch)).toBeNull();
          expect(sqlGetExplicit(db, "/repo", "survivor")).not.toBeNull();
        } finally {
          close.mockRestore();
        }
      } finally {
        db.close();
      }
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("closes the shared connection when the batch fails", () => {
    const home = mkdtempSync(join(tmpdir(), "wct-write-batch-failure-"));
    const originalHome = process.env.HOME;
    try {
      process.env.HOME = home;
      const close = vi.spyOn(Database.prototype, "close");
      try {
        const failure = Effect.runSync(
          Effect.flip(
            livePrCacheService.withWriteBatch(Effect.fail("batch failed")),
          ),
        );
        expect(failure).toBe("batch failed");
        expect(close).toHaveBeenCalledTimes(1);
      } finally {
        close.mockRestore();
      }
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("PR batch interruption", { concurrent: false }, () => {
  it("closes the shared connection before interruption completes", async () => {
    const home = mkdtempSync(join(tmpdir(), "wct-write-batch-cancel-"));
    const originalHome = process.env.HOME;
    try {
      process.env.HOME = home;
      const close = vi.spyOn(Database.prototype, "close");
      try {
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const started = yield* Deferred.make<void>();
              const fiber = yield* Effect.forkChild(
                livePrCacheService.withWriteBatch(
                  Deferred.succeed(started, undefined).pipe(
                    Effect.andThen(Effect.never),
                  ),
                ),
              );
              yield* Deferred.await(started);
              expect(close).not.toHaveBeenCalled();
              yield* Fiber.interrupt(fiber);
              expect(close).toHaveBeenCalledTimes(1);
            }),
          ),
        );
      } finally {
        close.mockRestore();
      }
    } finally {
      if (originalHome === undefined) delete process.env.HOME;
      else process.env.HOME = originalHome;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
