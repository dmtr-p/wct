import { OpenTuiCommand } from "@effect/ui-opentui";
import type { WorkspaceIdentityKey } from "../../../services/identities";
import type { ExpandedContext } from "../../input/expanded";
import { handleExpandedInput } from "../../input/expanded";
import type { Key } from "../../input/key";
import { toKeyInput } from "../../input/key";
import {
  detectDoubleClick,
  mouseClickTargetId,
  resolveTreeDoubleClickAction,
} from "../../input/mouse";
import { handleNavigateInput } from "../../input/navigate";
import {
  closeRetentionMessage,
  lifecycleEntryFor,
  lifecycleIdentityKey,
  worktreeWaitCancellationTarget,
} from "../../lifecycle";
import {
  findOwningWorktreeIndex,
  isInertTreeItem,
  isWorktreeLifecycleActive,
  resolveTreeReturnMode,
  scrollRangeToKeepVisible,
  treeItemId,
  worktreeExpansionKey,
  worktreeLabel,
} from "../../tree-helpers";
import { Mode, type TreeItem } from "../../types";
import {
  clampListScrollOffset,
  scrollToRevealListItem,
} from "../../utils/list-scroll";
import { toSingleLine } from "../../utils/truncate";
import { CancelAllWaits, CancelWait, RefreshPrs, ZoomPane } from "../commands";
import { derive } from "../derive";
import type { AppMessage } from "../messages";
import {
  type AppModel,
  beginWork,
  clearError,
  withMode,
  withReport,
  withReturnMode,
} from "../model";
import {
  activateDetail,
  cancelConfirm,
  closeWorktreeForAgent,
  handleCloseSelectedWorktree,
  handleDownSelectedWorktree,
  handleSpaceSwitch,
  jumpToPane,
  prepareAddProjectModal,
  prepareOpenModal,
  prepareRemoveProject,
  prepareUpModal,
  submitConfirm,
} from "./actions";
import { navigate } from "./helpers";
import {
  chooseSelectedPrMenuOption,
  closePrMenu,
  movePrMenuSelection,
  openPrActionsForItem,
} from "./pr-menu";
import {
  type Handlers,
  to,
  type Transition,
  TransitionBuilder,
} from "./transition";

type KeyMessage = Extract<AppMessage, { _tag: "PressedKey" }>;

const isTreeMode = (model: AppModel) =>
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

/**
 * Quit drains active mutations first. A visible force confirmation reports
 * the retained worktree, since the dialog will be gone after exit.
 */
function requestQuit(model: AppModel): Transition {
  if (model.quitting) return to(model);
  let next: AppModel = { ...model, quitting: true };
  const { mode } = model;
  const forcePrompt =
    mode.type === "ConfirmCloseForce" && model.confirmPending !== mode;
  if (forcePrompt) next = withReport(next, closeRetentionMessage(mode.branch));
  return to(next, CancelAllWaits.make());
}

/** Quit once every tracked mutation has drained. */
export function finishQuit(model: AppModel): Transition {
  if (
    !model.quitting ||
    model.quitIssued ||
    model.work > 0 ||
    model.lifecycle.size > 0
  )
    return to(model);
  return to({ ...model, quitIssued: true }, OpenTuiCommand.quit());
}

function toggleView(model: AppModel): AppModel {
  // A view change ends ownership of deferred prompts even when the mode's
  // tag remains Navigate or Expanded.
  return withMode(
    { ...model, agentsView: !model.agentsView, hoveredHeader: null },
    { ...model.mode },
  );
}

