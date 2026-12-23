import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Cause, Effect, Option } from "effect";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { JsonFlag } from "../src/cli/json-flag";
import { runBunPromise } from "../src/effect/runtime";
import { commandError, WctCommandError } from "../src/errors";
import {
  type GitHubServiceImplementation as GitHubService,
  liveGitHubService,
} from "../src/services/github-service";
import { RegistrationId } from "../src/services/identities";
import {
  type ExplicitPrAssociation,
  livePrCacheService,
  type PrCacheServiceApi,
} from "../src/services/pr-cache-service";
import { execProcess } from "../src/services/process";
import { liveRegistryService } from "../src/services/registry-service";
import type { WorkspaceSessionTarget } from "../src/services/session-identity";
import {
  liveSetupService,
  type SetupResult,
  type SetupService,
} from "../src/services/setup-service";
import type { TmuxService } from "../src/services/tmux";
import { CurrentWorkspaceLease } from "../src/services/workspace-coordination";
import {
  executeWorkspaceShutdown,
  liveWorkspaceService,
  type WorkspaceOpenResult,
  type WorkspacePhase,
  type WorkspaceReporter,
  type WorkspaceReporterEvent,
  WorkspaceService,
  type WorkspaceUpResult,
} from "../src/services/workspace-service";
import {
  captureWorkspaceConfirmation,
  inspectWorkspaceTarget,
  type WorkspaceConfirmation,
} from "../src/services/workspace-target";
import {
  liveWorktreeService,
  type WorktreeServiceImplementation as WorktreeService,
} from "../src/services/worktree-service";
import {
  noopTmuxService,
  shutdownWorktreeService,
  verifiedSession,
  withTestServices,
} from "./helpers/services";

async function writeConfig(repoDir: string, body = "") {
  await Bun.write(
    join(repoDir, ".wct.yaml"),
    `version: 1
worktree_dir: "../worktrees"
project_name: "myapp"
tmux:
  windows:
    - name: "main"
${body}`,
  );
}

async function prepareCopyRepo(repoDir: string) {
  await runBunPromise(
    execProcess("git", ["init", "--quiet", "--template=", repoDir]),
  );
  await Bun.write(join(repoDir, ".gitignore"), "*\n");
}

describe("WorkspaceService target resolution", () => {
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cwdSpy = vi
      .spyOn(process, "cwd")
      .mockReturnValue(join(realpathSync("/tmp"), "current-worktree"));
  });

  afterEach(() => {
    cwdSpy.mockRestore();
  });

  test("resolves current directory, explicit path, and branch targets", async () => {
    const seenPaths: string[] = [];
    const worktree: WorktreeService = {
      ...shutdownWorktreeService,
      isGitRepo: (cwd) =>
        Effect.sync(() => {
          if (cwd) seenPaths.push(cwd);
          return true;
        }),
      findWorktreeByBranch: (branch) =>
        Effect.succeed(
          branch === "feature"
            ? {
                path: join(realpathSync("/tmp"), "feature-worktree"),
                branch,
                commit: "abc123",
                isBare: false,
              }
            : null,
        ),
    };

    const tmux: TmuxService = {
      ...noopTmuxService,
      resolveSession: () => Effect.succeed(null),
    };

    const current = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.down()),
        { tmux, worktree },
      ),
    );
    const explicit = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.down({
            path: join(realpathSync("/tmp"), "explicit-worktree"),
          }),
        ),
        { tmux, worktree },
      ),
    );
    const branch = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.down({ branch: "feature" })),
        { tmux, worktree },
      ),
    );

    expect(current.worktreePath).toBe(
      join(realpathSync("/tmp"), "current-worktree"),
    );
    expect(explicit.worktreePath).toBe(
      join(realpathSync("/tmp"), "explicit-worktree"),
    );
    expect(branch.worktreePath).toBe(
      join(realpathSync("/tmp"), "feature-worktree"),
    );
    expect([...new Set(seenPaths)]).toEqual([
      join(realpathSync("/tmp"), "current-worktree"),
      join(realpathSync("/tmp"), "explicit-worktree"),
      join(realpathSync("/tmp"), "feature-worktree"),
    ]);
  });

  test("rejects mutually exclusive path and branch targets", async () => {
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.down({
              path: join(realpathSync("/tmp"), "a"),
              branch: "feature",
            }),
          ),
        ),
      ),
    ).rejects.toThrow("--path and --branch are mutually exclusive");
  });

  test("up resolves branch targets through WorkspaceService", async () => {
    const mainRepoPath = await mkdtemp(join(tmpdir(), "wct-workspace-main-"));
    const worktree: WorktreeService = {
      ...liveWorktreeService,
      getWorktreeRoot: (cwd) => Effect.succeed(cwd),
      findWorktreeByBranch: (branch) =>
        Effect.succeed(
          branch === "feature"
            ? {
                path: join(realpathSync("/tmp"), "feature-worktree"),
                branch,
                commit: "abc123",
                isBare: false,
              }
            : null,
        ),
      isGitRepo: (cwd) =>
        Effect.succeed(cwd === join(realpathSync("/tmp"), "feature-worktree")),
      getMainRepoPath: () => Effect.succeed(mainRepoPath),
      getCurrentBranch: () => Effect.succeed("feature"),
    };

    try {
      await writeConfig(mainRepoPath);

      const result = await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) => service.up({ branch: "feature" })),
          {
            worktree,
            tmux: {
              ...noopTmuxService,
              createSession: (name) =>
                Effect.succeed({
                  _tag: "Created" as const,
                  sessionName: name,
                }),
            },
          },
        ),
      );

      expect(result.worktreePath).toBe(
        join(realpathSync("/tmp"), "feature-worktree"),
      );
      expect(result.branch).toBe("feature");
    } finally {
      await rm(mainRepoPath, { recursive: true, force: true });
    }
  });
});

