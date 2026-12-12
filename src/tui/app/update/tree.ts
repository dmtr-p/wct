import type { WorkspaceIdentityKey } from "../../../services/identities";
import { detectDoubleClick, mouseClickTargetId } from "../../input/mouse";
import { isLifecycleActive, worktreeLifecycleTarget } from "../../lifecycle";
import {
  isInertTreeItem,
  resolveSelectedPane,
  resolveTreeReturnMode,
  treeItemId,
  worktreeExpansionKey,
} from "../../tree-helpers";
import { Mode, type TreeItem } from "../../types";
import { RefreshPrs, ZoomPane } from "../commands";
import { derive } from "../derive";
import { type AppModel, beginWork, withMode, withReturnMode } from "../model";
import {
  activateDetail,
  handleCloseSelectedWorktree,
  handleDownSelectedWorktree,
  handleSpaceSwitch,
  prepareOpenModal,
  prepareRemoveProject,
  prepareUpModal,
} from "./actions";
import { capturePosition, navigate } from "./helpers";
import { openPrActionsForItem } from "./pr-menu";
import { to, type Transition } from "./transition";

export const isTreeMode = (model: AppModel) =>
  model.mode.type === "Navigate" || model.mode.type === "Expanded";

function setPrExpanded(model: AppModel, key: string, expanded: boolean) {
  if (model.expandedPrKeys.has(key) === expanded) return model;
  const next = new Set(model.expandedPrKeys);
  if (expanded) next.add(key);
  else next.delete(key);
  return { ...model, expandedPrKeys: next };
}

function expandWorktree(model: AppModel, key: WorkspaceIdentityKey): AppModel {
  return withMode(
    {
      ...model,
      expandedWorkspaceKeys: new Set(model.expandedWorkspaceKeys).add(key),
    },
    Mode.Expanded(key),
  );
}

function collapseWorktree(
  model: AppModel,
  key: WorkspaceIdentityKey,
): AppModel {
  if (!model.expandedWorkspaceKeys.has(key)) return model;
  const next = new Set(model.expandedWorkspaceKeys);
  next.delete(key);
  return { ...model, expandedWorkspaceKeys: next };
}

function prNodeKey(item: Extract<TreeItem, { type: "detail" }>) {
  if (item.detailKind === "pr") return item.meta.prKey;
  if (item.detailKind === "candidate-group") return item.meta.groupKey;
  return null;
}

/** PR rows expand in place; their children collapse back to the PR. */
function handleDetailKey(model: AppModel, key: string): Transition | null {
  const { treeItems } = derive(model);
  const selectedIndex = model.nav.selectedIndex;
  const item = treeItems[selectedIndex];
  if (item?.type !== "detail") return null;
  if (key === "p") return openPrActionsForItem(model, item);
  const nodeKey = prNodeKey(item);
  const childKey =
    item.detailKind === "pr-title" || item.detailKind === "pr-fact"
      ? item.meta.prKey
      : item.detailKind === "candidate"
        ? item.meta.groupKey
        : null;
  if (key === "return" && (nodeKey || childKey))
    return item.activation ? activateDetail(model, item.activation) : to(model);
  if (key === "right" && nodeKey)
    return to(setPrExpanded(model, nodeKey, true));
  if (key === "left" && childKey) {
    const parentIndex = treeItems.findIndex(
      (candidate) =>
        candidate.type === "detail" &&
        candidate.repoIndex === item.repoIndex &&
        candidate.worktreeIndex === item.worktreeIndex &&
        prNodeKey(candidate) === childKey,
    );
    const selected =
      parentIndex >= 0
        ? navigate(model, { type: "select", itemIndex: parentIndex })
        : model;
    return to(setPrExpanded(selected, childKey, false));
  }
  if (key === "left" && nodeKey && model.expandedPrKeys.has(nodeKey))
    return to(setPrExpanded(model, nodeKey, false));
  return null;
}

