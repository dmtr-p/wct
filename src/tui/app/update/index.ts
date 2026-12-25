import { resolveWorktreeTarget } from "../../tree-helpers";
import { Mode } from "../../types";
import { derive } from "../derive";
import type { AppMessage } from "../messages";
import { type AppModel, withMode } from "../model";
import { actionHandlers, returnFromConfirmation } from "./actions";
import { dataHandlers } from "./data";
import { navigate } from "./helpers";
import { finishQuit, inputHandlers, reconcileAgentNavigation } from "./input";
import {
  dismissPrMenu,
  isPrMenuObsolete,
  prMenuHandlers,
  trackPrMenuAssociation,
} from "./pr-menu";
import {
  andThen,
  type Handler,
  type Handlers,
  to,
  type Transition,
} from "./transition";

const handlers: Handlers = {
  ...dataHandlers,
  ...actionHandlers,
  ...prMenuHandlers,
  ...inputHandlers,
};

function dispatch(model: AppModel, message: AppMessage): Transition {
  // `Handlers` pairs each tag with its handler; TypeScript cannot correlate
  // the indexed handler with the narrowed message.
  const handler = handlers[message._tag] as (
    model: AppModel,
    message: AppMessage,
  ) => ReturnType<Handler<typeof message._tag>>;
  const result = handler(model, message);
  return "commands" in result ? result : to(result);
}

/**
 * Invariants that hold after every message, whatever changed: selection
 * follows the tree, dialogs whose target disappeared close, and quit
 * finishes once work drains.
 */
function settle(model: AppModel): Transition {
  let next = navigate(model, { type: "reconcile" });

  // A submission owns the menu until its result arrives. Reconcile again so
  // the restored position settles before another menu can open.
  if (
    next.mode.type === "PrMenu" &&
    next.prMenu?.state.screen !== "submitting" &&
    isPrMenuObsolete(next)
  )
    next = navigate(dismissPrMenu(next), { type: "reconcile" });

  const { mode } = next;
  if (
    mode.type === "Expanded" &&
    !next.expandedWorkspaceKeys.has(mode.workspaceKey)
  ) {
    const remaining = next.expandedWorkspaceKeys.values().next().value;
    next = withMode(
      next,
      typeof remaining === "string" ? Mode.Expanded(remaining) : Mode.Navigate,
    );
  }

  const derived = derive(next);
  if (
    derived.confirmationMode &&
    derived.confirmationAnchorItemIndex === null &&
    !(
      derived.confirmationMode.type === "ConfirmRemoveProject" &&
      next.confirmPending === derived.confirmationMode
    )
  )
    next = returnFromConfirmation(next, derived.confirmationMode);
  const agentMode = derived.agentView.confirmation?.mode;
  if (agentMode && next.confirmPending !== agentMode) {
    const exists =
      agentMode.type === "ConfirmAgentKill"
        ? derived.agents.observations.get(agentMode.paneId)?.generation ===
          agentMode.generation
        : resolveWorktreeTarget(next.repos, agentMode) !== undefined;
    if (!exists) next = returnFromConfirmation(next, agentMode);
  }

  return finishQuit(reconcileAgentNavigation(next));
}

export function update(model: AppModel, message: AppMessage): Transition {
  const followed = andThen(dispatch(model, message), (next) =>
    trackPrMenuAssociation(model, next),
  );
  return andThen(followed, settle);
}