describe("WorkspaceService open", () => {
  let parentDir: string;
  let repoDir: string;
  let worktreeRoot: string;

  beforeEach(async () => {
    // The config resolves ../worktrees relative to the repository.
    parentDir = await mkdtemp(join(tmpdir(), "wct-workspace-open-"));
    repoDir = join(parentDir, "repo");
    worktreeRoot = join(parentDir, "worktrees");
    await mkdir(repoDir);
    await prepareCopyRepo(repoDir);
    await mkdir(worktreeRoot);
    await writeConfig(repoDir);
  });

  afterEach(async () => {
    await rm(parentDir, { recursive: true, force: true });
  });

  function makeWorktreeService(
    overrides: Partial<WorktreeService> = {},
  ): WorktreeService {
    return {
      ...liveWorktreeService,
      isGitRepo: () => Effect.succeed(true),
      getMainRepoPath: () => Effect.succeed(repoDir),
      fetchRemotes: () => Effect.void,
      branchExists: () => Effect.succeed(true),
      createWorktree: (path, branch, existing, base) =>
        Effect.succeed({
          _tag: "Created" as const,
          path,
          branch,
          existing,
          base,
        }),
      ...overrides,
    };
  }

  test.each(["setup", "tmux"] as const)(
    "keeps uncertain %s fatal through warning adapters",
    async (step) => {
      await writeConfig(
        repoDir,
        `setup:\n  - name: optional setup\n    optional: true\n    command: "true"\n`,
      );
      const uncertain = commandError(
        "workspace_coordination_error",
        "Uncertain operation op-339, generation gen-339; reconcile explicitly",
      );
      const wrapped = commandError(
        step === "tmux" ? "tmux_error" : "worktree_error",
        "adapter context",
        uncertain,
      );
      expect(wrapped).toBe(uncertain);
      const tmuxStart = vi.fn(() =>
        step === "tmux"
          ? Effect.fail(wrapped)
          : Effect.succeed({
              _tag: "Created" as const,
              sessionName: "session",
            }),
      );
      await expect(
        runBunPromise(
          withTestServices(
            WorkspaceService.use((service) =>
              service.open({ branch: "uncertain", cwd: repoDir }),
            ),
            {
              worktree: makeWorktreeService(),
              setup: {
                ...liveSetupService,
                runSetupCommands: () =>
                  step === "setup"
                    ? Effect.fail(wrapped)
                    : Effect.succeed([
                        { _tag: "Succeeded" as const, name: "optional setup" },
                      ]),
              },
              tmux: { ...noopTmuxService, createSession: tmuxStart },
            },
          ),
        ),
      ).rejects.toMatchObject({
        code: "workspace_coordination_error",
        message: uncertain.message,
      });
      expect(tmuxStart).toHaveBeenCalledTimes(step === "tmux" ? 1 : 0);
    },
  );

  test("opens a branch workspace with base-config path", async () => {
    await writeConfig(
      repoDir,
      `profiles:
  prof:
    match: "*"
    copy: []
`,
    );
    const createCalls: unknown[] = [];
    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({
            branch: "feature",
            base: "main",
            cwd: repoDir,
            profile: "prof",
          }),
        ),
        {
          worktree: makeWorktreeService({
            createWorktree: (path, branch, existing, base, cwd) =>
              Effect.sync(() => {
                createCalls.push({ path, branch, existing, base, cwd });
                return { _tag: "Created" as const, path };
              }),
          }),
          tmux: {
            ...noopTmuxService,
            createSession: () =>
              Effect.succeed({ _tag: "Created", sessionName: "myapp-feature" }),
          },
        },
      ),
    );

    expect(result).toMatchObject({
      operation: "open",
      branch: "feature",
      projectName: "myapp",
      sessionName: "myapp-feature",
      created: true,
      profileName: "prof",
    });
    expect(result.env.WCT_PROJECT).toBe("myapp");
    expect(createCalls).toEqual([
      {
        path: join(worktreeRoot, "myapp-feature"),
        branch: "feature",
        existing: false,
        base: "main",
        cwd: repoDir,
      },
    ]);
  });

  test.each([
    { options: {}, base: "upstream/main", remote: "origin" },
    { options: { base: "develop" }, base: "develop", remote: "origin" },
    { options: { existing: true }, base: undefined, remote: undefined },
  ])(
    "applies branch defaults with options $options",
    async ({ options, base, remote }) => {
      await writeConfig(
        repoDir,
        "base_branch: upstream/main\npush_remote: origin\ncopy: []\n",
      );
      const createWorktree = vi.fn((path: string) =>
        Effect.succeed({ _tag: "Created" as const, path }),
      );
      const branchExists = vi.fn(() => Effect.succeed(true));
      const events: WorkspaceReporterEvent[] = [];
      await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              branch: "feature-defaults",
              cwd: repoDir,
              ...options,
              reporter: {
                event: (event) =>
                  Effect.sync(() => {
                    events.push(event);
                  }),
              },
            }),
          ),
          {
            worktree: makeWorktreeService({ createWorktree, branchExists }),
            tmux: noopTmuxService,
          },
        ),
      );
      expect(createWorktree).toHaveBeenCalledWith(
        join(worktreeRoot, "myapp-feature-defaults"),
        "feature-defaults",
        options.existing ?? false,
        base,
        repoDir,
        remote,
      );
      if (base) expect(branchExists).toHaveBeenCalledWith(base, repoDir);
      else expect(branchExists).not.toHaveBeenCalled();
      expect(events).toContainEqual(
        expect.objectContaining({
          _tag: "TargetResolved",
          ...(base ? { base } : {}),
        }),
      );
    },
  );

  test("rejects a missing configured base before creating a worktree", async () => {
    await writeConfig(repoDir, "base_branch: missing-base\n");
    const createWorktree = vi.fn(() => Effect.die("must not create worktree"));
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ branch: "feature", cwd: repoDir }),
          ),
          {
            worktree: makeWorktreeService({
              createWorktree,
              branchExists: () => Effect.succeed(false),
            }),
          },
        ),
      ),
    ).rejects.toMatchObject({ code: "base_branch_not_found" });
    expect(createWorktree).not.toHaveBeenCalled();
  });

  test("fetches remotes before validating the base and creating the branch", async () => {
    await writeConfig(repoDir, "base_branch: upstream/main\ncopy: []\n");
    const calls: string[] = [];
    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({ branch: "fresh-base", cwd: repoDir }),
        ),
        {
          worktree: makeWorktreeService({
            fetchRemotes: (cwd) =>
              Effect.sync(() => {
                expect(cwd).toBe(repoDir);
                calls.push("fetch");
              }),
            branchExists: (base) =>
              Effect.sync(() => {
                calls.push(`validate:${base}`);
                return true;
              }),
            createWorktree: (path) =>
              Effect.sync(() => {
                calls.push("create");
                return { _tag: "Created" as const, path };
              }),
          }),
        },
      ),
    );
    expect(calls).toEqual(["fetch", "validate:upstream/main", "create"]);
  });

  test("stops before base validation and branch creation when fetching fails", async () => {
    await writeConfig(repoDir, "base_branch: upstream/main\n");
    const branchExists = vi.fn(() => Effect.succeed(true));
    const createWorktree = vi.fn(() => Effect.die("must not create worktree"));
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ branch: "fetch-failure", cwd: repoDir }),
          ),
          {
            worktree: makeWorktreeService({
              fetchRemotes: () =>
                Effect.fail(
                  commandError("worktree_error", "Failed to fetch remotes"),
                ),
              branchExists,
              createWorktree,
            }),
          },
        ),
      ),
    ).rejects.toThrow("Failed to fetch remotes");
    expect(branchExists).not.toHaveBeenCalled();
    expect(createWorktree).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "skips fetching for an existing branch checkout (reused worktree: %s)",
    async (reused) => {
      const path = join(worktreeRoot, "myapp-existing");
      if (reused) await mkdir(path, { recursive: true });
      const fetchRemotes = vi.fn(() => Effect.die("must not fetch"));
      await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              branch: "existing",
              cwd: repoDir,
              existing: !reused,
            }),
          ),
          {
            worktree: makeWorktreeService({
              fetchRemotes,
              createWorktree: () =>
                Effect.succeed({
                  _tag: reused ? "AlreadyExists" : "Created",
                  path,
                } as const),
            }),
          },
        ),
      );
      expect(fetchRemotes).not.toHaveBeenCalled();
    },
  );

  test.each([undefined, "missing-base"])(
    "reopens a worktree with a missing base (explicit override: %s)",
    async (base) => {
      await writeConfig(repoDir, "base_branch: missing-base\ncopy: []\n");
      const path = join(worktreeRoot, "myapp-feature");
      await mkdir(path, { recursive: true });
      const branchExists = vi.fn(() => Effect.succeed(false));
      const result = await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ branch: "feature", base, cwd: repoDir }),
          ),
          {
            worktree: makeWorktreeService({
              branchExists,
              createWorktree: () =>
                Effect.succeed({ _tag: "AlreadyExists", path }),
            }),
            tmux: noopTmuxService,
          },
        ),
      );
      expect(result.created).toBe(false);
      expect(branchExists).not.toHaveBeenCalled();
    },
  );

  test("keeps profile lifecycle overrides out of path naming", async () => {
    await writeConfig(
      repoDir,
      `profiles:
  prof:
    match: "*"
    copy:
      - profile.env
`,
    );
    await Bun.write(join(repoDir, "profile.env"), "PROFILE=1\n");

    const openResult = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({
            branch: "profiled",
            cwd: repoDir,
            profile: "prof",
          }),
        ),
        {
          worktree: makeWorktreeService(),
        },
      ),
    );
    const upResult = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.up({ path: openResult.worktreePath, profile: "prof" }),
        ),
        {
          worktree: {
            ...liveWorktreeService,
            getWorktreeRoot: (cwd) => Effect.succeed(cwd),
            isGitRepo: () => Effect.succeed(true),
            getMainRepoPath: () => Effect.succeed(repoDir),
            getCurrentBranch: () => Effect.succeed("profiled"),
          },
        },
      ),
    );

    expect(openResult.worktreePath).toBe(join(worktreeRoot, "myapp-profiled"));
    expect(openResult.env.WCT_PROJECT).toBe("myapp");
    expect(openResult.attempts.copy).toMatchObject({
      attempted: true,
      ok: true,
    });
    expect(upResult.env.WCT_PROJECT).toBe("myapp");
  });

  const githubWithRemote = {
    ...liveGitHubService,
    supportsRepository: () => Effect.succeed(true),
  };

  test("rejects PR checkout without a GitHub remote before checking gh", async () => {
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "1", cwd: repoDir }),
          ),
          {
            github: {
              ...liveGitHubService,
              isGhInstalled: Effect.die("unexpected gh invocation"),
            },
          },
        ),
      ),
    ).rejects.toThrow("No GitHub fetch remote configured");
  });

  test("resolves PR branches and adds fork remotes before creating the worktree", async () => {
    await writeConfig(
      repoDir,
      "base_branch: missing-base\npush_remote: origin\n",
    );
    const calls: string[] = [];
    const github: GitHubService = {
      ...githubWithRemote,
      isGhInstalled: Effect.succeed(true),
      resolveBaseRepo: () => Effect.succeed("acme/wct"),
      resolvePr: () =>
        Effect.succeed({
          branch: "contrib-feature",
          prNumber: 42,
          isCrossRepository: true,
          headOwner: "alice",
          headRepo: "wct",
        }),
      findRemoteForRepo: () => Effect.succeed(null),
      addForkRemote: (remote) =>
        Effect.sync(() => {
          calls.push(`add:${remote}`);
        }),
      fetchBranch: (branch, remote) =>
        Effect.sync(() => {
          calls.push(`fetch:${remote}/${branch}`);
        }),
    };
    const worktree = makeWorktreeService({
      fetchRemotes: () =>
        Effect.die("PR checkouts must only fetch their PR branch"),
      branchExists: (branch) =>
        Effect.sync(() => {
          calls.push(`exists:${branch}`);
          return branch === "alice/contrib-feature";
        }),
      createWorktree: (_path, branch, existing, base, _cwd, pushRemote) =>
        Effect.sync(() => {
          expect(pushRemote).toBeUndefined();
          calls.push(`create:${branch}:${existing}:${base}`);
          return { _tag: "Created" as const, path: "created" };
        }),
    });

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({ pr: "42", cwd: repoDir }),
        ),
        { github, worktree },
      ),
    );

    expect(result.branch).toBe("contrib-feature");
    expect(calls).toEqual([
      "add:alice",
      "fetch:alice/contrib-feature",
      "exists:contrib-feature",
      "exists:alice/contrib-feature",
      "create:contrib-feature:false:alice/contrib-feature",
    ]);
  });

  async function preparePrBranch(upstream?: string, ahead = false) {
    const git = (...args: string[]) =>
      runBunPromise(execProcess("git", args, { cwd: repoDir }));
    const commit = () =>
      git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "-c",
        "commit.gpgsign=false",
        "commit",
        "--allow-empty",
        "-m",
        "test",
      );
    await git("switch", "-c", "existing-local");
    await commit();
    await git("remote", "add", "origin", "https://github.com/alice/wct.git");
    await git("update-ref", "refs/remotes/origin/existing-local", "HEAD");
    if (upstream) {
      if (upstream !== "origin") {
        const owner = upstream === "other" ? "other" : "alice";
        await git("remote", "add", upstream, `git@github.com:${owner}/wct.git`);
        await git(
          "update-ref",
          `refs/remotes/${upstream}/existing-local`,
          "HEAD",
        );
      }
      await git("config", "branch.existing-local.remote", upstream);
      await git(
        "config",
        "branch.existing-local.merge",
        "refs/heads/existing-local",
      );
    }
    if (ahead) await commit();
  }

  function prBranchCache(explicit: ExplicitPrAssociation | null) {
    return {
      ...livePrCacheService,
      getWorkspaceInputs: () =>
        Effect.succeed([{ branch: "existing-local", explicit, cached: null }]),
      setExplicit: vi.fn<PrCacheServiceApi["setExplicit"]>(() => Effect.void),
    };
  }

  test.each([
    [
      "a different linked repository",
      "alice-fork",
      { baseRepository: "other/wct", number: 42 },
      false,
    ],
    [
      "a different linked number",
      "alice-fork",
      { baseRepository: "acme/wct", number: 7 },
      false,
    ],
    ["another fork's upstream", "other", null, false],
    [
      "a matching link but a conflicting upstream",
      "other",
      { baseRepository: "acme/wct", number: 42 },
      false,
    ],
    ["an untracked branch with unrelated changes", undefined, null, true],
  ] as const)(
    "rejects PR reuse with %s before opening or relinking",
    async (_case, upstream, explicit, ahead) => {
      await preparePrBranch(upstream, ahead);
      const createWorktree = vi.fn(() => Effect.die("unexpected worktree"));
      const prCache = prBranchCache(explicit);
      await expect(
        runBunPromise(
          withTestServices(
            WorkspaceService.use((service) =>
              service.open({
                pr: "42",
                prBaseRepository: "acme/wct",
                cwd: repoDir,
              }),
            ),
            {
              github: {
                ...githubWithRemote,
                isGhInstalled: Effect.succeed(true),
                resolvePr: () =>
                  Effect.succeed({
                    branch: "existing-local",
                    prNumber: 42,
                    isCrossRepository: true,
                    headOwner: "alice",
                    headRepo: "wct",
                  }),
                fetchBranch: () => Effect.void,
              },
              worktree: makeWorktreeService({ createWorktree }),
              prCache,
            },
          ),
        ),
      ).rejects.toMatchObject({
        code: "pr_error",
        message: expect.stringContaining("existing-local"),
      });
      expect(createWorktree).not.toHaveBeenCalled();
      expect(prCache.setExplicit).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["matching upstream with local commits", "origin", true, null],
    ["equivalent fetch remotes", "upstream", true, null],
    ["matching untracked tip", undefined, false, null],
    [
      "a matching link and untracked local commits",
      undefined,
      true,
      { baseRepository: "Acme/WCT", number: 42 },
    ],
  ] as const)(
    "resolves PR URLs and reuses an existing local branch with %s",
    async (_case, upstream, ahead, explicit) => {
      await preparePrBranch(upstream, ahead);
      const calls: string[] = [];
      const resolveBaseRepo = vi.fn(() => Effect.succeed("acme/wct"));
      const prCache = prBranchCache(explicit);
      const github: GitHubService = {
        ...githubWithRemote,
        isGhInstalled: Effect.succeed(true),
        resolveBaseRepo,
        resolvePr: (prNumber) =>
          Effect.sync(() => {
            calls.push(`resolve:${prNumber}`);
            return {
              branch: "existing-local",
              prNumber,
              isCrossRepository: true,
              headOwner: "alice",
              headRepo: "wct",
            };
          }),
        addForkRemote: () => Effect.die("existing remote should be reused"),
        fetchBranch: (branch, remote) =>
          Effect.sync(() => {
            calls.push(`fetch:${remote}/${branch}`);
          }),
      };
      const worktree = makeWorktreeService({
        branchExists: (branch) =>
          Effect.sync(() => {
            calls.push(`exists:${branch}`);
            return branch === "existing-local";
          }),
        createWorktree: (_path, branch, existing, base) =>
          Effect.sync(() => {
            calls.push(`create:${branch}:${existing}:${base ?? "none"}`);
            return { _tag: "Created" as const, path: "created" };
          }),
      });

      const result = await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              pr: "https://github.com/acme/wct/pull/42",
              cwd: repoDir,
            }),
          ),
          { github, worktree, prCache },
        ),
      );

      expect(result.branch).toBe("existing-local");
      expect(resolveBaseRepo).toHaveBeenCalledTimes(1);
      expect(prCache.setExplicit).toHaveBeenCalledWith(
        repoDir,
        "existing-local",
        {
          baseRepository: explicit?.baseRepository ?? "acme/wct",
          number: 42,
        },
      );
      expect(calls).toEqual([
        "resolve:42",
        "resolve:42",
        `fetch:${upstream ?? "origin"}/existing-local`,
        "exists:existing-local",
        "create:existing-local:true:none",
      ]);
    },
  );

  test("fails Open without creating a worktree when the PR branch changes while waiting", async () => {
    const calls: string[] = [];
    let resolves = 0;
    const github: GitHubService = {
      ...githubWithRemote,
      isGhInstalled: Effect.succeed(true),
      resolvePr: (prNumber) =>
        Effect.sync(() => {
          resolves += 1;
          return {
            branch: resolves === 1 ? "first-branch" : "renamed-branch",
            prNumber,
            isCrossRepository: true,
            headOwner: "alice",
            headRepo: "wct",
          };
        }),
      findRemoteForRepo: () => Effect.die("must not look up remotes"),
      addForkRemote: () => Effect.die("must not add remotes"),
      fetchBranch: () => Effect.die("must not fetch"),
    };
    const worktree = makeWorktreeService({
      createWorktree: (_path, branch) =>
        Effect.sync(() => {
          calls.push(`create:${branch}`);
          return { _tag: "Created" as const, path: "created" };
        }),
    });

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "42", cwd: repoDir }),
          ),
          { github, worktree },
        ),
      ),
    ).rejects.toMatchObject({
      code: "pr_error",
      message: expect.stringContaining(
        "PR branch changed while waiting; retry Open",
      ),
    });
    expect(resolves).toBe(2);
    expect(calls).toEqual([]);
  });

  test("picker checkout uses the displayed base for both lookups and the saved association", async () => {
    const bases: (string | undefined)[] = [];
    const saved: { baseRepository: string; number: number }[] = [];
    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({
            pr: "7",
            prBaseRepository: "displayed/repo",
            cwd: repoDir,
          }),
        ),
        {
          github: {
            ...githubWithRemote,
            isGhInstalled: Effect.succeed(true),
            resolveBaseRepo: () => Effect.succeed("changed/repo"),
            resolvePr: (prNumber, _cwd, base) => {
              bases.push(base);
              return Effect.succeed({
                branch: "chosen",
                prNumber,
                isCrossRepository: false,
                headOwner: "displayed",
                headRepo: "repo",
              });
            },
            findRemoteForRepo: (owner, name) =>
              Effect.succeed(
                owner === "displayed" && name === "repo" ? "upstream" : null,
              ),
            fetchBranch: (_branch, remote) =>
              remote === "upstream" ? Effect.void : Effect.die("wrong remote"),
          },
          prCache: {
            ...livePrCacheService,
            setExplicit: (_path, _branch, association) => {
              saved.push(association);
              return Effect.void;
            },
          },
          worktree: makeWorktreeService({
            branchExists: (branch) =>
              Effect.succeed(branch === "upstream/chosen"),
          }),
        },
      ),
    );
    expect(bases).toEqual(["displayed/repo", "displayed/repo"]);
    expect(saved).toEqual([{ baseRepository: "displayed/repo", number: 7 }]);
  });

  test("a picker checkout refuses an unrelated origin when the selected remote is gone", async () => {
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              pr: "7",
              prBaseRepository: "displayed/repo",
              cwd: repoDir,
            }),
          ),
          {
            github: {
              ...githubWithRemote,
              isGhInstalled: Effect.succeed(true),
              resolvePr: () =>
                Effect.succeed({
                  branch: "chosen",
                  prNumber: 7,
                  isCrossRepository: false,
                  headOwner: "displayed",
                  headRepo: "repo",
                }),
              findRemoteForRepo: () => Effect.succeed(null),
              addForkRemote: () => Effect.die("must not add a remote"),
              fetchBranch: () => Effect.die("must not fetch"),
            },
          },
        ),
      ),
    ).rejects.toMatchObject({
      code: "pr_error",
      message: expect.stringContaining(
        "No fetch remote matches displayed/repo",
      ),
    });
  });

  test("handles same-repo PRs without adding fork remotes", async () => {
    const calls: string[] = [];
    const github: GitHubService = {
      ...githubWithRemote,
      isGhInstalled: Effect.succeed(true),
      resolveBaseRepo: () => Effect.succeed("acme/wct"),
      resolvePr: () =>
        Effect.succeed({
          branch: "same-repo",
          prNumber: 7,
          isCrossRepository: false,
          headOwner: "acme",
          headRepo: "wct",
        }),
      findRemoteForRepo: () => Effect.succeed("origin"),
      addForkRemote: () => Effect.die("same-repo PR should not add a remote"),
      fetchBranch: (branch, remote) =>
        Effect.sync(() => {
          calls.push(`fetch:${remote}/${branch}`);
        }),
    };
    const worktree = makeWorktreeService({
      branchExists: (branch) => Effect.succeed(branch === "origin/same-repo"),
      createWorktree: (_path, branch, existing, base) =>
        Effect.sync(() => {
          calls.push(`create:${branch}:${existing}:${base}`);
          return { _tag: "Created" as const, path: "created" };
        }),
    });

    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({ pr: "7", cwd: repoDir }),
        ),
        { github, worktree },
      ),
    );

    expect(calls).toEqual([
      "fetch:origin/same-repo",
      "create:same-repo:false:origin/same-repo",
    ]);
  });

  for (const failedStep of [
    "repository lookup",
    "association write",
  ] as const) {
    test(`continues open after a failed PR ${failedStep}`, async () => {
      await writeConfig(
        repoDir,
        `copy:
  - .wct.yaml
setup:
  - name: install
    command: "true"
`,
      );
      const calls: string[] = [];
      const github: GitHubService = {
        ...githubWithRemote,
        isGhInstalled: Effect.succeed(true),
        resolvePr: () =>
          Effect.succeed({
            branch: "metadata-failure",
            prNumber: 42,
            isCrossRepository: false,
            headOwner: "acme",
            headRepo: "wct",
          }),
        findRemoteForRepo: () => Effect.succeed("origin"),
        fetchBranch: () => Effect.void,
        resolveBaseRepo: () =>
          Effect.gen(function* () {
            expect(yield* CurrentWorkspaceLease).toBeUndefined();
            if (failedStep === "repository lookup")
              return yield* commandError("pr_error", "lookup failed");
            return "acme/wct";
          }),
      };
      const prCache: PrCacheServiceApi = {
        ...livePrCacheService,
        setExplicit: () => {
          calls.push("associate");
          return Effect.fail(commandError("pr_error", "cache failed"));
        },
      };
      const setup: SetupService = {
        ...liveSetupService,
        runSetupCommands: () => {
          calls.push("setup");
          return Effect.succeed([{ name: "install", _tag: "Succeeded" }]);
        },
      };
      const tmux: TmuxService = {
        ...noopTmuxService,
        createSession: (name) => {
          calls.push("tmux");
          return Effect.succeed({ _tag: "Created", sessionName: name });
        },
      };

      const result = await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "42", cwd: repoDir }),
          ),
          {
            github,
            prCache,
            setup,
            tmux,
            worktree: makeWorktreeService({
              branchExists: (branch) =>
                Effect.succeed(branch === "origin/metadata-failure"),
            }),
          },
        ),
      );

      expect(result.operation).toBe("open");
      expect(result.attempts.copy).toMatchObject({ attempted: true, ok: true });
      expect(result.attempts.setup).toMatchObject({
        attempted: true,
        ok: true,
      });
      expect(result.attempts.tmux).toMatchObject({ attempted: true, ok: true });
      expect(calls).toEqual(
        failedStep === "repository lookup"
          ? ["setup", "tmux"]
          : ["associate", "setup", "tmux"],
      );
    });
  }

  test("surfaces PR setup failures from gh, remote add, and fetch", async () => {
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "1", cwd: repoDir }),
          ),
          {
            github: {
              ...githubWithRemote,
              isGhInstalled: Effect.succeed(false),
            },
          },
        ),
      ),
    ).rejects.toThrow("GitHub CLI (gh) is not installed");

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "1", cwd: repoDir }),
          ),
          {
            github: {
              ...githubWithRemote,
              isGhInstalled: Effect.succeed(true),
              resolvePr: () =>
                Effect.succeed({
                  branch: "fork-fails",
                  prNumber: 1,
                  isCrossRepository: true,
                  headOwner: "alice",
                  headRepo: "wct",
                }),
              findRemoteForRepo: () => Effect.succeed(null),
              addForkRemote: () =>
                Effect.fail(commandError("pr_error", "remote add failed")),
            },
          },
        ),
      ),
    ).rejects.toThrow("remote add failed");

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "1", cwd: repoDir }),
          ),
          {
            github: {
              ...githubWithRemote,
              isGhInstalled: Effect.succeed(true),
              resolvePr: () =>
                Effect.succeed({
                  branch: "fetch-fails",
                  prNumber: 1,
                  isCrossRepository: false,
                  headOwner: "acme",
                  headRepo: "wct",
                }),
              findRemoteForRepo: () => Effect.succeed("origin"),
              fetchBranch: () =>
                Effect.fail(commandError("pr_error", "fetch failed")),
            },
          },
        ),
      ),
    ).rejects.toThrow("fetch failed");
  });

  test("preserves resolvePr failure code and message", async () => {
    try {
      await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ pr: "123", cwd: repoDir }),
          ),
          {
            github: {
              ...githubWithRemote,
              isGhInstalled: Effect.succeed(true),
              resolvePr: () =>
                Effect.fail(
                  commandError("pr_error", "could not resolve PR 123"),
                ),
            },
          },
        ),
      );
      throw new Error("Expected PR resolution to fail");
    } catch (error) {
      expect(error).toBeInstanceOf(WctCommandError);
      expect((error as WctCommandError).code).toBe("pr_error");
      expect((error as WctCommandError).message).toBe(
        "could not resolve PR 123",
      );
    }
  });

  test("treats path conflicts and copy failures as fatal", async () => {
    await writeConfig(repoDir, `copy:\n  - copy.env\n`);
    await Bun.write(join(repoDir, "copy.env"), "secret");
    for (const branch of ["copy-fails", "copy-fails-reporter"]) {
      await mkdir(join(worktreeRoot, `myapp-${branch}`, "copy.env"), {
        recursive: true,
      });
    }
    const copyEvents: WorkspaceReporterEvent[] = [];

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({ branch: "conflict", cwd: repoDir }),
          ),
          {
            worktree: makeWorktreeService({
              createWorktree: (path) =>
                Effect.succeed({
                  _tag: "PathConflict" as const,
                  path,
                  existingBranch: "other",
                }),
            }),
          },
        ),
      ),
    ).rejects.toThrow("Path already exists for branch 'other', not 'conflict'");

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              branch: "copy-fails",
              cwd: repoDir,
              reporter: {
                event: (event) =>
                  Effect.sync(() => {
                    copyEvents.push(event);
                  }),
              },
            }),
          ),
          { worktree: makeWorktreeService() },
        ),
      ),
    ).rejects.toThrow("Failed to copy files");

    expect(copyEvents).toContainEqual(
      expect.objectContaining({
        operation: "open",
        _tag: "CopyEntryFailed",
        file: "copy.env",
        reason: "copy_failed",
        error: expect.any(String),
      }),
    );

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              branch: "copy-fails-reporter",
              cwd: repoDir,
              reporter: {
                event: (event) =>
                  event._tag === "CopyEntryFailed"
                    ? Effect.fail(
                        commandError("unexpected_error", "reporter failed"),
                      )
                    : Effect.void,
              },
            }),
          ),
          { worktree: makeWorktreeService() },
        ),
      ),
    ).rejects.toThrow("Failed to copy files: copy.env:");
  });

  test("types optional setup failures as optional warnings", async () => {
    await writeConfig(
      repoDir,
      `setup:
  - name: optional-step
    command: "false"
    optional: true
`,
    );
    const setup: SetupService = {
      ...liveSetupService,
      runSetupCommands: () =>
        Effect.succeed([
          { _tag: "OptionalFailed", name: "optional-step", error: "skipped" },
        ] satisfies SetupResult[]),
    };

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({ branch: "optional-warning", cwd: repoDir }),
        ),
        {
          setup,
          worktree: makeWorktreeService(),
        },
      ),
    );

    expect(result.warnings).toContainEqual({
      _tag: "SetupFailed",
      operation: "open",
      name: "optional-step",
      optional: true,
      error: {
        code: "optional_setup_failed",
        message: "skipped",
      },
    });
  });
});

