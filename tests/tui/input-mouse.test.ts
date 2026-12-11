import { describe, expect, test } from "vitest";
import {
  RegistrationId,
  worktreeIdentityKey,
} from "../../src/services/identities";
import {
  detectDoubleClick,
  mouseClickTargetId,
  resolveTreeDoubleClickAction,
} from "../../src/tui/input/mouse";
import { workspaceIdentityKey } from "../../src/tui/lifecycle";
import type { RepoInfo } from "../../src/tui/types";
import { prRowMeta } from "../helpers/pr";

describe("double-click actions", () => {
  test("requires two clicks on the same target within the interval", () => {
    const first = detectDoubleClick(null, "wt:alpha/a", 1000);
    expect(first.isDoubleClick).toBe(false);
    expect(detectDoubleClick(first.history, "wt:alpha/a", 1300)).toEqual({
      isDoubleClick: true,
      history: null,
    });
    expect(
      detectDoubleClick(first.history, "wt:alpha/b", 1300).isDoubleClick,
    ).toBe(false);
    expect(
      detectDoubleClick(first.history, "wt:alpha/a", 1500).isDoubleClick,
    ).toBe(false);
  });

  test("treats different wrapped lines of one item as different targets", () => {
    const first = detectDoubleClick(
      null,
      mouseClickTargetId("detail:alpha/pr-1", 4),
      1000,
    );
    expect(
      detectDoubleClick(
        first.history,
        mouseClickTargetId("detail:alpha/pr-1", 5),
        1200,
      ).isDoubleClick,
    ).toBe(false);
  });

  test("toggles worktrees and leaves associated PR expansion to the App", () => {
    const repo = {
      id: RegistrationId("repo-1"),
      repoPath: "/tmp/alpha",
      project: "alpha",
      worktrees: [
        {
          branch: "feature/a",
          path: "/tmp/a",
          isMainWorktree: false,
          changedFiles: 0,
          sync: null,
        },
      ],
      profileNames: [],
    } satisfies RepoInfo;
    const worktree = {
      type: "worktree",
      repoIndex: 0,
      worktreeIndex: 0,
    } as const;
    const key = workspaceIdentityKey(repo.repoPath, "feature/a");
    expect(resolveTreeDoubleClickAction(worktree, [repo], new Set())).toEqual({
      type: "expand-worktree",
      workspaceKey: key,
    });
    expect(
      resolveTreeDoubleClickAction(worktree, [repo], new Set([key])),
    ).toEqual({
      type: "collapse-worktree",
      workspaceKey: key,
    });

    const pr = {
      type: "detail",
      repoIndex: 0,
      worktreeIndex: 0,
      detailKind: "pr",
      label: "PR #1",
      meta: prRowMeta(),
      activation: { type: "open-pr", repoPath: "/repo", number: 1 },
    } as const;
    expect(resolveTreeDoubleClickAction(pr, [repo], new Set())).toEqual({
      type: "noop",
    });
  });

  test("toggles only the targeted detached checkout", () => {
    const repo: RepoInfo = {
      id: RegistrationId("repo-1"),
      repoPath: "/tmp/alpha",
      project: "alpha",
      worktrees: ["/tmp/a", "/tmp/b"].map((path) => ({
        branch: "(detached)",
        path,
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      })),
      profileNames: [],
    };
    const first = { type: "worktree", repoIndex: 0, worktreeIndex: 0 } as const;
    const second = { ...first, worktreeIndex: 1 };
    const firstKey = worktreeIdentityKey(repo.repoPath, "/tmp/a");
    const expanded = new Set([firstKey]);
    expect(resolveTreeDoubleClickAction(first, [repo], expanded)).toEqual({
      type: "collapse-worktree",
      workspaceKey: firstKey,
    });
    expect(resolveTreeDoubleClickAction(second, [repo], expanded)).toEqual({
      type: "expand-worktree",
      workspaceKey: worktreeIdentityKey(repo.repoPath, "/tmp/b"),
    });
  });
});
