import { Effect } from "effect";
import { describe, expect, test } from "vitest";
import { completionCommands } from "../src/cli/command-metadata";
import { switchCommand } from "../src/commands/switch";
import { runBunPromise } from "../src/effect/runtime";
import { commandError } from "../src/errors";
import type { WorkspaceSessionTarget } from "../src/services/session-identity";
import type { TmuxService } from "../src/services/tmux";
import {
  liveWorktreeService,
  type WorktreeServiceImplementation as WorktreeService,
} from "../src/services/worktree-service";
import {
  noopTmuxService,
  verifiedSession,
  withTestServices,
} from "./helpers/services";

async function runCommand(
  branch: string,
  overrides: {
    tmux?: TmuxService;
    worktree?: WorktreeService;
  } = {},
) {
  await runBunPromise(withTestServices(switchCommand(branch), overrides));
}

describe("switchCommand", () => {
  test("extracts basename from full worktree path for session name", async () => {
    const switchCalls: string[] = [];
    const origTmux = process.env.TMUX;
    process.env.TMUX = "/tmp/tmux-1000/default,12345,0";

    try {
      await expect(
        runCommand("feature-auth", {
          worktree: {
            ...liveWorktreeService,
            getMainRepoPath: () => Effect.succeed("/repos/main"),
            isGitRepo: () => Effect.succeed(true),
            findWorktreeByBranch: () =>
              Effect.succeed({
                path: "/some/path/myapp-feature-auth",
                branch: "feature-auth",
                commit: "abc123",
                isBare: false,
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: (target: WorkspaceSessionTarget) =>
              Effect.succeed(verifiedSession(target)),
            switchSession: (name) =>
              Effect.sync(() => {
                switchCalls.push(name);
              }),
          },
        }),
      ).resolves.toBeUndefined();
      expect(switchCalls).toEqual(["$1"]);
    } finally {
      if (origTmux === undefined) {
        delete process.env.TMUX;
      } else {
        process.env.TMUX = origTmux;
      }
    }
  });

  test("fails when attach-session fails outside tmux", async () => {
    const origTmux = process.env.TMUX;
    delete process.env.TMUX;

    try {
      await expect(
        runCommand("feature-auth", {
          worktree: {
            ...liveWorktreeService,
            getMainRepoPath: () => Effect.succeed("/repos/main"),
            isGitRepo: () => Effect.succeed(true),
            findWorktreeByBranch: () =>
              Effect.succeed({
                path: "/some/path/myapp-feature-auth",
                branch: "feature-auth",
                commit: "abc123",
                isBare: false,
              }),
          },
          tmux: {
            ...noopTmuxService,
            resolveSession: (target: WorkspaceSessionTarget) =>
              Effect.succeed(verifiedSession(target)),
            attachSession: () =>
              Effect.fail(commandError("tmux_error", "attach failed")),
          },
        }),
      ).rejects.toThrow("attach failed");
    } finally {
      if (origTmux === undefined) {
        delete process.env.TMUX;
      } else {
        process.env.TMUX = origTmux;
      }
    }
  });
});

describe("switch completion metadata", () => {
  test("has correct name", () => {
    expect(completionCommands.switch.name).toBe("switch");
  });

  test("has sw alias", () => {
    expect(completionCommands.switch.aliases).toContain("sw");
  });

  test("has worktree completionType", () => {
    expect(completionCommands.switch.completionType).toBe("worktree");
  });

  test("requires a branch argument", () => {
    expect(completionCommands.switch.args).toBe("<branch>");
  });
});