function treeContext(builder: TransitionBuilder): ExpandedContext {
  const derived = derive(builder.model);
  const apply = (next: (model: AppModel) => Transition | AppModel) =>
    builder.apply(next);
  return {
    treeItems: derived.treeItems,
    filteredRepos: derived.filteredRepos,
    selectedIndex: builder.model.nav.selectedIndex,
    lifecycle: builder.model.lifecycle,
    panes: derived.panes,
    setMode: (mode) =>
      apply((model) =>
        withMode(
          mode.type === "Search"
            ? withReturnMode(model, "search", resolveTreeReturnMode(model.mode))
            : model,
          mode,
        ),
      ),
    setSearchQuery: (searchQuery) =>
      apply((model) => ({ ...model, searchQuery })),
    expandWorktree: (key) => apply((model) => expandWorktree(model, key)),
    collapseWorktree: (key) => apply((model) => collapseWorktree(model, key)),
    navigateTree: (direction) =>
      apply((model) => navigate(model, { type: "move", direction })),
    selectTreeItem: (itemIndex) =>
      apply((model) => navigate(model, { type: "select", itemIndex })),
    captureTreeReturnPosition: (slot) =>
      apply((model) => navigate(model, { type: "capture", slot })),
    prepareOpenModal: () => apply(prepareOpenModal),
    prepareUpModal: () => apply(prepareUpModal),
    prepareAddProjectModal: () => apply(prepareAddProjectModal),
    handleSpaceSwitch: () => apply(handleSpaceSwitch),
    handleDownSelectedWorktree: () => apply(handleDownSelectedWorktree),
    handleCloseSelectedWorktree: () => apply(handleCloseSelectedWorktree),
    prepareRemoveProject: () => apply(prepareRemoveProject),
    refreshRepo: (repoPath) =>
      apply((model) =>
        to(model, RefreshPrs.make({ kind: "manual", repoPath })),
      ),
    zoomPane: (paneId) => {
      apply((model) =>
        model.quitting
          ? model
          : to(beginWork(model), ZoomPane.make({ paneId })),
      );
      return Promise.resolve(true);
    },
    // ZoomPane publishes sessions itself.
    refreshSessions: () => Promise.resolve([]),
  };
}

/** PR rows expand in place; their children collapse back to the PR. */
function handleDetailKey(
  model: AppModel,
  input: string,
  key: Key,
): Transition | null {
  const { treeItems, filteredRepos } = derive(model);
  const selectedIndex = model.nav.selectedIndex;
  const item = treeItems[selectedIndex];
  if (item?.type !== "detail") return null;
  if (input === "p") return openPrActionsForItem(model, item);
  const nodeKey =
    item.detailKind === "pr"
      ? item.meta.prKey
      : item.detailKind === "candidate-group"
        ? item.meta.groupKey
        : null;
  const childKey =
    item.detailKind === "pr-title" || item.detailKind === "pr-fact"
      ? item.meta.prKey
      : item.detailKind === "candidate"
        ? item.meta.groupKey
        : null;
  if (key.return && (nodeKey || childKey))
    return item.activation ? activateDetail(model, item.activation) : to(model);
  if (key.rightArrow && nodeKey) return to(setPrExpanded(model, nodeKey, true));
  if (key.leftArrow && childKey) {
    const parentIndex = treeItems.findIndex(
      (candidate) =>
        candidate.type === "detail" &&
        candidate.repoIndex === item.repoIndex &&
        candidate.worktreeIndex === item.worktreeIndex &&
        ((candidate.detailKind === "pr" && candidate.meta.prKey === childKey) ||
          (candidate.detailKind === "candidate-group" &&
            candidate.meta.groupKey === childKey)),
    );
    const selected =
      parentIndex >= 0
        ? navigate(model, { type: "select", itemIndex: parentIndex })
        : model;
    return to(setPrExpanded(selected, childKey, false));
  }
  if (key.leftArrow && nodeKey) {
    if (model.expandedPrKeys.has(nodeKey))
      return to(setPrExpanded(model, nodeKey, false));
    const owner = findOwningWorktreeIndex(treeItems, selectedIndex);
    const wtItem = owner === null ? undefined : treeItems[owner];
    if (wtItem?.type !== "worktree" || owner === null) return to(model);
    const repo = filteredRepos[wtItem.repoIndex];
    const wt = repo?.worktrees[wtItem.worktreeIndex];
    if (
      !repo ||
      !wt ||
      isWorktreeLifecycleActive(wtItem, filteredRepos, model.lifecycle)
    )
      return to(model);
    return to(
      collapseWorktree(
        navigate(model, { type: "select", itemIndex: owner }),
        worktreeExpansionKey(repo.repoPath, wt.branch, wt.path),
      ),
    );
  }
  return null;
}