describe("WorkspaceService down", () => {
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cwdSpy = vi
      .spyOn(process, "cwd")
      .mockReturnValue(join(realpathSync("/tmp"), "myapp-feature"));
  });

  afterEach(() => {
    cwdSpy.mockRestore();
  });

  test("kills an existing tmux session", async () => {
    const killCalls: string[] = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.down()),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: (target: WorkspaceSessionTarget) =>
              Effect.succeed(verifiedSession(target)),
            killSession: (name) =>
              Effect.sync(() => {
                killCalls.push(name);
              }),
          },
        },
      ),
    );

    expect(result).toEqual({
      operation: "down",
      worktreePath: join(realpathSync("/tmp"), "myapp-feature"),
      sessionName: "myapp-feature",
      existed: true,
      status: "killed",
      attempts: {
        down: { attempted: false as const, reason: "down_not_configured" },
        kill: {
          attempted: true,
          ok: true,
          value: null,
        },
      },
      warnings: [],
    });
    expect(killCalls).toEqual(["$1"]);
  });

  test("treats an absent session as informational success", async () => {
    const killCalls: string[] = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.down()),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
            killSession: (name) =>
              Effect.sync(() => {
                killCalls.push(name);
              }),
          },
        },
      ),
    );

    expect(result.status).toBe("absent");
    expect(result.attempts.kill).toEqual({
      attempted: false,
      reason: "session_absent",
    });
    expect(result.warnings).toEqual([]);
    expect(killCalls).toEqual([]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test("fails when branch target cannot be resolved", async () => {
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.down({ branch: "missing-branch" }),
          ),
          {
            worktree: {
              ...shutdownWorktreeService,
              findWorktreeByBranch: () => Effect.succeed(null),
            },
          },
        ),
      ),
    ).rejects.toThrow("No worktree found for branch 'missing-branch'");
  });

  test("treats tmux kill failure as fatal", async () => {
    const tmux: TmuxService = {
      ...noopTmuxService,
      resolveSession: (target: WorkspaceSessionTarget) =>
        Effect.succeed(verifiedSession(target)),
      killSession: () => Effect.fail(commandError("tmux_error", "kill boom")),
    };

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) => service.down()),
          {
            worktree: {
              ...shutdownWorktreeService,
              isGitRepo: () => Effect.succeed(true),
            },
            tmux,
          },
        ),
      ),
    ).rejects.toThrow("kill boom");
  });
});

