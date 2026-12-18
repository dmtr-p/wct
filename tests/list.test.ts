import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { $ } from "bun";
import { Effect } from "effect";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { JsonFlag } from "../src/cli/json-flag";
import { listCommand } from "../src/commands/list";
import { runBunPromise } from "../src/effect/runtime";
import {
  formatSync,
  liveWorktreeService,
  makeWorktreeService,
  WorktreeService,
} from "../src/services/worktree-service";
import {
  noopTmuxService,
  verifiedSession,
  withTestServices,
} from "./helpers/services";

async function runCommand(options?: { short?: boolean }) {
  await runBunPromise(withTestServices(listCommand(options)));
}

function getChangedFilesCount(
  worktreePath: string,
  options?: { logWarnings?: boolean },
) {
  return withTestServices(
    WorktreeService.use((service) =>
      service.getChangedFileCount(worktreePath, options),
    ),
  );
}

function getAheadBehind(
  worktreePath: string,
  defaultBranch: string,
  options?: { logWarnings?: boolean },
) {
  return withTestServices(
    WorktreeService.use((service) =>
      service.getAheadBehind(worktreePath, defaultBranch, options),
    ),
  );
}

function getBranchRefs(repoPath: string) {
  return withTestServices(
    WorktreeService.use((service) => service.getBranchRefs(repoPath)),
  );
}