function cancelSelectedWait(model: AppModel): Transition | null {
  const { treeItems, filteredRepos } = derive(model);
  const item = treeItems[model.nav.selectedIndex];
  const repo = item ? filteredRepos[item.repoIndex] : undefined;
  const wt =
    repo && item && item.type !== "repo"
      ? repo.worktrees[item.worktreeIndex]
      : undefined;
  const target = repo
    ? worktreeWaitCancellationTarget(model.lifecycle, repo, wt)
    : undefined;
  return target
    ? to(model, CancelWait.make({ key: lifecycleIdentityKey(target) }))
    : null;
}

function selectAgent(model: AppModel, index: number): AppModel {
  const view = derive(model).agentView;
  const item = view.items[index];
  if (!item) return model;
  const { rows, viewportRows } = view;
  const start = rows.findIndex(
    (row) => row.kind === "agent" && row.itemIndex === index,
  );
  // Reveal both lines when possible, including a preceding project heading.
  const end = Math.min(rows.length - 1, start + 1);
  const top = rows[start - 1]?.kind === "project" ? start - 1 : start;
  const offset = scrollToRevealListItem(
    scrollToRevealListItem(
      model.agentNav.scrollOffset,
      end,
      rows.length,
      viewportRows,
    ),
    top,
    rows.length,
    viewportRows,
  );
  return {
    ...model,
    agentNav: { ...model.agentNav, selection: item.id, scrollOffset: offset },
  };
}

function handleAgentKey(model: AppModel, input: string, key: Key): Transition {
  const view = derive(model).agentView;
  const selected = view.items[view.selectedIndex];
  if (key.escape) {
    const entry = selected
      ? lifecycleEntryFor(model.lifecycle, selected)
      : undefined;
    const target = entry?.phase._tag === "Waiting" ? entry : view.waiting[0];
    return target
      ? to(model, CancelWait.make({ key: lifecycleIdentityKey(target) }))
      : to(model);
  }
  if (view.viewportRows <= 0) return to(model);
  const last = view.items.length - 1;
  if (key.upArrow || input === "k")
    return to(selectAgent(model, Math.max(0, view.selectedIndex - 1)));
  if (key.downArrow || input === "j")
    return to(selectAgent(model, Math.min(last, view.selectedIndex + 1)));
  if (key.home) return to(selectAgent(model, 0));
  if (key.end) return to(selectAgent(model, last));
  if (key.pageUp || key.pageDown) {
    const delta = Math.max(1, Math.floor(view.viewportRows / 2));
    return to(
      selectAgent(
        model,
        Math.max(
          0,
          Math.min(last, view.selectedIndex + (key.pageUp ? -delta : delta)),
        ),
      ),
    );
  }
  if (!selected) return to(model);
  if (key.return || input === " ")
    return jumpToPane(clearError(model), selected.paneId, true);
  if (input === "x") {
    const label = `${toSingleLine(
      worktreeLabel(
        selected.branch,
        selected.worktreePath,
        derive(model).detachedPaths.has(selected.worktreePath),
      ),
    )}${selected.title ? ` · ${selected.title}` : ""}`;
    return to(
      withMode(
        withReturnMode(clearError(model), "agentKill", model.mode),
        Mode.ConfirmAgentKill(
          selected.id,
          selected.paneId,
          selected.observation.generation,
          label,
        ),
      ),
    );
  }
  if (input === "c") return closeWorktreeForAgent(model, selected);
  return to(model);
}