describe("WorkspaceService close", () => {
  let cwdSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    cwdSpy = vi
      .spyOn(process, "cwd")
      .mockReturnValue(join(realpathSync("/tmp"), "myapp-feature"));
  });

  afterEach(() => {
    cwdSpy.mockRestore();
  });

  test("continues to removal when tmux session is absent", async () => {
    const removeCalls: Array<{ path: string; force?: boolean }> = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.close()),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
            removeWorktree: (path, force) =>
              Effect.sync(() => {
                removeCalls.push({ path, force });
                return { _tag: "Removed" as const, path };
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
            killSession: () => Effect.die("kill should not be called"),
          },
        },
      ),
    );

    expect(result).toEqual({
      operation: "close",
      worktreePath: join(realpathSync("/tmp"), "myapp-feature"),
      sessionName: expect.stringMatching(/^myapp-feature-[0-9a-f]{10}$/),
      existed: false,
      status: "removed",
      attempts: {
        down: { attempted: false as const, reason: "down_not_configured" },
        kill: {
          attempted: false,
          reason: "session_absent",
        },
        remove: {
          attempted: true,
          ok: true,
          value: {
            _tag: "Removed",
            path: join(realpathSync("/tmp"), "myapp-feature"),
          },
        },
      },
      warnings: [],
    });
    expect(removeCalls).toEqual([
      { path: join(realpathSync("/tmp"), "myapp-feature"), force: false },
    ]);
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test("kills tmux before attempting worktree removal", async () => {
    const calls: string[] = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.close({ branch: "feature" })),
        {
          worktree: {
            ...shutdownWorktreeService,
            findWorktreeByBranch: (branch) =>
              Effect.succeed({
                path: `/tmp/myapp-${branch}`,
                branch,
                commit: "abc123",
                isBare: false,
              }),
            isGitRepo: () => Effect.succeed(true),
            removeWorktree: (path) =>
              Effect.sync(() => {
                calls.push(`remove:${path}`);
                return { _tag: "Removed" as const, path };
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: (target: WorkspaceSessionTarget) =>
              Effect.succeed(verifiedSession(target)),
            killSession: (name) =>
              Effect.sync(() => {
                calls.push(`kill:${name}`);
              }),
          },
        },
      ),
    );

    expect(result.status).toBe("removed");
    expect(result.sessionName).toBe("myapp-feature");
    expect(calls).toEqual([
      "kill:$1",
      `remove:${join(realpathSync("/tmp"), "myapp-feature")}`,
    ]);
  });

  test("resolves a relative branch path before closing a missing worktree", async () => {
    const relativePath = "deleted-feature";
    const absolutePath = resolve(relativePath);
    const removeCalls: string[] = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.close({ branch: "feature", cwd: "/repos/myapp" }),
        ),
        {
          worktree: {
            ...shutdownWorktreeService,
            findWorktreeByBranch: (branch) =>
              Effect.succeed({
                path: relativePath,
                branch,
                commit: "abc123",
                isBare: false,
              }),
            isGitRepo: () => Effect.succeed(false),
            listWorktrees: () =>
              Effect.succeed([
                {
                  path: relativePath,
                  branch: "feature",
                  commit: "abc123",
                  isBare: false,
                },
              ]),
            removeWorktree: (path) =>
              Effect.sync(() => {
                removeCalls.push(path);
                return { _tag: "Removed" as const, path };
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
          },
        },
      ),
    );

    expect(result.worktreePath).toBe(absolutePath);
    expect(result.status).toBe("removed");
    expect(removeCalls).toEqual([absolutePath]);
  });

  test("resolves explicit path targets", async () => {
    const seenPaths: string[] = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.close({ path: join(realpathSync("/tmp"), "myapp-explicit") }),
        ),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: (cwd) =>
              Effect.sync(() => {
                if (cwd) seenPaths.push(cwd);
                return true;
              }),
            removeWorktree: (path) =>
              Effect.succeed({ _tag: "Removed" as const, path }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
          },
        },
      ),
    );

    expect(result.worktreePath).toBe(
      join(realpathSync("/tmp"), "myapp-explicit"),
    );
    expect(result.sessionName).toMatch(/^myapp-explicit-[0-9a-f]{10}$/);
    expect(result.attempts.remove).toEqual({
      attempted: true,
      ok: true,
      value: {
        _tag: "Removed",
        path: join(realpathSync("/tmp"), "myapp-explicit"),
      },
    });
    expect([...new Set(seenPaths)]).toEqual([
      join(realpathSync("/tmp"), "myapp-explicit"),
    ]);
  });

  test("kill failure is fatal and prevents removal", async () => {
    const removeCalls: string[] = [];

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) => service.close()),
          {
            worktree: {
              ...shutdownWorktreeService,
              isGitRepo: () => Effect.succeed(true),
              removeWorktree: (path) =>
                Effect.sync(() => {
                  removeCalls.push(path);
                  return { _tag: "Removed" as const, path };
                }),
            },
            tmux: {
              ...noopTmuxService,
              resolveSession: (target: WorkspaceSessionTarget) =>
                Effect.succeed(verifiedSession(target)),
              killSession: () =>
                Effect.fail(commandError("tmux_error", "kill boom")),
            },
          },
        ),
      ),
    ).rejects.toThrow("kill boom");
    expect(removeCalls).toEqual([]);
  });

  test("returns a structured blocked-by-changes result", async () => {
    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.close()),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
            removeWorktree: (path) =>
              Effect.succeed({ _tag: "BlockedByChanges" as const, path }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
          },
        },
      ),
    );

    expect(result.status).toBe("blocked_by_changes");
    expect(result.attempts.remove).toEqual({
      attempted: true,
      ok: true,
      value: {
        _tag: "BlockedByChanges",
        path: join(realpathSync("/tmp"), "myapp-feature"),
      },
    });
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);
  });

  test("passes force to worktree removal", async () => {
    const forceArgs: Array<boolean | undefined> = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => service.close({ force: true })),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
            removeWorktree: (path, force) =>
              Effect.sync(() => {
                forceArgs.push(force);
                return { _tag: "Removed" as const, path };
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
          },
        },
      ),
    );

    expect(result.status).toBe("removed");
    expect(forceArgs).toEqual([true]);
  });

  test("passes explicit cwd to worktree removal", async () => {
    const removeCalls: Array<{
      path: string;
      force?: boolean;
      cwd?: string;
    }> = [];

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.close({
            path: join(realpathSync("/tmp"), "myapp-feature"),
            cwd: "/repos/myapp",
          }),
        ),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
            removeWorktree: (path, force, cwd) =>
              Effect.sync(() => {
                removeCalls.push({ path, force, cwd });
                return { _tag: "Removed" as const, path };
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
          },
        },
      ),
    );

    expect(result.status).toBe("removed");
    expect(removeCalls).toEqual([
      {
        path: join(realpathSync("/tmp"), "myapp-feature"),
        force: false,
        cwd: "/repos/myapp",
      },
    ]);
  });
});