/** Lifecycle progress forces expansion without changing the stored preference. */
function changeExpansion(
  model: AppModel,
  action: "left" | "right" | "toggle",
): Transition {
  const { selectedWorktree } = derive(model);
  if (!selectedWorktree) return to(model);
  const { index, repo, worktree } = selectedWorktree;
  if (
    isLifecycleActive(
      model.lifecycle,
      worktreeLifecycleTarget(repo.repoPath, worktree),
    )
  )
    return to(model);
  const workspaceKey = worktreeExpansionKey(
    repo.repoPath,
    worktree.branch,
    worktree.path,
  );
  if (action === "toggle")
    return to(
      model.expandedWorkspaceKeys.has(workspaceKey)
        ? collapseWorktree(model, workspaceKey)
        : expandWorktree(model, workspaceKey),
    );
  if (action === "right") {
    if (index !== model.nav.selectedIndex) return to(model);
    const selected =
      model.mode.type === "Expanded"
        ? navigate(model, { type: "select", itemIndex: index })
        : model;
    return to(expandWorktree(selected, workspaceKey));
  }
  if (
    model.mode.type !== "Expanded" &&
    !model.expandedWorkspaceKeys.has(workspaceKey)
  )
    return to(model);
  return to(
    collapseWorktree(
      navigate(model, { type: "select", itemIndex: index }),
      workspaceKey,
    ),
  );
}

export function handleTreeKey(model: AppModel, key: string): Transition {
  const detail = handleDetailKey(model, key);
  if (detail) return detail;
  switch (key) {
    case "up":
    case "down":
      return to(
        navigate(model, { type: "move", direction: key === "up" ? -1 : 1 }),
      );
    case "left":
    case "right":
      return changeExpansion(model, key);
    case "/":
      return to(
        withMode(
          withReturnMode(
            { ...model, searchQuery: "" },
            "search",
            resolveTreeReturnMode(model.mode),
          ),
          Mode.Search,
        ),
      );
    case "o":
      return prepareOpenModal(model);
    case "u":
      return prepareUpModal(model);
    case "space":
      return handleSpaceSwitch(model);
    case "d":
      return handleDownSelectedWorktree(model);
    case "c":
      return handleCloseSelectedWorktree(model);
    case "delete":
    case "backspace":
      return prepareRemoveProject(model);
    case "r": {
      const repo = derive(model).selectedRepo;
      return repo
        ? to(
            model,
            RefreshPrs.make({ kind: "manual", repoPath: repo.repoPath }),
          )
        : to(model);
    }
    case "x":
    case "z": {
      if (model.mode.type !== "Expanded") return to(model);
      const { filteredRepos, treeItems, panes } = derive(model);
      const selected = resolveSelectedPane({
        repos: filteredRepos,
        items: treeItems,
        panes,
        selectedIndex: model.nav.selectedIndex,
      });
      if (!selected) return to(model);
      const { pane, label, workspaceKey } = selected;
      return key === "z"
        ? to(beginWork(model), ZoomPane.make({ paneId: pane.paneId }))
        : to(
            withMode(capturePosition(model, "kill"), {
              type: "ConfirmKill",
              paneId: pane.paneId,
              label,
              workspaceKey,
            }),
          );
    }
    default:
      return to(model);
  }
}

export function clickTreeRow(
  model: AppModel,
  itemIndex: number,
  rowIndex: number,
  at: number,
): Transition {
  if (model.quitting || model.agentsView || !isTreeMode(model))
    return to(model);
  const derived = derive(model);
  const target: TreeItem | undefined = derived.treeItems[itemIndex];
  if (!target || isInertTreeItem(target)) return to(model);
  const selected = navigate(model, { type: "select", itemIndex });
  const itemId = treeItemId(target, derived.filteredRepos);
  const targetId = itemId && mouseClickTargetId(itemId, rowIndex);
  if (!targetId) return to(selected);
  const detection = detectDoubleClick(model.lastClick, targetId, at);
  const next = { ...selected, lastClick: detection.history };
  if (!detection.isDoubleClick) return to(next);

  if (target.type === "worktree") return changeExpansion(next, "toggle");
  if (target.type === "detail") {
    const key = prNodeKey(target);
    if (key) return to(setPrExpanded(next, key, !next.expandedPrKeys.has(key)));
    if (target.detailKind === "pane" && target.activation)
      return activateDetail(next, target.activation);
  }
  return to(next);
}