function handleKey(model: AppModel, message: KeyMessage): Transition {
  if (model.quitting) return to(model);
  const { input, key } = toKeyInput(message);
  // Double-clicks require consecutive mouse presses.
  model = model.lastClick ? { ...model, lastClick: null } : model;
  const { mode } = model;
  const tree = isTreeMode(model);

  if (tree && !model.agentsView) {
    const detail = handleDetailKey(model, input, key);
    if (detail) return detail;
    if (key.escape) {
      const cancelled = cancelSelectedWait(model);
      if (cancelled) return cancelled;
    }
  }
  if (key.ctrl && input === "c") return requestQuit(model);
  if (input === "q" && !key.ctrl && (tree || mode.type === "Shortcuts"))
    return requestQuit(model);
  if (input === "?" && tree)
    return to(
      withMode(withReturnMode(model, "shortcuts", mode), Mode.Shortcuts),
    );
  if (tree) {
    if (input === "g") return to(toggleView(model));
    if (model.agentsView) {
      if (input === "a") return prepareAddProjectModal(model);
      return handleAgentKey(model, input, key);
    }
  }

  switch (mode.type) {
    case "Navigate":
    case "Expanded": {
      const builder = new TransitionBuilder(model);
      const context = treeContext(builder);
      if (
        mode.type === "Expanded" ||
        (key.leftArrow && derive(model).canCollapse)
      )
        handleExpandedInput(context, input, key);
      else handleNavigateInput(context, input, key);
      return builder.build();
    }
    case "Search":
      if (key.escape)
        return to(
          withMode({ ...model, searchQuery: "" }, model.returnModes.search),
        );
      if (key.return) return to(withMode(model, model.returnModes.search));
      return to(model);
    case "Shortcuts":
      return key.escape
        ? to(withMode(model, model.returnModes.shortcuts))
        : to(model);
    case "PrMenu":
      if (key.escape) return to(closePrMenu(model));
      if (key.upArrow) return to(movePrMenuSelection(model, -1));
      if (key.downArrow) return to(movePrMenuSelection(model, 1));
      if (key.return) return chooseSelectedPrMenuOption(model);
      return to(model);
    case "OpenModal":
    case "UpModal":
    case "AddProjectModal":
      return to(model);
    case "ConfirmKill":
    case "ConfirmAgentKill":
    case "ConfirmDown":
    case "ConfirmClose":
    case "ConfirmCloseForce":
    case "ConfirmRemoveProject":
      if (key.escape) return cancelConfirm(model);
      if (key.return) return submitConfirm(model);
      return to(model);
  }
}

function clickTreeRow(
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

  if (target.type === "detail") {
    const key =
      target.detailKind === "pr"
        ? target.meta.prKey
        : target.detailKind === "candidate-group"
          ? target.meta.groupKey
          : null;
    if (key) return to(setPrExpanded(next, key, !next.expandedPrKeys.has(key)));
    if (
      target.detailKind === "pr-title" ||
      target.detailKind === "pr-fact" ||
      target.detailKind === "candidate"
    )
      return to(next);
  }
  // A double-click on a Workspace under an active lifecycle must not write
  // the stored expansion preference.
  if (
    target.type === "worktree" &&
    isWorktreeLifecycleActive(target, derived.filteredRepos, model.lifecycle)
  )
    return to(next);
  const action = resolveTreeDoubleClickAction(
    target,
    derived.filteredRepos,
    next.expandedWorkspaceKeys,
  );
  switch (action.type) {
    case "expand-worktree":
      return to(expandWorktree(next, action.workspaceKey));
    case "collapse-worktree":
      return to(collapseWorktree(next, action.workspaceKey));
    case "activate-detail":
      return activateDetail(next, action.activation);
    case "noop":
      return to(next);
  }
}

function clickAgentRow(
  model: AppModel,
  itemIndex: number,
  at: number,
): Transition {
  if (model.quitting || !isTreeMode(model)) return to(model);
  const item = derive(model).agentView.items[itemIndex];
  if (!item) return to(model);
  const selected = selectAgent(model, itemIndex);
  const detection = detectDoubleClick(model.lastClick, item.id, at);
  const next = { ...selected, lastClick: detection.history };
  return detection.isDoubleClick
    ? jumpToPane(clearError(next), item.paneId, true)
    : to(next);
}

