import { OpenTuiCommand } from "@effect/ui-opentui";
import type { WorkspaceIdentityKey } from "../../../services/identities";
import { prIdentity } from "../../../services/pr-model";
import { isAgentClose, isConfirmMode } from "../../confirm";
import { detectDoubleClick } from "../../input/mouse";
import { closeRetentionMessage, lifecycleIdentityKey } from "../../lifecycle";
import {
  openPrActivation,
  scrollRangeToKeepVisible,
  worktreeLabel,
} from "../../tree-helpers";
import { Mode } from "../../types";
import { clampListScrollOffset } from "../../utils/list-scroll";
import { toSingleLine } from "../../utils/truncate";
import { CancelAllWaits, CancelWait } from "../commands";
import { derive, type Derived } from "../derive";
import type { AppMessage } from "../messages";
import {
  type AppModel,
  clearError,
  withMode,
  withReport,
  withReturnMode,
} from "../model";
import {
  activateDetail,
  cancelConfirm,
  closeWorktreeForAgent,
  jumpToAgent,
  prepareAddProjectModal,
  submitConfirm,
} from "./actions";
import { navigate } from "./helpers";
import {
  closePrMenu,
  movePrMenuSelection,
  openPrActionsForAgent,
  pressEnterInPrMenu,
  releasePrMenuInput,
} from "./pr-menu";
import { type Handlers, to, type Transition } from "./transition";
import { clickTreeRow, handleTreeKey, isTreeMode } from "./tree";

type KeyMessage = Extract<AppMessage, { _tag: "PressedKey" }>;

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
    {
      ...model,
      agentsView: !model.agentsView,
      hoveredHeader: null,
      hoveredAgent: null,
    },
    { ...model.mode },
  );
}

function revealAgent(
  view: Derived["agentView"],
  index: number,
  offset = view.offset,
) {
  const start = view.rows.findIndex(
    (row) =>
      (row.kind === "agent" || row.kind === "closeProgress") &&
      row.itemIndex === index,
  );
  if (start < 0) return offset;
  const end = view.rows[start]?.kind === "closeProgress" ? start : start + 1;
  // Include the branch when it fits without clipping the selected pane.
  const header = view.rows.findLastIndex(
    (row, i) => i < start && row.kind === "workspace",
  );
  return scrollRangeToKeepVisible(
    {
      start: header >= 0 && end - header < view.viewportRows ? header : start,
      end,
    },
    offset,
    view.viewportRows,
  );
}

function selectAgent(model: AppModel, index: number): AppModel {
  const view = derive(model).agentView;
  const item = view.items[index];
  if (!item) return model;
  const offset = revealAgent(view, index);
  return {
    ...model,
    agentNav: { ...model.agentNav, selection: item.id, scrollOffset: offset },
  };
}

function openAgentPr(
  model: AppModel,
  workspaceKey: WorkspaceIdentityKey,
  prKey: string,
): Transition {
  const view = derive(model).agentView;
  const header = view.rows.find(
    (row) => row.kind === "workspace" && row.workspaceKey === workspaceKey,
  );
  const item = header?.kind === "workspace" ? header.workspace : undefined;
  if (!view.viewportRows || !item?.pr || prIdentity(item.pr) !== prKey)
    return to(model);
  return activateDetail(
    { ...model, lastClick: null },
    openPrActivation(item.repoPath, item.pr),
  );
}

