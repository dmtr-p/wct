import { OpenTuiCommand } from "@effect/ui-opentui";
import { detectDoubleClick } from "../../input/mouse";
import { closeRetentionMessage, lifecycleIdentityKey } from "../../lifecycle";
import { scrollRangeToKeepVisible, worktreeLabel } from "../../tree-helpers";
import { Mode } from "../../types";
import {
  clampListScrollOffset,
  scrollToRevealListItem,
} from "../../utils/list-scroll";
import { toSingleLine } from "../../utils/truncate";
import { CancelAllWaits, CancelWait } from "../commands";
import { derive } from "../derive";
import type { AppMessage } from "../messages";
import {
  type AppModel,
  clearError,
  withMode,
  withReport,
  withReturnMode,
} from "../model";
import {
  cancelConfirm,
  closeWorktreeForAgent,
  jumpToPane,
  prepareAddProjectModal,
  submitConfirm,
} from "./actions";
import { navigate } from "./helpers";
import {
  chooseSelectedPrMenuOption,
  closePrMenu,
  confirmPrMerge,
  movePrMenuSelection,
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
    { ...model, agentsView: !model.agentsView, hoveredHeader: null },
    { ...model.mode },
  );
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
    const delta = Math.max(1, Math.floor(view.viewportRows / 2));
    return to(
      selectAgent(
        model,
        Math.max(
          0,
          Math.min(
            last,
            view.selectedIndex + (key === "pageup" ? -delta : delta),
          ),
        ),
      ),
    );
  }
  if (!selected) return to(model);
  if (key === "return" || key === "space")
    return jumpToPane(clearError(model), selected.paneId, true);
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
      if (key === "escape") return to(closePrMenu(model));
      if (key === "y" && !message.ctrl) return confirmPrMerge(model);
      if (
        model.prMenu?.state.screen === "confirm" &&
        (key === "left" || key === "right")
      )
        return to(movePrMenuSelection(model, key === "left" ? -1 : 1));
      if (key === "up") return to(movePrMenuSelection(model, -1));
      if (key === "down") return to(movePrMenuSelection(model, 1));
      if (key === "return") return chooseSelectedPrMenuOption(model);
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