export const inputHandlers = {
  PressedKey: handleKey,
  UpdatedSearch: (model, { value }) =>
    model.mode.type === "Search" ? { ...model, searchQuery: value } : model,
  ClickedTreeRow: (model, { itemIndex, rowIndex, at }) =>
    clickTreeRow(model, itemIndex, rowIndex, at),
  HoveredTreeRow: (model, { itemIndex }) => ({
    ...model,
    hoveredItem: isTreeMode(model) ? itemIndex : null,
  }),
  ScrolledTree: (model, { delta }) =>
    !isTreeMode(model) || model.agentsView
      ? model
      : navigate({ ...model, lastClick: null }, { type: "wheel", delta }),
  ClickedAgentRow: (model, { itemIndex, at }) =>
    clickAgentRow(model, itemIndex, at),
  HoveredAgentRow: (model, { itemIndex }) => ({
    ...model,
    hoveredAgent: itemIndex,
  }),
  ScrolledAgents: (model, { delta }) => {
    const view = derive(model).agentView;
    return {
      ...model,
      lastClick: null,
      agentNav: {
        ...model.agentNav,
        scrollOffset: clampListScrollOffset(
          view.offset + delta,
          view.rows.length,
          view.viewportRows,
        ),
      },
    };
  },
  HoveredHeader: (model, { target }) => ({
    ...model,
    hoveredHeader: isTreeMode(model) ? target : null,
  }),
  ClickedViewToggle: (model) =>
    model.quitting || !isTreeMode(model)
      ? model
      : { ...toggleView(model), lastClick: null },
  ClickedAddProject: (model) =>
    model.quitting || !isTreeMode(model)
      ? model
      : prepareAddProjectModal({ ...model, lastClick: null }),
  ClickedCloseShortcuts: (model) =>
    model.mode.type === "Shortcuts"
      ? withMode(model, model.returnModes.shortcuts)
      : model,
} satisfies Partial<Handlers>;

/**
 * Agent selection follows a pane's foreground generation across refreshes,
 * and an inline confirmation stays in view.
 */
export function reconcileAgentNavigation(model: AppModel): AppModel {
  const view = derive(model).agentView;
  const { agentNav } = model;
  const selectedId = view.items[view.selectedIndex]?.id;
  const selection =
    selectedId !== undefined
      ? selectedId
      : agentNav.selection === undefined
        ? undefined
        : null;
  const selectedRow = view.rows.findIndex(
    (row) => row.kind === "agent" && row.itemIndex === view.selectedIndex,
  );
  const confirmationStart = view.rows.findIndex(
    (row) => row.kind === "confirmation",
  );
  const confirmationEnd = view.rows.findLastIndex(
    (row) => row.kind === "confirmation",
  );
  const revealKey = JSON.stringify([
    selectedId ?? null,
    selectedRow,
    view.rows.length,
    view.viewportRows,
    confirmationStart,
    confirmationEnd,
  ]);
  if (revealKey === agentNav.revealKey)
    return selection === agentNav.selection
      ? model
      : { ...model, agentNav: { ...agentNav, selection } };
  let confirmationReturnOffset = agentNav.confirmationReturnOffset;
  let restoreOffset: number | undefined;
  if (confirmationStart >= 0)
    confirmationReturnOffset ??= agentNav.scrollOffset;
  else {
    restoreOffset = confirmationReturnOffset ?? undefined;
    confirmationReturnOffset = null;
  }
  const base =
    restoreOffset === undefined
      ? selectedRow < 0
        ? clampListScrollOffset(
            agentNav.scrollOffset,
            view.rows.length,
            view.viewportRows,
          )
        : scrollToRevealListItem(
            agentNav.scrollOffset,
            selectedRow,
            view.rows.length,
            view.viewportRows,
          )
      : clampListScrollOffset(
          restoreOffset,
          view.rows.length,
          view.viewportRows,
        );
  const scrollOffset =
    confirmationStart < 0
      ? base
      : clampListScrollOffset(
          scrollRangeToKeepVisible(
            { start: confirmationStart, end: confirmationEnd },
            base,
            view.viewportRows,
          ),
          view.rows.length,
          view.viewportRows,
        );
  return {
    ...model,
    agentNav: { selection, scrollOffset, confirmationReturnOffset, revealKey },
  };
}
