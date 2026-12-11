import type { WorkspaceIdentityKey } from "../../services/identities";
import {
  isLifecycleActive,
  type LifecycleState,
  worktreeLifecycleTarget,
} from "../lifecycle";
import { worktreeExpansionKey } from "../tree-helpers";
import {
  type CommonNavigationContext,
  handleCommonNavigationInput,
} from "./common-navigation";
import type { Key } from "./key";

export interface NavigateContext extends CommonNavigationContext {
  lifecycle: LifecycleState;
  expandWorktree: (workspaceKey: WorkspaceIdentityKey) => void;
  navigateTree: (dir: 1 | -1) => void;
  handleCloseSelectedWorktree: () => void;
}

export function handleNavigateInput(
  ctx: NavigateContext,
  input: string,
  key: Key,
): void {
  if (handleCommonNavigationInput(ctx, input, key)) return;

  if (key.upArrow) {
    ctx.navigateTree(-1);
    return;
  }

  if (key.downArrow) {
    ctx.navigateTree(1);
    return;
  }

  const currentItem = ctx.treeItems[ctx.selectedIndex];
  if (!currentItem) return;

  const currentRepo = ctx.filteredRepos[currentItem.repoIndex];
  if (!currentRepo) return;

  const currentWorktree =
    currentItem.type === "worktree" && currentItem.worktreeIndex !== undefined
      ? currentRepo.worktrees[currentItem.worktreeIndex]
      : undefined;

  if (key.rightArrow) {
    if (currentItem.type === "worktree" && currentWorktree) {
      if (
        isLifecycleActive(
          ctx.lifecycle,
          worktreeLifecycleTarget(currentRepo.repoPath, currentWorktree),
        )
      ) {
        return;
      }
      ctx.expandWorktree(
        worktreeExpansionKey(
          currentRepo.repoPath,
          currentWorktree.branch,
          currentWorktree.path,
        ),
      );
      return;
    }
  }

  if (input === "c" && currentItem.type === "worktree" && currentWorktree) {
    ctx.handleCloseSelectedWorktree();
    return;
  }
}
