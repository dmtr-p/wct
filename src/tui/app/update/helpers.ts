import type { WorkspaceIdentityKey } from "../../../services/identities";
import {
  lifecycleBusyMessage,
  type LifecycleEntry,
  lifecycleEntryFor,
  lifecycleIdentityKey,
  type LifecycleTarget,
} from "../../lifecycle";
import type {
  ReturnDestination,
  ReturnSlot,
  TreeNavigationIntent,
} from "../../tree-navigation";
import { transitionTreeNavigation } from "../../tree-navigation";
import { derive } from "../derive";
import { type AppModel, type OperationContext, withError } from "../model";

export function navigate(
  model: AppModel,
  intent: TreeNavigationIntent,
): AppModel {
  const nav = transitionTreeNavigation(
    model.nav,
    derive(model).navigation,
    intent,
  );
  // An unchanged Model keeps derive's memo for the rest of the message.
  return nav === model.nav ? model : { ...model, nav };
}

export const capturePosition = (
  model: AppModel,
  slot: ReturnSlot,
  preserveSelection?: boolean,
) =>
  navigate(model, {
    type: "capture",
    slot,
    ...(preserveSelection ? { preserveSelection } : {}),
  });

export const restorePosition = (
  model: AppModel,
  slot: ReturnSlot,
  destination?: ReturnDestination,
) =>
  navigate(model, {
    type: "restore",
    slot,
    ...(destination ? { destination } : {}),
  });

/**
 * A Workspace under an active lifecycle stays selectable, but its actions
 * are refused. Returns the refused Model, or null when the caller may act.
 */
export function refuseIfBusy(
  model: AppModel,
  target: LifecycleTarget,
): AppModel | null {
  const entry = lifecycleEntryFor(model.lifecycle, target);
  return entry
    ? withError(model, lifecycleBusyMessage(target.branch, entry.phase))
    : null;
}

/**
 * Claim a Workspace for an operation. `update` applies messages one at a
 * time, so the Model is the claim ledger: two starts can never both see the
 * Workspace as available.
 */
export function claimLifecycle(
  model: AppModel,
  entry: LifecycleEntry,
  context: OperationContext,
): { model: AppModel; key: WorkspaceIdentityKey } | { refused: AppModel } {
  const key = lifecycleIdentityKey(entry);
  const held =
    lifecycleEntryFor(model.lifecycle, entry) ??
    (entry.worktreePath === undefined
      ? [...model.lifecycle.values()].find(
          (current) =>
            current.repoPath === entry.repoPath &&
            !current.isDetached &&
            current.branch === entry.branch,
        )
      : undefined);
  if (held)
    return {
      refused: withError(model, lifecycleBusyMessage(entry.branch, held.phase)),
    };
  // The jump already passed its lifecycle check. A claim must not overtake
  // the asynchronous tmux switch, even if the user changed views meanwhile.
  if (
    model.pendingAgentJumps.some(
      (target) =>
        target.mainRepoPath === entry.repoPath &&
        (entry.worktreePath === undefined
          ? target.branch === entry.branch
          : target.worktreePath === entry.worktreePath),
    )
  )
    return {
      refused: withError(
        model,
        `Switching to a pane in '${entry.branch}' — retry after the jump finishes`,
      ),
    };
  return {
    key,
    model: {
      ...model,
      lifecycle: new Map(model.lifecycle).set(key, entry),
      operations: new Map(model.operations).set(key, context),
    },
  };
}

/** Late phase events after teardown cannot resurrect an entry. */
export function setLifecyclePhase(
  model: AppModel,
  key: WorkspaceIdentityKey,
  phase: LifecycleEntry["phase"],
): AppModel {
  const entry = model.lifecycle.get(key);
  if (!entry) return model;
  return {
    ...model,
    lifecycle: new Map(model.lifecycle).set(key, { ...entry, phase }),
  };
}

export function releaseLifecycle(
  model: AppModel,
  key: WorkspaceIdentityKey,
): AppModel {
  if (!model.lifecycle.has(key) && !model.operations.has(key)) return model;
  const lifecycle = new Map(model.lifecycle);
  lifecycle.delete(key);
  const operations = new Map(model.operations);
  operations.delete(key);
  return { ...model, lifecycle, operations };
}
