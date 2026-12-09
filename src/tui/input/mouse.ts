import type { WorkspaceIdentityKey } from "../../services/identities";
import { worktreeExpansionKey } from "../tree-helpers";
import type { DetailActivation, RepoInfo, TreeItem } from "../types";

/**
 * The header and blank spacer occupy two rows above the tree viewport.
 */
export const HEADER_OFFSET = 2;

export interface MouseClickHistory {
  targetId: string;
  timestamp: number;
}

export const DOUBLE_CLICK_INTERVAL_MS = 400;

export function mouseClickTargetId(itemId: string, rowIndex: number): string {
  return `${itemId}:row:${rowIndex}`;
}

export function detectDoubleClick(
  previous: MouseClickHistory | null,
  targetId: string,
  timestamp: number,
): { isDoubleClick: boolean; history: MouseClickHistory | null } {
  const elapsed = previous ? timestamp - previous.timestamp : -1;
  const isDoubleClick =
    previous?.targetId === targetId &&
    elapsed >= 0 &&
    elapsed <= DOUBLE_CLICK_INTERVAL_MS;
  return {
    isDoubleClick,
    history: isDoubleClick ? null : { targetId, timestamp },
  };
}

export type TreeDoubleClickAction =
  | { type: "noop" }
  | { type: "expand-worktree"; workspaceKey: WorkspaceIdentityKey }
  | {
      type: "collapse-worktree";
      workspaceKey: WorkspaceIdentityKey;
    }
  | { type: "activate-detail"; activation: DetailActivation };

export function resolveTreeDoubleClickAction(
  item: TreeItem,
  repos: RepoInfo[],
  expandedWorkspaceKeys: Set<WorkspaceIdentityKey>,
): TreeDoubleClickAction {
  if (item.type === "worktree") {
    const repo = repos[item.repoIndex];
    const worktree = repo?.worktrees[item.worktreeIndex];
    if (!repo || !worktree) return { type: "noop" };
    const workspaceKey = worktreeExpansionKey(
      repo.repoPath,
      worktree.branch,
      worktree.path,
    );
    return expandedWorkspaceKeys.has(workspaceKey)
      ? {
          type: "collapse-worktree",
          workspaceKey,
        }
      : { type: "expand-worktree", workspaceKey };
  }
  if (item.type === "detail" && item.detailKind === "pane" && item.activation) {
    return { type: "activate-detail", activation: item.activation };
  }
  return { type: "noop" };
}
