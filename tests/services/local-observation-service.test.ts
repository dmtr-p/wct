import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { provideBunServices } from "../../src/effect/runtime";
import { commandError } from "../../src/errors";
import { RegistrationId } from "../../src/services/identities";
import {
  inspectRepository,
  makeLocalObservationService,
} from "../../src/services/local-observation-service";
import {
  liveRegistryService,
  RegistryService,
} from "../../src/services/registry-service";
import { TmuxService } from "../../src/services/tmux";
import {
  liveWorktreeService,
  makeWorktreeService,
  type Worktree,
  WorktreeService,
} from "../../src/services/worktree-service";
import { measureObservationOverlap } from "../helpers/local-observation";
import { noopTmuxService } from "../helpers/services";

const item = { id: RegistrationId("1"), repo_path: "/repo", project: "demo" };
const fail = (message: string) =>
  Effect.fail(commandError("unexpected_error", message));

function worktreeOf(repoPath: string, branch: string): Worktree {
  return {
    branch,
    path: join(repoPath, branch.replaceAll("/", "-")),
    commit: "abc",
    isBare: false,
  };
}

function deps(
  overrides: Partial<Parameters<typeof inspectRepository>[1]> = {},
): Parameters<typeof inspectRepository>[1] {
  return {
    pathExists: () => true,
    getConfig: () => Effect.succeed({}),
    listWorktrees: () => Effect.succeed([worktreeOf("/repo", "main")]),
    getBranchRefs: () =>
      Effect.succeed({ syncRef: "origin/main", defaultBranch: "main" }),
    getChangedFileCount: () => Effect.succeed(2),
    getAheadBehind: () => Effect.succeed({ ahead: 1, behind: 0 }),
    ...overrides,
  };
}

describe("inspectRepository", () => {
  test("keeps missing worktrees selectable without querying their status", async () => {
    const missing = worktreeOf("/repo", "missing");
    const changed: string[] = [];
    const synced: string[][] = [];
    const result = await Effect.runPromise(
      inspectRepository(
        item,
        deps({
          pathExists: (path) => path !== missing.path,
          listWorktrees: () =>
            Effect.succeed([worktreeOf("/repo", "main"), missing]),
          getChangedFileCount: (path) =>
            Effect.sync(() => {
              changed.push(path);
              return 2;
            }),
          getAheadBehind: (path, ref) =>
            Effect.sync(() => {
              synced.push([path, ref]);
              return { ahead: 1, behind: 0 };
            }),
        }),
      ),
    );
    expect(result.defaultBranch).toBe("main");
    expect(result.worktrees[1]).toEqual({
      branch: "missing",
      path: missing.path,
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    });
    expect(changed).toEqual(["/repo/main"]);
    expect(synced).toEqual([["/repo/main", "origin/main"]]);
  });

  test("reports a repository-level error instead of failing when inspection fails", async () => {
    await expect(
      Effect.runPromise(
        inspectRepository(
          item,
          deps({
            getConfig: () => Effect.succeed({ profiles: { default: {} } }),
            listWorktrees: () => fail("bad repo"),
          }),
        ),
      ),
    ).resolves.toEqual({
      id: item.id,
      repoPath: "/repo",
      project: "demo",
      worktrees: [],
      profileNames: ["default"],
      error: "Failed to inspect repository",
    });
  });

  test("falls back to zero changes and unknown sync when worktree status fails", async () => {
    const result = await Effect.runPromise(
      inspectRepository(
        item,
        deps({
          getChangedFileCount: () => fail("status failed"),
          getAheadBehind: () => fail("sync failed"),
        }),
      ),
    );
    expect(result.error).toBeUndefined();
    expect(result.worktrees).toEqual([
      {
        branch: "main",
        path: "/repo/main",
        isMainWorktree: true,
        changedFiles: 0,
        sync: null,
      },
    ]);
  });

  test.each([false, true])(
    "isolates profile loading failure from repository inspection (inspection fails: %s)",
    async (inspectionFails) => {
      const result = await Effect.runPromise(
        inspectRepository(
          item,
          deps({
            getConfig: () => fail("invalid config"),
            listWorktrees: () =>
              inspectionFails
                ? fail("bad repo")
                : Effect.succeed([worktreeOf("/repo", "main")]),
          }),
        ),
      );
      expect(result.profileNames).toEqual([]);
      expect(result.error).toBe(
        inspectionFails ? "Failed to inspect repository" : undefined,
      );
      expect(result.worktrees).toHaveLength(inspectionFails ? 0 : 1);
    },
  );

  test("propagates interruption during profile loading", async () => {
    const controller = new AbortController();
    await expect(
      Effect.runPromise(
        inspectRepository(
          item,
          deps({
            getConfig: () =>
              Effect.sync(() => controller.abort()).pipe(
                Effect.andThen(Effect.never),
              ),
          }),
        ),
        { signal: controller.signal },
      ),
    ).rejects.toBeDefined();
  });
});