describe("WorkspaceService reporter", () => {
  let repoDir: string;

  beforeEach(async () => {
    repoDir = await mkdtemp(join(tmpdir(), "wct-workspace-reporter-repo-"));
    await writeConfig(repoDir);
  });

  afterEach(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  test("emits typed events in order and swallows reporter failures", async () => {
    const events: WorkspaceReporterEvent[] = [];
    const reporter = {
      event: (event: WorkspaceReporterEvent) =>
        Effect.sync(() => {
          events.push(event);
          if (event._tag === "TargetResolved") {
            throw new Error("reporter failed");
          }
        }),
    };

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.down({
              path: join(realpathSync("/tmp"), "myapp-feature"),
              reporter,
            }),
          ),
          {
            worktree: {
              ...shutdownWorktreeService,
              isGitRepo: () => Effect.succeed(true),
            },
            tmux: {
              ...noopTmuxService,
              resolveSession: () => Effect.succeed(null),
            },
          },
        ),
      ),
    ).resolves.toMatchObject({ status: "absent" });

    expect(events).toEqual([
      {
        operation: "down",
        _tag: "PhaseStarted",
        phase: { _tag: "Preparing" },
      },
      {
        operation: "down",
        _tag: "TargetResolved",
        worktreePath: join(realpathSync("/tmp"), "myapp-feature"),
      },
      {
        operation: "down",
        _tag: "SessionAbsent",
        sessionName: expect.stringMatching(/^myapp-feature-[0-9a-f]{10}$/),
      },
    ]);
    expect(JSON.parse(JSON.stringify(events))).toEqual(events);
  });

  test("swallows reporters that throw before returning an Effect", async () => {
    const reporter = {
      event: (_event: WorkspaceReporterEvent) => {
        throw new Error("reporter construction failed");
      },
    };

    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.down({
              path: join(realpathSync("/tmp"), "myapp-feature"),
              reporter,
            }),
          ),
          {
            worktree: {
              ...shutdownWorktreeService,
              isGitRepo: () => Effect.succeed(true),
            },
            tmux: {
              ...noopTmuxService,
              resolveSession: () => Effect.succeed(null),
            },
          },
        ),
      ),
    ).resolves.toMatchObject({ status: "absent" });
  });
});