function handleAgentKey(model: AppModel, key: string): Transition {
  const view = derive(model).agentView;
  const selected = view.items[view.selectedIndex];
  if (view.viewportRows <= 0) return to(model);
  const last = view.items.length - 1;
  if (key === "up" || key === "k")
    return to(selectAgent(model, Math.max(0, view.selectedIndex - 1)));
  if (key === "down" || key === "j")
    return to(selectAgent(model, Math.min(last, view.selectedIndex + 1)));
  if (key === "home") return to(selectAgent(model, 0));
  if (key === "end") return to(selectAgent(model, last));
  if (key === "pageup" || key === "pagedown") {
    const starts = view.rows.flatMap((row, i) =>
      (row.kind === "agent" && row.part === "title") ||
      (row.kind === "closeProgress" && row.itemIndex !== undefined)
        ? [i]
        : [],
    );
    const direction = key === "pageup" ? -1 : 1;
    let index = Math.max(0, view.selectedIndex);
    const origin = starts[index] ?? 0;
    while (starts[index + direction] !== undefined) {
      index += direction;
      if (Math.abs((starts[index] ?? origin) - origin) >= view.viewportRows)
        break;
    }
    return to(selectAgent(model, index));
  }
  if (!selected) return to(model);
  if (key === "p") return openPrActionsForAgent(model, selected);
  if (key === "return" || key === "space") return jumpToAgent(model, selected);
  if (key === "x") {
    const label = `${toSingleLine(
      worktreeLabel(
        selected,
        derive(model).detachedPaths.has(selected.worktreePath),
      ),
    )}${selected.title ? ` · ${selected.title}` : ""}`;
    return to(
      withMode(withReturnMode(clearError(model), "agentKill", model.mode), {
        type: "ConfirmAgentKill",
        itemId: selected.id,
        paneId: selected.paneId,
        generation: selected.observation.generation,
        label,
      }),
    );
  }
  if (key === "c") return closeWorktreeForAgent(model, selected);
  return to(model);
}

function handleKey(model: AppModel, message: KeyMessage): Transition {
  if (model.quitting) return to(model);
  const key =
    message.key === "enter"
      ? "return"
      : message.key === " "
        ? "space"
        : message.key;
  // Double-clicks require consecutive mouse presses.
  model = model.lastClick ? { ...model, lastClick: null } : model;
  const { mode } = model;
  const tree = isTreeMode(model);

  if (message.ctrl && key === "c") return requestQuit(model);
  if (key === "q" && !message.ctrl && (tree || mode.type === "Shortcuts"))
    return requestQuit(model);
  if (key === "?" && tree)
    return to(
      withMode(withReturnMode(model, "shortcuts", mode), Mode.Shortcuts),
    );
  if (tree) {
    if (key === "g") return to(toggleView(model));
    if (key === "a") return prepareAddProjectModal(model);
    if (key === "escape") {
      const view = derive(model);
      const target = model.agentsView
        ? view.agentView.cancellationTarget
        : view.cancellationTarget;
      return target
        ? to(model, CancelWait.make({ key: lifecycleIdentityKey(target) }))
        : to(model);
    }
    if (model.agentsView) return handleAgentKey(model, key);
  }

  switch (mode.type) {
    case "Navigate":
    case "Expanded":
      return handleTreeKey(model, key);
    case "Search":
      if (key === "escape")
        return to(
          withMode({ ...model, searchQuery: "" }, model.returnModes.search),
        );
      if (key === "return")
        return to(withMode(model, model.returnModes.search));
      return to(model);
    case "Shortcuts":
      return key === "escape"
        ? to(withMode(model, model.returnModes.shortcuts))
        : to(model);
    case "PrMenu":
      if (key === "return") return pressEnterInPrMenu(model);
      // Moving within the screen shows that Enter is no longer held.
      if (["up", "down", "left", "right"].includes(key))
        model = releasePrMenuInput(model);
      if (key === "escape") return to(closePrMenu(model));
      if (
        model.prMenu?.state.screen === "confirm" &&
        (key === "left" || key === "right")
      )
        return to(movePrMenuSelection(model, key === "left" ? -1 : 1));
      if (key === "up") return to(movePrMenuSelection(model, -1));
      if (key === "down") return to(movePrMenuSelection(model, 1));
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
      if (key === "escape") return cancelConfirm(model);
      if (key === "return") return submitConfirm(model);
      return to(model);
  }
}

