import { describe, expect, test } from "vitest";
import type { WorkspaceUpResult } from "../../src/services/workspace-service";
import {
  resolveSessionsHandoff,
  resolveStartActionMessage,
} from "../../src/tui/session-utils";
import { tmuxClient } from "../helpers/tmux-client";

function workspaceUpResult(
  overrides: Partial<WorkspaceUpResult> = {},
): WorkspaceUpResult {
  return {
    operation: "up",
    worktreePath: "/repo/feat",
    mainRepoPath: "/repo",
    branch: "feat",
    sessionName: "feat",
    projectName: "proj",
    env: {
      WCT_WORKTREE_DIR: "/repo/feat",
      WCT_WORK_DIR: "/repo/feat",
      WCT_MAIN_DIR: "/repo",
      WCT_BRANCH: "feat",
      WCT_PROJECT: "proj",
    },
    warnings: [],
    attempts: {
      tmux: { attempted: false, reason: "tmux_not_configured" },
    },
    ...overrides,
  };
}

describe("resolveStartActionMessage", () => {
  test("returns a tmux failure from WorkspaceService up results", () => {
    const result = workspaceUpResult({
      attempts: {
        tmux: {
          attempted: true,
          ok: false,
          error: {
            code: "tmux_error",
            message: "tmux failed",
          },
        },
      },
    });

    expect(resolveStartActionMessage(result)).toBe("tmux failed");
  });
});

describe("resolveSessionsHandoff", () => {
  test("switches an attached client to a session outside the target set", () => {
    expect(
      resolveSessionsHandoff({
        client: {
          type: "single",
          client: tmuxClient("project-main"),
        },
        targetSessions: ["project-main", "project-feature"],
        sessions: [
          { name: "project-main" },
          { name: "project-feature" },
          { name: "other-project" },
        ],
      }),
    ).toEqual({ type: "switch", sessionName: "other-project" });
  });

  test("detaches when every available session belongs to the project", () => {
    expect(
      resolveSessionsHandoff({
        client: {
          type: "single",
          client: tmuxClient("project-main"),
        },
        targetSessions: ["project-main", "project-feature"],
        sessions: [{ name: "project-main" }, { name: "project-feature" }],
      }),
    ).toEqual({ type: "detach" });
  });
});