describe("getChangedFilesCount", { concurrent: false }, () => {
  let repoDir: string;

  beforeAll(async () => {
    repoDir = await realpath(
      await mkdtemp(join(tmpdir(), "wct-status-changes-")),
    );
    await $`git init -b main`.quiet().cwd(repoDir);
    await $`git config user.email "test@test.com"`.quiet().cwd(repoDir);
    await $`git config user.name "Test"`.quiet().cwd(repoDir);
    await $`git config commit.gpgSign false`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "initial commit"`.quiet().cwd(repoDir);
  });

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  test("returns 0 for clean worktree", async () => {
    const count = await runBunPromise(getChangedFilesCount(repoDir));
    expect(count).toBe(0);
  });

  test("counts uncommitted files", async () => {
    await $`echo "hello" > file1.txt`.quiet().cwd(repoDir);
    await $`echo "world" > file2.txt`.quiet().cwd(repoDir);

    const count = await runBunPromise(getChangedFilesCount(repoDir));
    expect(count).toBe(2);

    await $`rm file1.txt file2.txt`.quiet().cwd(repoDir);
  });

  test("counts staged and unstaged files", async () => {
    await $`echo "staged" > staged.txt`.quiet().cwd(repoDir);
    await $`git add staged.txt`.quiet().cwd(repoDir);
    await $`echo "unstaged" > unstaged.txt`.quiet().cwd(repoDir);

    const count = await runBunPromise(getChangedFilesCount(repoDir));
    expect(count).toBe(2);

    await $`git reset HEAD staged.txt`.quiet().cwd(repoDir);
    await $`rm staged.txt unstaged.txt`.quiet().cwd(repoDir);
  });

  test("returns 0 for invalid path", async () => {
    const count = await runBunPromise(
      getChangedFilesCount("/nonexistent/path"),
    );
    expect(count).toBe(0);
  });

  test("returns 0 for invalid path without warning output when logWarnings is false", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const count = await runBunPromise(
        getChangedFilesCount("/nonexistent/path", { logWarnings: false }),
      );
      expect(count).toBe(0);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("getAheadBehind", { concurrent: false }, () => {
  let repoDir: string;
  let worktreeDir: string;

  beforeAll(async () => {
    repoDir = await realpath(await mkdtemp(join(tmpdir(), "wct-status-sync-")));
    worktreeDir = await realpath(
      await mkdtemp(join(tmpdir(), "wct-status-wt-")),
    );

    await $`git init -b main`.quiet().cwd(repoDir);
    await $`git config user.email "test@test.com"`.quiet().cwd(repoDir);
    await $`git config user.name "Test"`.quiet().cwd(repoDir);
    await $`git config commit.gpgSign false`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "initial commit"`.quiet().cwd(repoDir);

    const wtPath = join(worktreeDir, "feature-branch");
    await $`git worktree add -b feature-branch ${wtPath}`.quiet().cwd(repoDir);

    await $`git commit --allow-empty -m "main commit 1"`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "main commit 2"`.quiet().cwd(repoDir);

    await $`git commit --allow-empty -m "feature commit 1"`.quiet().cwd(wtPath);
  });

  afterAll(async () => {
    await $`git worktree remove --force ${join(worktreeDir, "feature-branch")}`
      .quiet()
      .cwd(repoDir)
      .nothrow();
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreeDir, { recursive: true, force: true });
  });

  test("counts commits ahead and behind default branch", async () => {
    const wtPath = join(worktreeDir, "feature-branch");
    const status = await runBunPromise(getAheadBehind(wtPath, "main"));
    expect(status).not.toBeNull();
    if (!status) {
      throw new Error("expected sync status");
    }
    const { ahead, behind } = status;
    expect(ahead).toBe(1);
    expect(behind).toBe(2);
  });

  test("returns zeros for main branch itself", async () => {
    const status = await runBunPromise(getAheadBehind(repoDir, "main"));
    expect(status).not.toBeNull();
    if (!status) {
      throw new Error("expected sync status");
    }
    const { ahead, behind } = status;
    expect(ahead).toBe(0);
    expect(behind).toBe(0);
  });

  test("returns null for invalid path", async () => {
    const status = await runBunPromise(
      getAheadBehind("/nonexistent/path", "main"),
    );
    expect(status).toBeNull();
  });

  test("returns null for invalid path without warning output when logWarnings is false", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});

    try {
      const status = await runBunPromise(
        getAheadBehind("/nonexistent/path", "main", { logWarnings: false }),
      );
      expect(status).toBeNull();
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("getBranchRefs", () => {
  let repoDir: string;

  beforeAll(async () => {
    repoDir = await realpath(
      await mkdtemp(join(tmpdir(), "wct-status-default-")),
    );
    await $`git init -b main`.quiet().cwd(repoDir);
    await $`git config user.email "test@test.com"`.quiet().cwd(repoDir);
    await $`git config user.name "Test"`.quiet().cwd(repoDir);
    await $`git config commit.gpgSign false`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "initial commit"`.quiet().cwd(repoDir);
  });

  afterAll(async () => {
    await rm(repoDir, { recursive: true, force: true });
  });

  test("detects main branch via fallback", async () => {
    const branch = await runBunPromise(getBranchRefs(repoDir));
    expect(branch).toEqual({ syncRef: "main" });
  });

  test("only origin HEAD identifies the default branch for PR matching", async () => {
    await $`git update-ref refs/remotes/origin/main HEAD`.quiet().cwd(repoDir);
    try {
      expect(await runBunPromise(getBranchRefs(repoDir))).toEqual({
        syncRef: "origin/main",
      });
      await $`git update-ref refs/remotes/origin/trunk HEAD`
        .quiet()
        .cwd(repoDir);
      await $`git branch origin/trunk HEAD`.quiet().cwd(repoDir);
      await $`git symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/trunk`
        .quiet()
        .cwd(repoDir);
      expect(await runBunPromise(getBranchRefs(repoDir))).toEqual({
        syncRef: "refs/remotes/origin/trunk",
        defaultBranch: "trunk",
      });
    } finally {
      await $`git update-ref -d refs/heads/origin/trunk`.quiet().cwd(repoDir);
      await $`git update-ref --no-deref -d refs/remotes/origin/HEAD`
        .quiet()
        .cwd(repoDir);
      await $`git update-ref -d refs/remotes/origin/main`.quiet().cwd(repoDir);
      await $`git update-ref -d refs/remotes/origin/trunk`.quiet().cwd(repoDir);
    }
  });

  test("detects master branch via fallback", async () => {
    const masterRepoDir = await realpath(
      await mkdtemp(join(tmpdir(), "wct-status-master-")),
    );
    await $`git init -b master`.quiet().cwd(masterRepoDir);
    await $`git config user.email "test@test.com"`.quiet().cwd(masterRepoDir);
    await $`git config user.name "Test"`.quiet().cwd(masterRepoDir);
    await $`git config commit.gpgSign false`.quiet().cwd(masterRepoDir);
    await $`git commit --allow-empty -m "initial commit"`
      .quiet()
      .cwd(masterRepoDir);

    const branch = await runBunPromise(getBranchRefs(masterRepoDir));
    expect(branch).toEqual({ syncRef: "master" });

    await rm(masterRepoDir, { recursive: true, force: true });
  });

  test("returns null when no default branch candidate is available", async () => {
    const trunkRepoDir = await realpath(
      await mkdtemp(join(tmpdir(), "wct-status-trunk-")),
    );
    await $`git init -b trunk`.quiet().cwd(trunkRepoDir);
    await $`git config user.email "test@test.com"`.quiet().cwd(trunkRepoDir);
    await $`git config user.name "Test"`.quiet().cwd(trunkRepoDir);
    await $`git config commit.gpgSign false`.quiet().cwd(trunkRepoDir);
    await $`git commit --allow-empty -m "initial commit"`
      .quiet()
      .cwd(trunkRepoDir);

    const branch = await runBunPromise(getBranchRefs(trunkRepoDir));
    expect(branch).toEqual({ syncRef: null });

    await rm(trunkRepoDir, { recursive: true, force: true });
  });
});