test("liveWorkspaceService exposes public lifecycle operations", () => {
  expect(typeof liveWorkspaceService.open).toBe("function");
  expect(typeof liveWorkspaceService.up).toBe("function");
  expect(typeof liveWorkspaceService.down).toBe("function");
  expect(typeof liveWorkspaceService.close).toBe("function");
  expect(typeof liveWorkspaceService.retryCloseRemoval).toBe("function");
});

describe("WorkspaceService semantic phases", () => {
  let parentDir: string;
  let repoDir: string;
  let worktreeRoot: string;

  beforeEach(async () => {
    parentDir = realpathSync(
      await mkdtemp(join(tmpdir(), "wct-workspace-phase-")),
    );
    repoDir = join(parentDir, "repo");
    worktreeRoot = join(parentDir, "worktrees");
    await mkdir(repoDir, { recursive: true });
    await prepareCopyRepo(repoDir);
    await mkdir(worktreeRoot, { recursive: true });
    await writeConfig(repoDir);
  });

  afterEach(async () => {
    await rm(parentDir, { recursive: true, force: true });
  });

  function recordingReporter(events: WorkspaceReporterEvent[]) {
    return {
      event: (event: WorkspaceReporterEvent) =>
        Effect.sync(() => {
          events.push(event);
        }),
    };
  }

  function phasesOf(events: WorkspaceReporterEvent[]): WorkspacePhase[] {
    return events.flatMap((event) =>
      event._tag === "PhaseStarted" ? [event.phase] : [],
    );
  }

  function openWorktreeService(
    overrides: Partial<WorktreeService> = {},
  ): WorktreeService {
    return {
      ...liveWorktreeService,
      isGitRepo: () => Effect.succeed(true),
      getMainRepoPath: () => Effect.succeed(repoDir),
      fetchRemotes: () => Effect.void,
      branchExists: () => Effect.succeed(true),
      createWorktree: (path) =>
        Effect.succeed({ _tag: "Created" as const, path }),
      ...overrides,
    };
  }

  test("open preserves caller settings through captured workspace and setup services", async () => {
    await writeConfig(
      repoDir,
      `copy: []
setup:
  - name: bootstrap
    command: "true"
`,
    );
    const workspace = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) => Effect.succeed(service)),
        {
          json: false,
          worktree: openWorktreeService(),
          setup: {
            runSetupCommands: () =>
              Effect.gen(function* () {
                const json = Option.getOrElse(
                  yield* Effect.serviceOption(JsonFlag),
                  () => false,
                );
                return [
                  { _tag: "Succeeded" as const, name: json ? "json" : "human" },
                ];
              }),
          },
        },
      ),
    );
    const open = workspace.open({ branch: "caller-settings", cwd: repoDir });

    for (const json of [true, false]) {
      const result = await runBunPromise(
        open.pipe(Effect.provideService(JsonFlag, json)),
      );
      expect(result.attempts.setup).toEqual({
        attempted: true,
        ok: true,
        value: [{ _tag: "Succeeded", name: json ? "json" : "human" }],
      });
    }
  });

  test.each(["open", "up"] as const)(
    "%s preserves tmux attempts, reporter order, and startup arguments",
    async (operation) => {
      await writeConfig(
        repoDir,
        `work_dir: "app"
setup:
  - name: bootstrap
    command: "true"
profiles:
  dev:
    tmux:
      windows:
        - name: dev
`,
      );
      const branch = "feature";
      const worktreePath = join(worktreeRoot, "myapp-feature");
      await mkdir(join(worktreePath, "app"), { recursive: true });
      const worktree = openWorktreeService({
        getWorktreeRoot: () => Effect.succeed(worktreePath),
        getCurrentBranch: () => Effect.succeed(branch),
      });
      for (const outcome of [
        "Created",
        "AlreadyExists",
        "failed",
        "unconfigured",
      ] as const) {
        if (outcome === "unconfigured") {
          await Bun.write(
            join(repoDir, ".wct.yaml"),
            `version: 1
worktree_dir: "../worktrees"
project_name: "myapp"
`,
          );
        }
        const events: WorkspaceReporterEvent[] = [];
        const createSession = vi.fn<TmuxService["createSession"]>(
          (sessionName) => {
            expect(events.slice(-2)).toEqual([
              {
                operation,
                _tag: "PhaseStarted",
                phase: { _tag: "StartingTmuxSession" },
              },
              { operation, _tag: "AttemptStarted", attempt: "tmux" },
            ]);
            if (operation === "open") {
              expect(events).toContainEqual({
                operation,
                _tag: "SetupCommandCompleted",
                result: { _tag: "Succeeded", name: "bootstrap" },
              });
            } else {
              expect(
                events.some(
                  (event) =>
                    event._tag === "AttemptStarted" &&
                    event.attempt === "setup",
                ),
              ).toBe(false);
            }
            return outcome === "failed"
              ? Effect.fail(commandError("tmux_error", "startup failed"))
              : Effect.succeed({
                  _tag:
                    outcome === "AlreadyExists" ? "AlreadyExists" : "Created",
                  sessionName,
                });
          },
        );
        const reporter = recordingReporter(events);
        const profile = outcome === "unconfigured" ? undefined : "dev";
        const start: Effect.Effect<
          WorkspaceOpenResult | WorkspaceUpResult,
          WctCommandError,
          WorkspaceService
        > =
          operation === "open"
            ? WorkspaceService.use((service) =>
                service.open({ branch, cwd: repoDir, profile, reporter }),
              )
            : WorkspaceService.use((service) =>
                service.up({ path: worktreePath, profile, reporter }),
              );
        const result = await runBunPromise(
          withTestServices(start, {
            worktree,
            tmux: { ...noopTmuxService, createSession },
          }),
        );
        if (outcome === "unconfigured") {
          expect(createSession).not.toHaveBeenCalled();
          expect(result.attempts.tmux).toEqual({
            attempted: false,
            reason: "tmux_not_configured",
          });
          expect(
            events.some(
              (event) =>
                event._tag === "PhaseStarted" &&
                event.phase._tag === "StartingTmuxSession",
            ),
          ).toBe(false);
          expect(
            events.some(
              (event) =>
                event._tag === "AttemptStarted" && event.attempt === "tmux",
            ),
          ).toBe(false);
          expect(result.warnings).toEqual([]);
        } else {
          expect(createSession).toHaveBeenCalledExactlyOnceWith(
            expect.stringMatching(/^myapp-feature-[0-9a-f]{10}$/),
            join(worktreePath, "app"),
            { windows: [{ name: "dev" }] },
            result.env,
          );
          expect(result.env).toMatchObject({
            WCT_BRANCH: branch,
            WCT_MAIN_DIR: repoDir,
            WCT_WORK_DIR: join(worktreePath, "app"),
          });
          expect(events.at(-1)).toEqual({
            operation,
            _tag: "AttemptStarted",
            attempt: "tmux",
          });
          if (outcome === "failed") {
            const error = { code: "tmux_error", message: "startup failed" };
            expect(result.attempts.tmux).toEqual({
              attempted: true,
              ok: false,
              error,
            });
            expect(result.warnings).toEqual([
              { _tag: "TmuxStartFailed", operation, error },
            ]);
          } else {
            expect(result.attempts.tmux).toEqual({
              attempted: true,
              ok: true,
              value: {
                _tag: outcome,
                sessionName: expect.stringMatching(
                  /^myapp-feature-[0-9a-f]{10}$/,
                ),
              },
            });
            expect(result.warnings).toEqual([]);
          }
        }
      }
    },
  );

  test.each(["command", "service"] as const)(
    "open starts tmux after a required setup %s failure and preserves warning order",
    async (failure) => {
      await writeConfig(
        repoDir,
        `copy: []
setup:
  - name: bootstrap
    command: "false"
`,
      );
      const events: WorkspaceReporterEvent[] = [];
      const setupResult: SetupResult = {
        _tag: "Failed",
        name: "bootstrap",
        error: "bootstrap failed",
      };
      const setupError = {
        code: failure === "service" ? "unexpected_error" : "setup_failed",
        message: "bootstrap failed",
      };
      const tmuxError = { code: "tmux_error", message: "startup failed" };
      const result = await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              branch: "setup-failure",
              cwd: repoDir,
              reporter: recordingReporter(events),
            }),
          ),
          {
            worktree: openWorktreeService(),
            setup: {
              runSetupCommands: (_commands, _workingDir, _env, reporter) =>
                Effect.gen(function* () {
                  if (reporter)
                    yield* reporter.commandStarted("bootstrap", 1, 1);
                  if (failure === "service") {
                    return yield* commandError(
                      "unexpected_error",
                      "bootstrap failed",
                    );
                  }
                  if (reporter) yield* reporter.commandCompleted(setupResult);
                  return [setupResult];
                }),
            },
            tmux: {
              ...noopTmuxService,
              createSession: () =>
                Effect.gen(function* () {
                  expect(events.slice(-3)).toEqual([
                    failure === "command"
                      ? {
                          operation: "open",
                          _tag: "SetupCommandCompleted",
                          result: setupResult,
                        }
                      : {
                          operation: "open",
                          _tag: "SetupCommandStarted",
                          name: "bootstrap",
                          current: 1,
                          total: 1,
                        },
                    {
                      operation: "open",
                      _tag: "PhaseStarted",
                      phase: { _tag: "StartingTmuxSession" },
                    },
                    {
                      operation: "open",
                      _tag: "AttemptStarted",
                      attempt: "tmux",
                    },
                  ]);
                  return yield* commandError("tmux_error", "startup failed");
                }),
            },
          },
        ),
      );

      expect(result.attempts.setup).toEqual(
        failure === "command"
          ? { attempted: true, ok: true, value: [setupResult] }
          : { attempted: true, ok: false, error: setupError },
      );
      expect(result.attempts.tmux).toEqual({
        attempted: true,
        ok: false,
        error: tmuxError,
      });
      expect(result.warnings).toEqual([
        {
          _tag: "SetupFailed",
          operation: "open",
          name: failure === "command" ? "bootstrap" : "setup",
          optional: false,
          error: setupError,
        },
        { _tag: "TmuxStartFailed", operation: "open", error: tmuxError },
      ]);
    },
  );

  test("open emits preparing first, then a phase per attempted step in execution order", async () => {
    await writeConfig(
      repoDir,
      `copy:
  - .wct.yaml
  - "**/*.missing"
setup:
  - name: install
    command: "false"
    optional: true
  - name: build
    command: "true"
`,
    );
    const events: WorkspaceReporterEvent[] = [];

    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({
            branch: "phases",
            cwd: repoDir,
            reporter: recordingReporter(events),
          }),
        ),
        { worktree: openWorktreeService() },
      ),
    );

    expect(phasesOf(events)).toEqual([
      { _tag: "Preparing" },
      { _tag: "CreatingWorktree" },
      { _tag: "CopyingFiles" },
      { _tag: "RunningSetup", name: "install" },
      { _tag: "RunningSetup", name: "build" },
      { _tag: "StartingTmuxSession" },
    ]);
    expect(events[0]).toEqual({
      operation: "open",
      _tag: "PhaseStarted",
      phase: { _tag: "Preparing" },
    });
    type SetupProgressEvent =
      | Extract<
          WorkspaceReporterEvent,
          { _tag: "CopyEntrySkipped" | "SetupCommandStarted" }
        >
      | {
          operation: "open";
          _tag: "SetupCommandCompleted";
          result: Pick<SetupResult, "name" | "_tag">;
        };
    const setupProgressEvents = events
      .filter(
        (
          event,
        ): event is Extract<
          WorkspaceReporterEvent,
          {
            _tag:
              | "CopyEntrySkipped"
              | "SetupCommandStarted"
              | "SetupCommandCompleted";
          }
        > =>
          event._tag === "CopyEntrySkipped" ||
          event._tag === "SetupCommandStarted" ||
          event._tag === "SetupCommandCompleted",
      )
      .map<SetupProgressEvent>((event) =>
        event._tag === "SetupCommandCompleted"
          ? {
              ...event,
              result: { name: event.result.name, _tag: event.result._tag },
            }
          : event,
      );

    expect(setupProgressEvents).toEqual([
      {
        operation: "open",
        _tag: "CopyEntrySkipped",
        entry: "**/*.missing",
        reason: "glob_no_matches",
      },
      {
        operation: "open",
        _tag: "SetupCommandStarted",
        name: "install",
        current: 1,
        total: 2,
      },
      {
        operation: "open",
        _tag: "SetupCommandCompleted",
        result: {
          name: "install",
          _tag: "OptionalFailed",
        },
      },
      {
        operation: "open",
        _tag: "SetupCommandStarted",
        name: "build",
        current: 2,
        total: 2,
      },
      {
        operation: "open",
        _tag: "SetupCommandCompleted",
        result: {
          name: "build",
          _tag: "Succeeded",
        },
      },
    ]);

    await Bun.write(
      join(repoDir, ".wct.yaml"),
      `version: 1
worktree_dir: "../worktrees"
project_name: "myapp"
`,
    );
    const bare: WorkspaceReporterEvent[] = [];
    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.open({
            branch: "phases-bare",
            cwd: repoDir,
            reporter: recordingReporter(bare),
          }),
        ),
        { worktree: openWorktreeService() },
      ),
    );

    expect(phasesOf(bare)).toEqual([
      { _tag: "Preparing" },
      { _tag: "CreatingWorktree" },
    ]);
  });

  test("up emits preparing first and a tmux phase only when tmux is configured", async () => {
    const worktree: WorktreeService = {
      ...shutdownWorktreeService,
      isGitRepo: () => Effect.succeed(true),
      getMainRepoPath: () => Effect.succeed(repoDir),
      getCurrentBranch: () => Effect.succeed("feature"),
    };

    const withTmux: WorkspaceReporterEvent[] = [];
    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.up({
            path: join(worktreeRoot, "myapp-feature"),
            reporter: recordingReporter(withTmux),
          }),
        ),
        { worktree },
      ),
    );
    expect(phasesOf(withTmux)).toEqual([
      { _tag: "Preparing" },
      { _tag: "StartingTmuxSession" },
    ]);
    expect(withTmux[0]?._tag).toBe("PhaseStarted");

    await Bun.write(
      join(repoDir, ".wct.yaml"),
      `version: 1
worktree_dir: "../worktrees"
project_name: "myapp"
`,
    );
    const withoutTmux: WorkspaceReporterEvent[] = [];
    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.up({
            path: join(worktreeRoot, "myapp-feature"),
            reporter: recordingReporter(withoutTmux),
          }),
        ),
        { worktree },
      ),
    );
    expect(phasesOf(withoutTmux)).toEqual([{ _tag: "Preparing" }]);
  });

  test("down and close emit the stop phase before killSession, and only when a session exists", async () => {
    const worktree: WorktreeService = {
      ...shutdownWorktreeService,
      getMainRepoPath: () => Effect.succeed(repoDir),
      isGitRepo: () => Effect.succeed(true),
      removeWorktree: (path) =>
        Effect.succeed({ _tag: "Removed" as const, path }),
    };

    const runOperation = async (
      operation: "down" | "close",
      sessionExists: boolean,
      trace: string[],
    ): Promise<void> => {
      const reporter = {
        event: (event: WorkspaceReporterEvent) =>
          Effect.sync(() => {
            if (event._tag === "PhaseStarted") {
              trace.push(`phase:${event.phase._tag}`);
            }
          }),
      };
      const overrides = {
        worktree,
        tmux: {
          ...noopTmuxService,
          resolveSession: (target: WorkspaceSessionTarget) =>
            Effect.succeed(sessionExists ? verifiedSession(target) : null),
          killSession: () =>
            Effect.sync(() => {
              trace.push("call:killSession");
            }),
        },
      };
      if (operation === "down") {
        await runBunPromise(
          withTestServices(
            WorkspaceService.use((service) =>
              service.down({
                path: join(worktreeRoot, "myapp-feature"),
                reporter,
              }),
            ),
            overrides,
          ),
        );
        return;
      }
      await runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.close({
              path: join(worktreeRoot, "myapp-feature"),
              reporter,
            }),
          ),
          overrides,
        ),
      );
    };

    for (const operation of ["down", "close"] as const) {
      const trace: string[] = [];
      await runOperation(operation, true, trace);

      expect(trace[0]).toBe("phase:Preparing");
      const stopPhaseIndex = trace.indexOf("phase:StoppingTmuxSession");
      const killCallIndex = trace.indexOf("call:killSession");
      expect(stopPhaseIndex).toBeGreaterThan(-1);
      expect(killCallIndex).toBeGreaterThan(stopPhaseIndex);

      const absentTrace: string[] = [];
      await runOperation(operation, false, absentTrace);
      expect(absentTrace[0]).toBe("phase:Preparing");
      expect(absentTrace).not.toContain("phase:StoppingTmuxSession");
      expect(absentTrace).not.toContain("call:killSession");
    }
  });

  test("close emits the worktree-removal phase before removeWorktree runs", async () => {
    const trace: string[] = [];
    const reporter = {
      event: (event: WorkspaceReporterEvent) =>
        Effect.sync(() => {
          if (event._tag === "PhaseStarted") {
            trace.push(`phase:${event.phase._tag}`);
          }
        }),
    };

    await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.close({
            path: join(realpathSync("/tmp"), "myapp-feature"),
            reporter,
          }),
        ),
        {
          worktree: {
            ...shutdownWorktreeService,
            isGitRepo: () => Effect.succeed(true),
            removeWorktree: (path) =>
              Effect.sync(() => {
                trace.push("call:removeWorktree");
                return { _tag: "Removed" as const, path };
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: () => Effect.succeed(null),
          },
        },
      ),
    );

    const removePhaseIndex = trace.indexOf("phase:RemovingWorktree");
    const removeCallIndex = trace.indexOf("call:removeWorktree");
    expect(removePhaseIndex).toBeGreaterThan(-1);
    expect(removeCallIndex).toBe(removePhaseIndex + 1);
  });

  test("reporter failures, defects, and synchronous throws cannot fail or change an open", async () => {
    await writeConfig(
      repoDir,
      `copy:
  - .wct.yaml
setup:
  - name: install
    command: "true"
`,
    );

    const runOpen = (
      reporter?: WorkspaceReporter,
      branch = "reporter-isolation",
    ) =>
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.open({
              branch,
              cwd: repoDir,
              ...(reporter ? { reporter } : {}),
            }),
          ),
          { worktree: openWorktreeService() },
        ),
      );

    const baseline = await runOpen(undefined, "reporter-baseline");

    const failing = await runOpen({
      event: () =>
        Effect.fail(commandError("unexpected_error", "reporter failed")),
    });
    const defective = await runOpen(
      { event: () => Effect.die(new Error("reporter defect")) },
      "reporter-defect",
    );
    const throwing = await runOpen(
      {
        event: () => {
          throw new Error("reporter construction failed");
        },
      },
      "reporter-throwing",
    );
    const mixed = await runOpen(
      {
        event: () =>
          Effect.failCause(
            Cause.combine(
              Cause.fail(commandError("unexpected_error", "reporter failed")),
              Cause.die(new Error("reporter defect")),
            ),
          ),
      },
      "reporter-mixed",
    );

    for (const result of [failing, defective, throwing, mixed]) {
      expect(result.operation).toBe("open");
      expect(result.warnings).toEqual(baseline.warnings);
      expect(result.attempts.copy.attempted).toBe(
        baseline.attempts.copy.attempted,
      );
      expect(result.attempts.setup).toEqual(baseline.attempts.setup);
      expect(result.attempts.tmux.attempted).toBe(
        baseline.attempts.tmux.attempted,
      );
    }
  });
});

