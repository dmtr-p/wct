import type { Key } from "ink";
import type { WorkspaceIdentityKey } from "../../services/identities";
import type { TmuxSessionInfo } from "../hooks/useTmux";
import { isLifecycleActive } from "../lifecycle";
import {
  findOwningWorktreeIndex,
  resolveExpandedRightArrowAction,
  resolveSelectedPane,
  worktreeExpansionKey,
} from "../tree-helpers";
import { Mode, type PaneInfo } from "../types";
import { handleCommonNavigationInput } from "./common-navigation";
import type { NavigateContext } from "./navigate";

export interface ExpandedContext extends NavigateContext {
  panes: Map<string, PaneInfo[]>;
  selectTreeItem: (i: number) => void;
  captureTreeReturnPosition: (slot: "kill") => void;
  zoomPane: (paneId: string) => Promise<boolean>;
  refreshSessions: (signal?: AbortSignal) => Promise<TmuxSessionInfo[]>;
  collapseWorktree: (workspaceKey: WorkspaceIdentityKey) => void;
}

export function handleExpandedInput(
  ctx: ExpandedContext,
  input: string,
  key: Key,
): void {
  if (key.leftArrow) {
    const worktreeIndex = findOwningWorktreeIndex(
      ctx.treeItems,
      ctx.selectedIndex,
    );
    if (worktreeIndex === null) return;
    const item = ctx.treeItems[worktreeIndex];
    if (item?.type !== "worktree") return;
    const repo = ctx.filteredRepos[item.repoIndex];
    const worktree = repo?.worktrees[item.worktreeIndex];
    if (!repo || !worktree) return;
    if (
      isLifecycleActive(
        ctx.lifecycle,
        repo.repoPath,
        worktree.branch,
        worktree.path,
      )
    )
      return;

    ctx.selectTreeItem(worktreeIndex);
    ctx.collapseWorktree(
      worktreeExpansionKey(repo.repoPath, worktree.branch, worktree.path),
    );
    return;
  }

  if (key.upArrow) {
    ctx.navigateTree(-1);
    return;
  }

  if (key.downArrow) {
    ctx.navigateTree(1);
    return;
  }

  if (key.rightArrow) {
    const action = resolveExpandedRightArrowAction({
      repos: ctx.filteredRepos,
      items: ctx.treeItems,
      selectedIndex: ctx.selectedIndex,
    });

    if (action.type === "expand-worktree") {
      const item = ctx.treeItems[action.nextSelectedIndex];
      if (item?.type !== "worktree") return;
      const repo = ctx.filteredRepos[item.repoIndex];
      const worktree = repo?.worktrees[item.worktreeIndex];
      if (!repo || !worktree) return;
      if (
        isLifecycleActive(
          ctx.lifecycle,
          repo.repoPath,
          worktree.branch,
          worktree.path,
        )
      ) {
        return;
      }
      ctx.selectTreeItem(action.nextSelectedIndex);
      ctx.expandWorktree(action.workspaceKey);
    }

    return;
  }

  if (handleCommonNavigationInput(ctx, input, key)) return;

  if (input === "c") {
    ctx.handleCloseSelectedWorktree();
    return;
  }

  if (input === "z" && ctx.tmuxClient) {
    const selectedPane = resolveSelectedPane({
      repos: ctx.filteredRepos,
      items: ctx.treeItems,
      panes: ctx.panes,
      selectedIndex: ctx.selectedIndex,
    });
    if (!selectedPane) {
      return;
    }
    void ctx
      .zoomPane(selectedPane.pane.paneId)
      .then(() => ctx.refreshSessions());
    return;
  }

  if (input === "x" && ctx.tmuxClient) {
    const selectedPane = resolveSelectedPane({
      repos: ctx.filteredRepos,
      items: ctx.treeItems,
      panes: ctx.panes,
      selectedIndex: ctx.selectedIndex,
    });
    if (!selectedPane) {
      return;
    }
    ctx.captureTreeReturnPosition("kill");
    ctx.setMode(
      Mode.ConfirmKill(
        selectedPane.pane.paneId,
        selectedPane.label,
        selectedPane.workspaceKey,
      ),
    );
  }
}