describe("formatSync", () => {
  test("shows unknown when default branch could not be determined", () => {
    expect(formatSync(null)).toBe("?");
  });
});

// eslint-disable-next-line no-control-regex -- ANSI escape codes are control characters by definition
const ANSI_RE = /\x1b\[[0-9;]*m/g;
function stripAnsi(str: string): string {
  return str.replace(ANSI_RE, "");
}

describe("listCommand integration", { concurrent: false }, () => {
  let repoDir: string;
  let worktreeDir: string;
  const originalDir = process.cwd();

  beforeAll(async () => {
    repoDir = await realpath(await mkdtemp(join(tmpdir(), "wct-status-int-")));
    worktreeDir = await realpath(
      await mkdtemp(join(tmpdir(), "wct-status-int-wt-")),
    );

    await $`git init -b main`.quiet().cwd(repoDir);
    await $`git config user.email "test@test.com"`.quiet().cwd(repoDir);
    await $`git config user.name "Test"`.quiet().cwd(repoDir);
    await $`git config commit.gpgSign false`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "initial commit"`.quiet().cwd(repoDir);

    const wtPath = join(worktreeDir, "feature-test");
    await $`git worktree add -b feature-test ${wtPath}`.quiet().cwd(repoDir);

    await $`git commit --allow-empty -m "main advance 1"`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "main advance 2"`.quiet().cwd(repoDir);
    await $`git commit --allow-empty -m "main advance 3"`.quiet().cwd(repoDir);

    await $`echo "staged content" > staged.txt`.quiet().cwd(wtPath);
    await $`git add staged.txt`.quiet().cwd(wtPath);
    await $`echo "unstaged content" > unstaged.txt`.quiet().cwd(wtPath);
  });

  afterAll(async () => {
    process.chdir(originalDir);
    await $`git worktree remove --force ${join(worktreeDir, "feature-test")}`
      .quiet()
      .cwd(repoDir)
      .nothrow();
    await rm(repoDir, { recursive: true, force: true });
    await rm(worktreeDir, { recursive: true, force: true });
  });

  test("prints header and worktree rows with correct data", async () => {
    process.chdir(repoDir);
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await expect(runCommand()).resolves.toBeUndefined();
      expect(lines.length).toBeGreaterThanOrEqual(2);

      const header = stripAnsi(lines[0] ?? "");
      expect(header).toContain("BRANCH");
      expect(header).toContain("PATH");
      expect(header).toContain("TMUX");
      expect(header).toContain("CHANGES");
      expect(header).toContain("SYNC");

      const dataLines = lines.slice(1).map(stripAnsi);
      const featureRow = dataLines.find((l) => l.includes("feature-test"));
      expect(featureRow).toBeDefined();
      expect(featureRow).toContain("2 files");
      expect(featureRow).toContain("\u21933");
    } finally {
      spy.mockRestore();
      process.chdir(originalDir);
    }
  });

  test("short mode prints only branch names", async () => {
    process.chdir(repoDir);
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await expect(runCommand({ short: true })).resolves.toBeUndefined();
      expect(lines.some((l) => l.includes("BRANCH"))).toBe(false);
      expect(lines.some((l) => l.includes("main"))).toBe(true);
      expect(lines.some((l) => l.includes("feature-test"))).toBe(true);
    } finally {
      spy.mockRestore();
      process.chdir(originalDir);
    }
  });

  test("--json outputs structured JSON envelope", async () => {
    process.chdir(repoDir);
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await runBunPromise(
        withTestServices(
          Effect.provideService(listCommand({ short: false }), JsonFlag, true),
        ),
      );
      expect(lines).toHaveLength(1);
      const [jsonLine] = lines;
      expect(jsonLine).toBeDefined();
      const output = JSON.parse(jsonLine ?? "");
      expect(output.ok).toBe(true);
      expect(Array.isArray(output.data)).toBe(true);

      const featureEntry = output.data.find(
        (e: { branch: string }) => e.branch === "feature-test",
      );
      expect(featureEntry).toBeDefined();
      expect(featureEntry.path).toBeDefined();
      expect(typeof featureEntry.changes).toBe("number");
      expect(featureEntry.changes).toBe(2);
      expect(featureEntry.sync).toEqual({ ahead: 0, behind: 3 });
      expect(featureEntry.tmux).toBeNull();
    } finally {
      spy.mockRestore();
      process.chdir(originalDir);
    }
  });

  test.each([false, true])(
    "reports fake attached sessions (JSON: %s)",
    async (json) => {
      process.chdir(repoDir);
      const sessionName = basename(join(worktreeDir, "feature-test"));
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((message) => {
        lines.push(String(message));
      });
      try {
        await runBunPromise(
          withTestServices(listCommand(), {
            json,
            tmux: {
              ...noopTmuxService,
              listSessions: Effect.succeed([
                {
                  ...verifiedSession({
                    mainRepoPath: repoDir,
                    branch: "feature-test",
                    worktreePath: join(worktreeDir, "feature-test"),
                  }),
                  attached: true,
                },
              ]),
            },
          }),
        );
        if (json) {
          const output = JSON.parse(lines[0] ?? "");
          expect(
            output.data.find(
              (row: { branch: string }) => row.branch === "feature-test",
            ).tmux,
          ).toEqual({
            session: sessionName,
            attached: true,
          });
        } else {
          const row = lines
            .map(stripAnsi)
            .find((line) => line.includes("feature-test"));
          expect(row).toContain(`* ${sessionName}`);
        }
      } finally {
        spy.mockRestore();
        process.chdir(originalDir);
      }
    },
  );

  test("--json outputs exact empty success envelope when no non-bare worktrees exist", async () => {
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await runBunPromise(
        withTestServices(
          Effect.provideServiceEffect(
            Effect.provideService(
              listCommand({ short: false }),
              JsonFlag,
              true,
            ),
            WorktreeService,
            makeWorktreeService({
              ...liveWorktreeService,
              listWorktrees: () =>
                Effect.succeed([
                  {
                    path: "/tmp/bare.git",
                    branch: "bare",
                    commit: "deadbeef",
                    isBare: true,
                  },
                ]),
            }),
          ),
        ),
      );
      expect(lines).toHaveLength(1);
      const [jsonLine] = lines;
      expect(jsonLine).toBeDefined();
      expect(JSON.parse(jsonLine ?? "")).toEqual({ ok: true, data: [] });
    } finally {
      spy.mockRestore();
    }
  });

  test("--json takes precedence over short output", async () => {
    process.chdir(repoDir);
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await runBunPromise(
        withTestServices(
          Effect.provideService(listCommand({ short: true }), JsonFlag, true),
        ),
      );
      expect(lines).toHaveLength(1);
      const [jsonLine] = lines;
      expect(jsonLine).toBeDefined();
      const output = JSON.parse(jsonLine ?? "");
      expect(output.ok).toBe(true);
      expect(Array.isArray(output.data)).toBe(true);
      expect(
        output.data.some((e: { branch: string }) => e.branch === "main"),
      ).toBe(true);
      expect(
        output.data.some(
          (e: { branch: string }) => e.branch === "feature-test",
        ),
      ).toBe(true);
    } finally {
      spy.mockRestore();
      process.chdir(originalDir);
    }
  });

  test("--json suppresses recoverable worktree status warnings", async () => {
    process.chdir(repoDir);
    const lines: string[] = [];
    const consoleSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await runBunPromise(
        withTestServices(
          Effect.provideServiceEffect(
            Effect.provideService(
              listCommand({ short: false }),
              JsonFlag,
              true,
            ),
            WorktreeService,
            makeWorktreeService({
              ...liveWorktreeService,
              getChangedFileCount: (worktreePath, options) => {
                if (worktreePath.includes("feature-test")) {
                  if (options?.logWarnings === false) {
                    return Effect.succeed(0);
                  }
                  throw new Error(
                    "expected logWarnings to be false in json mode",
                  );
                }
                return liveWorktreeService.getChangedFileCount(
                  worktreePath,
                  options,
                );
              },
            }),
          ),
        ),
      );
      expect(lines).toHaveLength(1);
      const [jsonLine] = lines;
      expect(jsonLine).toBeDefined();
      expect(() => JSON.parse(jsonLine ?? "")).not.toThrow();
      expect(stripAnsi(jsonLine ?? "")).not.toContain("warn ");
    } finally {
      consoleSpy.mockRestore();
      process.chdir(originalDir);
    }
  });

  test("shows main worktree when no secondary worktrees exist", async () => {
    const emptyRepo = await realpath(
      await mkdtemp(join(tmpdir(), "wct-list-single-")),
    );
    await $`git init -b main`.quiet().cwd(emptyRepo);
    await $`git config user.email "test@test.com"`.quiet().cwd(emptyRepo);
    await $`git config user.name "Test"`.quiet().cwd(emptyRepo);
    await $`git config commit.gpgSign false`.quiet().cwd(emptyRepo);
    await $`git commit --allow-empty -m "initial"`.quiet().cwd(emptyRepo);

    process.chdir(emptyRepo);
    const lines: string[] = [];
    const spy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        lines.push(String(args[0]));
      });

    try {
      await expect(runCommand()).resolves.toBeUndefined();
      const dataLines = lines.slice(1).map(stripAnsi);
      expect(dataLines.some((l) => l.includes("main"))).toBe(true);
    } finally {
      spy.mockRestore();
      process.chdir(originalDir);
      await rm(emptyRepo, { recursive: true, force: true });
    }
  });
});
