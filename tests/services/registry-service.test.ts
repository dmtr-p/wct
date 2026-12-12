import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "@effect/vitest";
import { Effect } from "effect";
import { afterEach, beforeEach, expect } from "vitest";
import { TARGET_SCHEMA_VERSION } from "../../src/services/db";
import { RegistryService } from "../../src/services/registry-service";
import { WctTestLayer } from "../helpers/effect-vitest";

describe("registry-service", { concurrent: false }, () => {
  let tempDir: string;
  let originalHome: string | undefined;

  beforeEach(() => {
    tempDir = join(tmpdir(), `wct-test-${Date.now()}`);
    mkdirSync(tempDir, { recursive: true });
    originalHome = process.env.HOME;
    process.env.HOME = tempDir;
  });

  afterEach(() => {
    process.env.HOME = originalHome;
    rmSync(tempDir, { recursive: true, force: true });
  });

  // This is safe because liveRegistryService reads HOME lazily inside each
  // registry operation; if it starts opening the DB during layer construction,
  // this test must build the layer after beforeEach updates process.env.HOME.
  it.layer(WctTestLayer)("operates against $HOME registry", (it) => {
    it.effect("register returns a registered outcome for a new repo", () =>
      Effect.gen(function* () {
        const registry = yield* RegistryService;

        const result = yield* registry.register(
          "/tmp/fake-repo",
          "test-project",
        );
        expect(result.status).toBe("registered");
        expect(result.item.repo_path).toBe("/tmp/fake-repo");
        expect(result.item.project).toBe("test-project");

        const repos = yield* registry.listRepos;
        expect(repos.length).toBeGreaterThanOrEqual(1);
        expect(
          repos.find((r) => r.repo_path === "/tmp/fake-repo"),
        ).toBeDefined();

        const removed = yield* registry.unregister(
          "/tmp/fake-repo",
          result.item.id,
        );
        expect(removed).toBe(true);
        const remainingRepos = yield* registry.listRepos;
        expect(
          remainingRepos.find((repo) => repo.repo_path === "/tmp/fake-repo"),
        ).toBeUndefined();
      }),
    );

    it.effect(
      "register returns already-registered and preserves the existing project name by default",
      () =>
        Effect.gen(function* () {
          const registry = yield* RegistryService;

          yield* registry.register("/tmp/idem-repo", "old-name");
          const result = yield* registry.register("/tmp/idem-repo", "new-name");
          expect(result.status).toBe("already-registered");
          expect(result.item.project).toBe("old-name");

          yield* registry.unregister("/tmp/idem-repo", result.item.id);
        }),
    );

    it.effect(
      "a stale removal preserves the replacement and its PR cache",
      () =>
        Effect.gen(function* () {
          const registry = yield* RegistryService;
          const path = "/tmp/replaced";
          const first = yield* registry.register(path, "first");
          expect(yield* registry.unregister(path, first.item.id)).toBe(true);
          const next = yield* registry.register(path, "next");
          const db = new Database(join(tempDir, ".wct", "wct.db"));
          try {
            db.run("INSERT INTO open_pr_cache VALUES (?, '[]', 0, NULL)", [
              path,
            ]);
            expect(yield* registry.unregister(path, first.item.id)).toBe(false);
            expect(yield* registry.findByPath(path)).toEqual(next.item);
            expect(
              db
                .query("SELECT 1 FROM open_pr_cache WHERE repo_path = ?")
                .get(path),
            ).toBeTruthy();
            db.run(
              "CREATE TRIGGER block_delete BEFORE DELETE ON open_pr_cache BEGIN SELECT RAISE(ABORT, 'blocked'); END",
            );
            expect(
              yield* Effect.flip(registry.unregister(path, next.item.id)),
            ).toMatchObject({ code: "registry_error" });
            expect(yield* registry.findByPath(path)).toEqual(next.item);
            db.run("DROP TRIGGER block_delete");
            expect(yield* registry.unregister(path, next.item.id)).toBe(true);
            expect(
              db
                .query("SELECT 1 FROM open_pr_cache WHERE repo_path = ?")
                .get(path),
            ).toBeNull();
          } finally {
            db.close();
          }
        }),
    );

    it.effect("unregister returns false for unknown path", () =>
      Effect.gen(function* () {
        const registry = yield* RegistryService;

        const { item } = yield* registry.register("/tmp/other", "other");
        const removed = yield* registry.unregister(
          "/tmp/does-not-exist",
          item.id,
        );
        expect(removed).toBe(false);
      }),
    );

    it.effect(
      "creates schema_version table with current version on first open",
      () =>
        Effect.gen(function* () {
          const registry = yield* RegistryService;
          yield* registry.listRepos;

          const db = new Database(join(tempDir, ".wct", "wct.db"), {
            readonly: true,
          });
          try {
            const row = db
              .query(
                "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1",
              )
              .get() as { version: number } | null;
            expect(row).not.toBeNull();
            expect(row?.version).toBe(TARGET_SCHEMA_VERSION);
          } finally {
            db.close();
          }
        }),
    );

    it.effect(
      "register with forceRename updates a different project name and returns single row",
      () =>
        Effect.gen(function* () {
          const registry = yield* RegistryService;

          yield* registry.register("/tmp/tx-repo", "alpha");
          const updated = yield* registry.register("/tmp/tx-repo", "beta", {
            forceRename: true,
          });
          expect(updated.status).toBe("updated");
          expect(updated.item.project).toBe("beta");

          const repos = yield* registry.listRepos;
          const matches = repos.filter((r) => r.repo_path === "/tmp/tx-repo");
          expect(matches.length).toBe(1);
          expect(matches[0]?.project).toBe("beta");
        }),
    );

    it.effect(
      "register with forceRename returns already-registered for the same project name",
      () =>
        Effect.gen(function* () {
          const registry = yield* RegistryService;

          yield* registry.register("/tmp/same-name-repo", "alpha");
          const result = yield* registry.register(
            "/tmp/same-name-repo",
            "alpha",
            {
              forceRename: true,
            },
          );

          expect(result.status).toBe("already-registered");
          expect(result.item.project).toBe("alpha");
        }),
    );

    it.effect("concurrent first registrations return structured outcomes", () =>
      Effect.gen(function* () {
        const registry = yield* RegistryService;

        const results = yield* Effect.all(
          [
            registry.register("/tmp/concurrent-repo", "alpha"),
            registry.register("/tmp/concurrent-repo", "alpha"),
          ],
          { concurrency: "unbounded" },
        );

        expect(results.map((result) => result.status).sort()).toEqual([
          "already-registered",
          "registered",
        ]);

        const repos = yield* registry.listRepos;
        const matches = repos.filter(
          (repo) => repo.repo_path === "/tmp/concurrent-repo",
        );
        expect(matches.length).toBe(1);
        expect(matches[0]?.project).toBe("alpha");
      }),
    );

    it.effect(
      "converges legacy DB that has registry but no schema_version",
      () =>
        Effect.gen(function* () {
          // Simulate a legacy DB: create the registry table directly,
          // insert a row, but do NOT create schema_version.
          const dbPath = join(tempDir, ".wct", "wct.db");
          mkdirSync(join(tempDir, ".wct"), { recursive: true });
          const legacy = new Database(dbPath, { create: true });
          legacy.run("PRAGMA journal_mode=WAL");
          legacy.run(`CREATE TABLE registry (
          id TEXT PRIMARY KEY,
          repo_path TEXT NOT NULL UNIQUE,
          project TEXT NOT NULL,
          created_at INTEGER NOT NULL
        )`);
          legacy.run(
            "INSERT INTO registry (id, repo_path, project, created_at) VALUES (?, ?, ?, ?)",
            ["legacy-1", "/tmp/legacy-repo", "old-project", 1000],
          );
          legacy.close();

          const registry = yield* RegistryService;
          const repos = yield* registry.listRepos;
          const legacyRow = repos.find(
            (r) => r.repo_path === "/tmp/legacy-repo",
          );
          expect(legacyRow).toBeDefined();
          expect(legacyRow?.project).toBe("old-project");

          const db = new Database(dbPath, { readonly: true });
          try {
            const row = db
              .query(
                "SELECT version FROM schema_version ORDER BY version DESC LIMIT 1",
              )
              .get() as { version: number } | null;
            expect(row).not.toBeNull();
            expect(row?.version).toBe(TARGET_SCHEMA_VERSION);
          } finally {
            db.close();
          }
        }),
    );

    it.effect("does not re-apply migrations on subsequent opens", () =>
      Effect.gen(function* () {
        const registry = yield* RegistryService;
        yield* registry.listRepos;
        yield* registry.listRepos;

        const db = new Database(join(tempDir, ".wct", "wct.db"), {
          readonly: true,
        });
        try {
          const rows = db
            .query("SELECT version FROM schema_version ORDER BY version ASC")
            .all() as { version: number }[];
          expect(rows.map((r) => r.version)).toEqual(
            Array.from({ length: TARGET_SCHEMA_VERSION }, (_, i) => i + 1),
          );
        } finally {
          db.close();
        }
      }),
    );
  });
});