describe("WorkspaceService against a real repository", () => {
  let root: string;
  let repo: string;
  let worktreePath: string;

  function git(args: string[], cwd = repo) {
    const result = Bun.spawnSync(["git", ...args], {
      cwd,
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter(
            ([key]) => !key.startsWith("GIT_"),
          ),
        ),
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_SYSTEM: "/dev/null",
      },
    });
    expect(result.exitCode, result.stderr.toString()).toBe(0);
    return result.stdout.toString();
  }

  beforeEach(async () => {
    root = realpathSync(await mkdtemp(join(tmpdir(), "wct-real-close-")));
    repo = join(root, "repo");
    worktreePath = join(root, "checkout");
    await mkdir(repo);
    await mkdir(join(root, "home"));
    vi.stubEnv("HOME", join(root, "home"));
    git(["init", "-b", "main"]);
    await Bun.write(join(repo, ".wct.yaml"), "version: 1\n");
    git(["add", ".wct.yaml"]);
    git([
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "initial",
    ]);
    git(["worktree", "add", "-b", "feature", worktreePath]);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function captureConfirmation() {
    return runBunPromise(
      withTestServices(
        Effect.gen(function* () {
          const evidence = yield* inspectWorkspaceTarget(worktreePath, repo);
          return captureWorkspaceConfirmation(
            evidence.target,
            evidence.session,
          );
        }),
      ),
    );
  }

  function closeWith(confirmation: WorkspaceConfirmation, force = false) {
    return runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.close({
            path: worktreePath,
            cwd: repo,
            confirmation,
            ...(force ? { force: true } : {}),
          }),
        ),
      ),
    );
  }

  test.each([true, false])(
    "rechecks registration before shutdown with session present=%s",
    async (present) => {
      await writeConfig(
        repo,
        'down:\n  - name: cleanup\n    command: "touch removed"\n',
      );
      const killSession = vi.fn(() => Effect.void);
      let id = RegistrationId("original");
      const down = runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.down({
              path: worktreePath,
              projectRegistration: { repoPath: repo, id },
              reporter: {
                event: (event) =>
                  Effect.sync(() => {
                    if (event._tag === "TargetResolved")
                      id = RegistrationId("replacement");
                  }),
              },
            }),
          ),
          {
            registry: {
              ...liveRegistryService,
              findByPath: (repo_path) =>
                Effect.succeed({
                  repo_path,
                  id,
                  project: "myapp",
                  created_at: 0,
                }),
            },
            tmux: {
              ...noopTmuxService,
              resolveSession: (target) =>
                Effect.succeed(present ? verifiedSession(target) : null),
              killSession,
            },
          },
        ),
      );
      await expect(down).rejects.toMatchObject({ code: "registry_error" });
      expect(killSession).not.toHaveBeenCalled();
      expect(await Bun.file(join(worktreePath, "removed")).exists()).toBe(
        false,
      );
    },
  );

  test.each([true, false])(
    "Up rejects a branch switch during preparation with tmux configured=%s",
    async (configured) => {
      if (configured) await writeConfig(repo);
      const createSession = vi.fn(noopTmuxService.createSession);
      await expect(
        runBunPromise(
          withTestServices(
            WorkspaceService.use((service) =>
              service.up({
                path: worktreePath,
                reporter: {
                  event: (event) =>
                    Effect.sync(() => {
                      if (event._tag === "TargetResolved")
                        git(["switch", "-c", "replacement"], worktreePath);
                    }),
                },
              }),
            ),
            { tmux: { ...noopTmuxService, createSession } },
          ),
        ),
      ).rejects.toMatchObject({ code: "worktree_error" });
      expect(git(["branch", "--show-current"], worktreePath).trim()).toBe(
        "replacement",
      );
      expect(createSession).not.toHaveBeenCalled();
    },
  );

  test("Down rejects a session created after confirmation", async () => {
    const confirmation = await captureConfirmation();
    const killSession = vi.fn(() => Effect.void);
    await expect(
      runBunPromise(
        withTestServices(
          WorkspaceService.use((service) =>
            service.down({
              path: worktreePath,
              confirmation,
            }),
          ),
          {
            tmux: {
              ...noopTmuxService,
              resolveSession: (target) =>
                Effect.succeed(verifiedSession(target)),
              killSession,
            },
          },
        ),
      ),
    ).rejects.toMatchObject({ code: "worktree_error" });
    expect(killSession).not.toHaveBeenCalled();
  });

  test("closes the Workspace when the confirmed target is unchanged", async () => {
    const confirmation = await captureConfirmation();

    const result = await closeWith(confirmation);

    expect(result.status).toBe("removed");
    expect(await Bun.file(join(worktreePath, ".git")).exists()).toBe(false);
  });

  test("rejects a confirmation after the project configuration changes", async () => {
    const confirmation = await captureConfirmation();
    await Bun.write(
      join(repo, ".wct.yaml"),
      "version: 1\nproject_name: other\n",
    );

    await expect(closeWith(confirmation)).rejects.toMatchObject({
      code: "worktree_error",
      message: expect.stringContaining(
        "Confirmed Workspace target, session or configuration changed; confirm the action again",
      ),
    });
    expect(await Bun.file(join(worktreePath, ".git")).exists()).toBe(true);
  });

  test("rejects a confirmation after the checked-out branch changes", async () => {
    const confirmation = await captureConfirmation();
    git(["switch", "-c", "replacement"], worktreePath);

    await expect(closeWith(confirmation)).rejects.toMatchObject({
      code: "worktree_error",
    });
    expect(await Bun.file(join(worktreePath, ".git")).exists()).toBe(true);
  });

  // Only the detached shutdown runner retries with force; an inline close
  // returns the block so its caller can prompt or retry.
  test("an inline close returns a dirty worktree's block despite retryWithForce", async () => {
    await Bun.write(join(worktreePath, "scratch.txt"), "uncommitted\n");

    const result = await runBunPromise(
      withTestServices(
        WorkspaceService.use((service) =>
          service.close({
            path: worktreePath,
            cwd: repo,
            retryWithForce: true,
          }),
        ),
      ),
    );

    expect(result.status).toBe("blocked_by_changes");
    expect(await Bun.file(join(worktreePath, "scratch.txt")).exists()).toBe(
      true,
    );
  });

  test("the shutdown runner's retryWithForce removes a dirty worktree without a prompt", async () => {
    await Bun.write(join(worktreePath, "scratch.txt"), "uncommitted\n");

    const targetEvidence = await runBunPromise(
      withTestServices(inspectWorkspaceTarget(worktreePath, repo)),
    );
    const without = await runBunPromise(
      withTestServices(
        executeWorkspaceShutdown({
          operation: "close",
          targetEvidence,
          cwd: repo,
        }),
      ),
    );
    expect(without.operation === "close" && without.status).toBe(
      "blocked_by_changes",
    );

    const result = await runBunPromise(
      withTestServices(
        executeWorkspaceShutdown({
          operation: "close",
          targetEvidence,
          cwd: repo,
          retryWithForce: true,
        }),
      ),
    );

    expect(result.operation === "close" && result.status).toBe("removed");
    expect(await Bun.file(join(worktreePath, "scratch.txt")).exists()).toBe(
      false,
    );
  });
});