describe("LocalObservationService repositories", () => {
  // Configuration and worktree paths are read from disk, so they must exist.
  let repoPath: string;
  let homeDir: string;
  let worktrees: Worktree[];
  let statusCalls: [string, unknown][];

  beforeEach(() => {
    repoPath = realpathSync(mkdtempSync(join(tmpdir(), "wct-observe-repo-")));
    homeDir = realpathSync(mkdtempSync(join(tmpdir(), "wct-observe-home-")));
    vi.stubEnv("HOME", homeDir);
    worktrees = [worktreeOf(repoPath, "feature/x")];
    statusCalls = [];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(repoPath, { recursive: true, force: true });
    rmSync(homeDir, { recursive: true, force: true });
  });

  async function scan(repos = [{ ...item, repo_path: repoPath }]) {
    return Effect.runPromise(
      provideBunServices(
        Effect.gen(function* () {
          const worktree = yield* makeWorktreeService({
            ...liveWorktreeService,
            listWorktrees: () => Effect.succeed(worktrees),
            getBranchRefs: () => Effect.succeed({ syncRef: "main" }),
            getChangedFileCount: (path, options) =>
              Effect.sync(() => {
                statusCalls.push([path, options]);
                return 0;
              }),
            getAheadBehind: (path, _ref, options) =>
              Effect.sync(() => {
                statusCalls.push([path, options]);
                return { ahead: 0, behind: 0 };
              }),
          });
          const service = yield* makeLocalObservationService.pipe(
            Effect.provideService(RegistryService, {
              ...liveRegistryService,
              listRepos: Effect.succeed(
                repos.map((repo) => ({ ...repo, created_at: 0 })),
              ),
            }),
            Effect.provideService(WorktreeService, worktree),
            Effect.provideService(TmuxService, noopTmuxService),
          );
          return yield* service.repositories;
        }),
      ),
    );
  }

  test("reads worktree status without logging warnings", async () => {
    for (const tree of worktrees) mkdirSync(tree.path, { recursive: true });
    const [info] = await scan();
    expect(info?.worktrees).toMatchObject([
      { branch: "feature/x", changedFiles: 0, sync: { ahead: 0, behind: 0 } },
    ]);
    expect(statusCalls).toEqual([
      [worktrees[0]?.path, { logWarnings: false }],
      [worktrees[0]?.path, { logWarnings: false }],
    ]);
  });

  test.each([
    { name: "no config files", expected: [] },
    {
      name: "project profile names in definition order",
      project: "profiles:\n  z-dev: {}\n  2.review: {}\n  a_test: {}\n",
      expected: ["z-dev", "2.review", "a_test"],
    },
    {
      name: "global profiles without project profiles",
      project: "project_name: demo\n",
      global: "profiles:\n  inherited: {}\n",
      expected: ["inherited"],
    },
    {
      name: "project profiles replace global profiles",
      project: "profiles:\n  local: {}\n",
      global: "profiles:\n  inherited: {}\n",
      expected: ["local"],
    },
    {
      name: "empty project profiles replace global profiles",
      project: "profiles: {}\n",
      global: "profiles:\n  inherited: {}\n",
      expected: [],
    },
    {
      name: "invalid project profile name",
      project: 'profiles:\n  "bad name": {}\n',
      global: "profiles:\n  inherited: {}\n",
      expected: [],
    },
    {
      name: "invalid project YAML",
      project: "profiles: [\n",
      global: "profiles:\n  inherited: {}\n",
      expected: [],
    },
    {
      name: "invalid global configuration with valid project profiles",
      project: "profiles:\n  local: {}\n",
      global: "copy: false\n",
      expected: [],
    },
    {
      name: "invalid profile tmux configuration",
      project:
        'profiles:\n  local:\n    tmux:\n      windows:\n        - name: "bad name"\n',
      expected: [],
    },
  ] as {
    name: string;
    project?: string;
    global?: string;
    expected: string[];
  }[])(
    "lists validated profiles and keeps worktrees: $name",
    async ({ project, global, expected }) => {
      if (project !== undefined)
        writeFileSync(join(repoPath, ".wct.yaml"), project);
      if (global !== undefined)
        writeFileSync(join(homeDir, ".wct.yaml"), global);
      const [info] = await scan();
      expect(info).toMatchObject({
        profileNames: expected,
        worktrees: [expect.objectContaining({ branch: "feature/x" })],
      });
      expect(info?.error).toBeUndefined();
    },
  );

  test.each(["project", "global"])(
    "keeps worktrees available when the %s config cannot be read",
    async (source) => {
      const unreadable = source === "project" ? repoPath : homeDir;
      const valid = source === "project" ? homeDir : repoPath;
      mkdirSync(join(unreadable, ".wct.yaml"));
      writeFileSync(join(valid, ".wct.yaml"), "profiles:\n  valid: {}\n");
      const [info] = await scan();
      expect(info).toMatchObject({
        profileNames: [],
        worktrees: [expect.objectContaining({ branch: "feature/x" })],
      });
      expect(info?.error).toBeUndefined();
    },
  );

  test.each([undefined, "develop"])(
    "loads the merged base branch for the Open modal (project: %s)",
    async (projectBase) => {
      writeFileSync(join(homeDir, ".wct.yaml"), "base_branch: upstream/main\n");
      if (projectBase)
        writeFileSync(
          join(repoPath, ".wct.yaml"),
          `base_branch: ${projectBase}\n`,
        );
      const [info] = await scan();
      expect(info?.baseBranch).toBe(projectBase ?? "upstream/main");
    },
  );
});

test("shares four subprocess permits across overlapping scans and recovers after cancellation", async () => {
  const measured = await Effect.runPromise(
    provideBunServices(Effect.scoped(measureObservationOverlap)),
  );
  expect(measured).toEqual({
    peak: 4,
    active: 0,
    startedBeforeCancellation: 4,
    repositories: 6,
    sessions: 12,
  });
});