function clickAgentRow(
  model: AppModel,
  itemId: string,
  at: number,
): Transition {
  if (model.quitting || !model.agentsView || !isTreeMode(model))
    return to(model);
  const view = derive(model).agentView;
  const itemIndex = view.items.findIndex((entry) => entry.id === itemId);
  const item = view.items[itemIndex];
  if (!item || view.viewportRows <= 0) return to(model);
  // A queued click may arrive after the pane was replaced by close progress.
  if (
    !view.rows.some(
      (row) => row.kind === "agent" && row.itemIndex === itemIndex,
    )
  )
    return to(model);
  const selected = selectAgent(model, itemIndex);
  const detection = detectDoubleClick(model.lastClick, item.id, at);
  const next = { ...selected, lastClick: detection.history };
  return detection.isDoubleClick ? jumpToAgent(next, item) : to(next);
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
  ClickedAgentRow: (model, { itemId, at }) => clickAgentRow(model, itemId, at),
  ClickedAgentPr: (model, { workspaceKey, prKey }) => {
    if (model.quitting || !model.agentsView) return model;
    const { mode } = model;
    const forceHeader =
      mode.type === "ConfirmCloseForce" &&
      isAgentClose(mode) &&
      mode.workspaceKey === workspaceKey;
    if (!isTreeMode(model) && !forceHeader) return model;
    return openAgentPr(model, workspaceKey, prKey);
  },
  HoveredAgentRow: (model, { itemId, pr }) => ({
    ...model,
    hoveredAgent:
      itemId !== null && model.agentsView && isTreeMode(model)
        ? { itemId, pr: !!pr }
        : null,
  }),
  ScrolledAgents: (model, { delta }) => {
    // The menu stays in view.
    if (model.mode.type === "PrMenu") return model;
    const view = derive(model).agentView;
    const scrollOffset = clampListScrollOffset(
      view.offset + delta,
      view.rows.length,
      view.viewportRows,
    );
    return {
      ...model,
      lastClick: null,
      hoveredAgent: scrollOffset === view.offset ? model.hoveredAgent : null,
      agentNav: { ...model.agentNav, scrollOffset },
    };
  },
  HoveredHeader: (model, { target }) => ({
    ...model,
    hoveredHeader: isTreeMode(model) ? target : null,
  }),
  HoveredConfirmAction: (model, { target }) => ({
    ...model,
    hoveredConfirmAction: isConfirmMode(model.mode) ? target : null,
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
 * and an inline confirmation or PR menu stays in view.
 */
export function reconcileAgentNavigation(model: AppModel): AppModel {
  const { agentView: view } = derive(model);
  const { agentNav } = model;
  const selectedId = view.items[view.selectedIndex]?.id;
  const selection =
    selectedId !== undefined
      ? selectedId
      : agentNav.selection === undefined
        ? undefined
        : null;
  let scrollOffset = view.offset;
  let confirmationReturnOffset = agentNav.confirmationReturnOffset;
  if (view.dialog) {
    confirmationReturnOffset ??= agentNav.scrollOffset;
    const { start, count, contextRows } = view.dialog;
    // The dialog takes priority when it cannot fit alongside its agent.
    const above = view.rows[start - 1];
    if (
      (above?.kind === "agent" || above?.kind === "closeProgress") &&
      above.itemIndex === view.selectedIndex
    )
      scrollOffset = revealAgent(view, view.selectedIndex);
    scrollOffset = scrollRangeToKeepVisible(
      { start: start - contextRows, end: start + count - 1 },
      scrollOffset,
      view.viewportRows,
    );
  } else if (confirmationReturnOffset !== null) {
    scrollOffset = clampListScrollOffset(
      confirmationReturnOffset,
      view.rows.length,
      view.viewportRows,
    );
    confirmationReturnOffset = null;
    scrollOffset = revealAgent(view, view.selectedIndex, scrollOffset);
  }
  if (
    selection === agentNav.selection &&
    scrollOffset === agentNav.scrollOffset &&
    confirmationReturnOffset === agentNav.confirmationReturnOffset
  )
    return model;
  return {
    ...model,
    agentNav: { selection, scrollOffset, confirmationReturnOffset },
  };
}
