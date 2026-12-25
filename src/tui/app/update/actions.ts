import type { WorkspaceIdentityKey } from "../../../services/identities";
import { sameSessionTarget } from "../../../services/session-identity";
import type { AgentListItem } from "../../agent-view";
import {
  type ConfirmMode,
  isAgentClose,
  isAgentConfirmation,
  isConfirmMode,
} from "../../confirm";
import {
  closeRetentionMessage,
  lifecycleBusyMessage,
  type LifecycleEntry,
  lifecycleIdentityKey,
  worktreeLifecycleTarget,
} from "../../lifecycle";
import type { OpenModalResult } from "../../modals/OpenModal";
import { resolveWorktreeSession } from "../../session-utils";
import {
  resolveTreeReturnMode,
  resolveWorktreeTarget,
  worktreeExpansionKey,
} from "../../tree-helpers";
import {
  type AgentCloseAnchor,
  type DetailActivation,
  Mode,
  type RepoInfo,
  type WorktreeInfo,
} from "../../types";
import {
  CancelWait,
  CaptureConfirmation,
  DiscoverClients,
  HandOffSession,
  JumpToPane,
  KillPane,
  OpenPrInBrowser,
  RefreshPrs,
  RegisterProject,
  RemoveProject,
  RunWorkspaceOperation,
  ScanSessions,
  SwitchToSession,
} from "../commands";
import { confirmationSlot, derive } from "../derive";
import type { AppMessage, LifecycleFollowUp } from "../messages";
import {
  type AppModel,
  beginWork,
  clearError,
  endWork,
  type OperationContext,
  withError,
  withMode,
  withReport,
  withReturnMode,
} from "../model";
import type { OperationRequest } from "../operations";
import {
  capturePosition,
  claimLifecycle,
  refuseIfBusy,
  releaseLifecycle,
  restorePosition,
  setLifecyclePhase,
} from "./helpers";
import { type Handlers, to, type Transition } from "./transition";

function startOperation(
  model: AppModel,
  entry: LifecycleEntry,
  request: (entry: LifecycleEntry) => OperationRequest,
  context: OperationContext = { confirm: null },
): Transition {
  if (model.quitting) return to(model);
  const claimed = claimLifecycle(model, entry, context);
  if ("refused" in claimed)
    return to({ ...claimed.refused, confirmPending: null });
  return to(
    claimed.model,
    RunWorkspaceOperation.make({ key: claimed.key, request: request(entry) }),
  );
}

export interface StartWorkspaceTarget {
  readonly repoPath: string;
  readonly branch: string;
  readonly isDetached?: boolean;
  readonly worktreePath: string;
  readonly project: string;
  readonly profile?: string | undefined;
  readonly autoSwitch: boolean;
}

function startWorkspace(
  model: AppModel,
  target: StartWorkspaceTarget,
): Transition {
  return startOperation(
    model,
    {
      operation: "up",
      repoPath: target.repoPath,
      project: target.project,
      branch: target.branch,
      isDetached: target.isDetached,
      worktreePath: target.worktreePath,
      phase: { _tag: "Preparing" },
    },
    (entry) => ({
      kind: "up",
      entry,
      worktreePath: target.worktreePath,
      ...(target.profile ? { profile: target.profile } : {}),
      autoSwitch: target.autoSwitch,
    }),
  );
}

export function jumpToAgent(model: AppModel, item: AgentListItem): Transition {
  const refused = refuseIfBusy(model, item);
  return refused
    ? to(refused)
    : jumpToPane(model, item.paneId, item.sessionTarget);
}

function jumpToPane(
  model: AppModel,
  paneId: string,
  agentTarget?: AgentListItem["sessionTarget"],
): Transition {
  if (model.quitting) return to(model);
  if (!model.client)
    return to(
      agentTarget ? withError(model, "No tmux client selected") : model,
    );
  const next = agentTarget
    ? {
        ...clearError(model),
        pendingAgentJumps: [...model.pendingAgentJumps, agentTarget],
      }
    : model;
  return to(
    beginWork(next),
    JumpToPane.make({ client: model.client, paneId, agentTarget }),
  );
}

export function activateDetail(
  model: AppModel,
  activation: DetailActivation,
): Transition {
  switch (activation.type) {
    case "open-pr":
      return to(
        model,
        OpenPrInBrowser.make({
          repoPath: activation.repoPath,
          number: activation.number,
          ...(activation.url ? { url: activation.url } : {}),
        }),
      );
    case "jump-pane":
      return jumpToPane(model, activation.paneId);
  }
}

export function handleSpaceSwitch(model: AppModel): Transition {
  const { treeItems, selectedWorktree: target } = derive(model);
  const item = treeItems[model.nav.selectedIndex];
  if (!item) return to(model);
  if (item.type === "detail" && item.activation)
    return activateDetail(model, item.activation);
  if (!target) return to(model);
  const { repo, worktree } = target;
  const lifecycleTarget = worktreeLifecycleTarget(repo.repoPath, worktree);
  const refused = refuseIfBusy(model, lifecycleTarget);
  if (refused) return to(refused);
  const {
    name,
    session,
    target: sessionTarget,
  } = resolveWorktreeSession(model.sessions, repo.repoPath, worktree);
  if (session) {
    if (!model.client || model.quitting) return to(model);
    return to(
      beginWork(clearError(model)),
      SwitchToSession.make({
        client: model.client,
        sessionName: name,
        target: sessionTarget,
      }),
    );
  }
  return startWorkspace(clearError(model), {
    ...lifecycleTarget,
    project: repo.project,
    autoSwitch: model.client !== null,
  });
}

/**
 * Opens a Down or Close dialog and records what it confirms, so submitting
 * can detect changes made while the dialog is open.
 */
function openConfirmation(
  model: AppModel,
  mode: Mode,
  { target, session }: ConfirmTarget,
): Transition {
  const next = withMode(model, mode);
  return to(
    next,
    CaptureConfirmation.make({
      modeId: next.modeId,
      target,
      session: session ?? null,
    }),
  );
}

type ConfirmTarget = ReturnType<typeof confirmTarget>;

/** The Workspace fields Down and Close dialogs share, and its session. */
function confirmTarget(
  model: AppModel,
  repo: RepoInfo,
  worktree: WorktreeInfo,
) {
  const { session, target, name } = resolveWorktreeSession(
    model.sessions,
    repo.repoPath,
    worktree,
  );
  const lifecycleTarget = worktreeLifecycleTarget(repo.repoPath, worktree);
  return {
    target,
    session,
    fields: {
      sessionName: name,
      ...lifecycleTarget,
      workspaceKey: worktreeExpansionKey(lifecycleTarget),
      project: repo.project,
    },
  };
}

export function handleDownSelectedWorktree(model: AppModel): Transition {
  const target = derive(model).selectedWorktree;
  if (!target) return to(model);
  const { repo, worktree } = target;
  const confirm = confirmTarget(model, repo, worktree);
  const refused = refuseIfBusy(model, confirm.fields);
  if (refused) return to(refused);
  const captured = withReturnMode(
    capturePosition(model, "down"),
    "confirmDown",
    model.mode.type === "Expanded"
      ? Mode.Expanded(confirm.fields.workspaceKey)
      : Mode.Navigate,
  );
  return openConfirmation(
    captured,
    { type: "ConfirmDown", ...confirm.fields },
    confirm,
  );
}

function handleCloseWorktree(
  model: AppModel,
  repo: RepoInfo,
  worktree: WorktreeInfo,
  agentAnchor?: AgentCloseAnchor,
): Transition {
  const confirm = confirmTarget(model, repo, worktree);
  const refused = refuseIfBusy(model, confirm.fields);
  if (refused) return to(refused);
  const current = model.mode;
  const captured = withReturnMode(
    agentAnchor ? model : capturePosition(model, "close"),
    "confirmClose",
    agentAnchor || current.type === "Navigate"
      ? current
      : current.type === "Expanded"
        ? Mode.Expanded(confirm.fields.workspaceKey)
        : Mode.Navigate,
  );
  return openConfirmation(
    captured,
    {
      type: "ConfirmClose",
      ...(agentAnchor ? { agentAnchor } : {}),
      ...confirm.fields,
      changedFiles: worktree.changedFiles,
    },
    confirm,
  );
}

export function handleCloseSelectedWorktree(model: AppModel): Transition {
  const target = derive(model).selectedWorktree;
  if (
    !target ||
    (model.mode.type === "Navigate" && target.index !== model.nav.selectedIndex)
  )
    return to(model);
  return handleCloseWorktree(model, target.repo, target.worktree);
}

export function prepareRemoveProject(model: AppModel): Transition {
  const { treeItems, selectedRepo } = derive(model);
  if (treeItems[model.nav.selectedIndex]?.type !== "repo") return to(model);
  const repo = model.repos.find(
    (candidate) => candidate.repoPath === selectedRepo?.repoPath,
  );
  if (!repo) return to(model);
  for (const active of model.lifecycle.values())
    if (active.repoPath === repo.repoPath)
      return to(
        withError(model, lifecycleBusyMessage(active.branch, active.phase)),
      );
  const next = capturePosition(
    withReturnMode(clearError(model), "removeProject", model.mode),
    "remove-project",
  );
  return to(
    withMode(next, {
      type: "ConfirmRemoveProject",
      registrationId: repo.id,
      repoPath: repo.repoPath,
      project: repo.project,
    }),
  );
}

export function prepareOpenModal(model: AppModel): Transition {
  const { selectedRepo: repo, selectedWorktree } = derive(model);
  const selected = selectedWorktree?.worktree;
  const base =
    repo?.baseBranch || (selected?.isDetached ? undefined : selected?.branch);
  const next = withReturnMode(
    model,
    "modal",
    resolveTreeReturnMode(model.mode),
  );
  return to(
    withMode(
      {
        ...next,
        openModal: {
          instance: model.nextId,
          base: base ?? "",
          profileNames: repo?.profileNames ?? [],
          project: repo?.project ?? "",
          repoPath: repo?.repoPath ?? "",
        },
        nextId: model.nextId + 1,
      },
      Mode.OpenModal,
    ),
  );
}

export function prepareUpModal(model: AppModel): Transition {
  const target = derive(model).selectedWorktree;
  if (!target) return to(model);
  const { repo, worktree } = target;
  const lifecycleTarget = worktreeLifecycleTarget(repo.repoPath, worktree);
  const refused = refuseIfBusy(model, lifecycleTarget);
  if (refused) return to(refused);
  const workspaceKey = worktreeExpansionKey(lifecycleTarget);
  const next = withReturnMode(
    capturePosition(model, "up"),
    "upModal",
    model.mode.type === "Expanded"
      ? Mode.Expanded(workspaceKey)
      : Mode.Navigate,
  );
  return to(
    withMode(next, {
      type: "UpModal",
      ...lifecycleTarget,
      workspaceKey,
      project: repo.project,
      profileNames: repo.profileNames,
    }),
  );
}

export function prepareAddProjectModal(model: AppModel): Transition {
  return to(
    withMode(
      withReturnMode(model, "modal", resolveTreeReturnMode(model.mode)),
      Mode.AddProjectModal,
    ),
  );
}

function submitOpenModal(model: AppModel, result: OpenModalResult): Transition {
  const context = model.openModal;
  const closed = withMode(
    { ...model, openModal: null },
    model.returnModes.modal,
  );
  if (!context) return to(closed);
  // The entry exists before service.open so a Pending Workspace renders
  // before Git exposes its worktree.
  return startOperation(
    closed,
    {
      operation: "open",
      repoPath: context.repoPath,
      branch: result.branch,
      project: context.project || "unknown",
      phase: { _tag: "Preparing" },
    },
    (entry) => ({ kind: "open", entry, result }),
  );
}

function confirmationReturnMode(model: AppModel, mode: ConfirmMode): Mode {
  switch (mode.type) {
    case "ConfirmAgentKill":
      return model.returnModes.agentKill;
    case "ConfirmKill":
      return Mode.Expanded(mode.workspaceKey);
    case "ConfirmDown":
      return model.returnModes.confirmDown;
    case "ConfirmClose":
    case "ConfirmCloseForce":
      return model.returnModes.confirmClose;
    case "ConfirmRemoveProject":
      return model.returnModes.removeProject;
  }
}

export function returnFromConfirmation(
  model: AppModel,
  mode: ConfirmMode,
): AppModel {
  let next = model;
  if (!isAgentConfirmation(mode))
    next = restorePosition(next, confirmationSlot(mode));
  if (mode.type === "ConfirmKill" || mode.type === "ConfirmAgentKill")
    next = { ...next, paneKillAttempt: next.paneKillAttempt + 1 };
  if (next.confirmPending === mode) next = { ...next, confirmPending: null };
  return withMode(next, confirmationReturnMode(model, mode));
}

export function cancelConfirm(model: AppModel): Transition {
  const { mode } = model;
  if (!isConfirmMode(mode)) return to(model);
  // A confirmed destructive action owns the dialog until its work settles.
  // Leaving now would make it look cancelled while it continues.
  if (model.confirmPending === mode) {
    if (mode.type === "ConfirmRemoveProject") {
      const waiting = derive(model).cancellationTarget;
      if (waiting)
        return to(
          model,
          CancelWait.make({ key: lifecycleIdentityKey(waiting) }),
        );
    }
    return to(model);
  }
  return to(returnFromConfirmation(model, mode));
}

export function submitConfirm(model: AppModel): Transition {
  const { mode } = model;
  if (!isConfirmMode(mode) || model.confirmPending === mode || model.quitting)
    return to(model);
  // Until the capture lands there is nothing to revalidate against.
  if (
    (mode.type === "ConfirmDown" || mode.type === "ConfirmClose") &&
    !mode.confirmation
  )
    return to(model);
  // `settle` closes a dialog whose target is gone after every message, so an
  // open dialog here still has its target.
  const pending: AppModel = { ...clearError(model), confirmPending: mode };
  switch (mode.type) {
    case "ConfirmAgentKill":
    case "ConfirmKill": {
      const attempt = model.paneKillAttempt + 1;
      return to(
        beginWork({ ...pending, paneKillAttempt: attempt }),
        KillPane.make({
          paneId: mode.paneId,
          attempt,
          verify:
            mode.type === "ConfirmAgentKill"
              ? { repos: model.repos, generation: mode.generation }
              : null,
        }),
      );
    }
    case "ConfirmDown":
      return startOperation(
        pending,
        {
          operation: "down",
          shutdownSession: mode.confirmation
            ? mode.confirmation.session
            : { name: mode.sessionName },
          repoPath: mode.repoPath,
          project: mode.project,
          branch: mode.branch,
          isDetached: mode.isDetached,
          worktreePath: mode.worktreePath,
          phase: { _tag: "Preparing" },
        },
        (entry) => ({
          kind: "down",
          entry,
          sessionName: mode.sessionName,
          worktreePath: mode.worktreePath,
          ...(mode.confirmation ? { confirmation: mode.confirmation } : {}),
          activeEntries: [...model.lifecycle.values()],
        }),
        { confirm: mode },
      );
    case "ConfirmClose":
    case "ConfirmCloseForce": {
      const force = mode.type === "ConfirmCloseForce";
      const previousClose = force ? mode.previousClose : undefined;
      const confirmation = force ? undefined : mode.confirmation;
      return startOperation(
        pending,
        {
          operation: "close",
          shutdownSession: confirmation
            ? confirmation.session
            : { name: mode.sessionName },
          repoPath: mode.repoPath,
          project: mode.project,
          branch: mode.branch,
          isDetached: mode.isDetached,
          worktreePath: mode.worktreePath,
          phase: { _tag: "Preparing" },
        },
        (entry) => ({
          kind: "close",
          entry,
          sessionName: mode.sessionName,
          worktreePath: mode.worktreePath,
          force,
          ...(previousClose ? { previousClose } : {}),
          ...(confirmation ? { confirmation } : {}),
          activeEntries: [...model.lifecycle.values()],
        }),
        { confirm: mode },
      );
    }
    case "ConfirmRemoveProject":
      return removeProject(pending, mode);
  }
}

function restoreProjectUi(model: AppModel): AppModel {
  return withMode(
    restorePosition(model, "remove-project"),
    model.returnModes.removeProject,
  );
}

function removeProject(
  model: AppModel,
  {
    repoPath,
    project,
    registrationId,
  }: Extract<Mode, { type: "ConfirmRemoveProject" }>,
): Transition {
  const repo = model.repos.find(
    (candidate) =>
      candidate.repoPath === repoPath && candidate.id === registrationId,
  );
  if (!repo)
    return to(
      withError(
        restoreProjectUi({ ...model, confirmPending: null }),
        `Project '${project}' is no longer registered`,
      ),
    );
  const activeEntries = [...model.lifecycle.values()];
  let next = beginWork(model);
  const keys: WorkspaceIdentityKey[] = [];
  for (const worktree of repo.worktrees) {
    const claimed = claimLifecycle(
      next,
      {
        operation: "down",
        ...worktreeLifecycleTarget(repoPath, worktree),
        project,
        phase: { _tag: "Preparing" },
      },
      { confirm: model.mode },
    );
    if ("refused" in claimed) {
      for (const key of keys) next = releaseLifecycle(next, key);
      return to(
        endWork({
          ...withError(next, `Workspace '${worktree.branch}' is already busy`),
          confirmPending: null,
        }),
      );
    }
    next = claimed.model;
    keys.push(claimed.key);
  }
  return to(next, RemoveProject.make({ repo, keys, activeEntries }));
}

function finishLifecycle(
  model: AppModel,
  message: Extract<AppMessage, { _tag: "FinishedLifecycle" }>,
): Transition {
  const { key, validated, followUp } = message;
  const entry = model.lifecycle.get(key);
  const context = model.operations.get(key);
  let next = releaseLifecycle(model, key);
  if (context?.confirm && next.confirmPending === context.confirm)
    next = { ...next, confirmPending: null };
  if (entry?.operation === "open" && validated) {
    const worktree = validated
      .find((repo) => repo.repoPath === entry.repoPath)
      ?.worktrees.find((wt) => !wt.isDetached && wt.branch === entry.branch);
    if (worktree) {
      const discovered = worktreeExpansionKey(
        worktreeLifecycleTarget(entry.repoPath, worktree),
      );
      if (!next.expandedWorkspaceKeys.has(discovered))
        next = {
          ...next,
          expandedWorkspaceKeys: new Set(next.expandedWorkspaceKeys).add(
            discovered,
          ),
        };
    }
  }
  const messages = [...message.messages];
  // Validation rescans repositories; sessions and the client can change too.
  const observe = [ScanSessions.make(), DiscoverClients.make()] as const;
  if (followUp?.type === "handoff" && !next.quitIssued)
    return to(
      beginWork(next),
      ...observe,
      HandOffSession.make({ followUp, messages }),
    );
  if (followUp?.type === "close-blocked" && entry)
    next = closeBlocked(next, entry, context, followUp, messages);
  return to(
    messages.length > 0 ? withError(next, messages.join("\n")) : next,
    ...observe,
  );
}

/** Force confirmation needs a stable tree and a released lifecycle claim. */
function closeBlocked(
  model: AppModel,
  entry: LifecycleEntry,
  context: OperationContext | undefined,
  followUp: Extract<LifecycleFollowUp, { type: "close-blocked" }>,
  messages: string[],
): AppModel {
  if (model.quitting) {
    messages.push(closeRetentionMessage(entry.branch));
    return model;
  }
  // Avoid replacing a mode the user entered while validation was in flight.
  if (model.mode !== context?.restoredMode) {
    messages.push(
      `Worktree '${entry.branch}' has uncommitted changes — press c to close it with force`,
    );
    return model;
  }
  const worktreePath = entry.worktreePath ?? "";
  const workspaceKey = worktreeExpansionKey(entry);
  const agentAnchor = isAgentClose(context.confirm)
    ? context.confirm.agentAnchor
    : undefined;
  const captured = withReturnMode(
    agentAnchor ? model : capturePosition(model, "close", true),
    "confirmClose",
    model.mode,
  );
  return withMode(captured, {
    type: "ConfirmCloseForce",
    previousClose: followUp.result,
    ...(agentAnchor ? { agentAnchor } : {}),
    sessionName: entry.shutdownSession?.name ?? "",
    branch: entry.branch,
    isDetached: entry.isDetached,
    worktreePath,
    workspaceKey,
    repoPath: entry.repoPath,
    project: entry.project,
  });
}

/** The client moved away; the dialog can close while shutdown continues. */
function movedClientAway(model: AppModel, key: WorkspaceIdentityKey): AppModel {
  const entry = model.lifecycle.get(key);
  const context = model.operations.get(key);
  if (!entry || !context) return model;
  let next: AppModel = {
    ...model,
    confirmPending:
      model.confirmPending === context.confirm ? null : model.confirmPending,
  };
  // The dialog can close on its own first, and another can take its place.
  if (
    model.mode !== context.confirm &&
    model.mode.type !== "Navigate" &&
    model.mode.type !== "Expanded"
  )
    return next;
  if (entry.operation === "down") {
    next = restorePosition(next, "down", "owning-worktree");
    return withMode(next, next.returnModes.confirmDown);
  }
  if (!isAgentClose(context.confirm))
    next = restorePosition(next, "close", "owning-worktree");
  // Concurrent closes can both return to Navigate. Each restored mode is a
  // distinct object so an earlier close cannot open its force prompt over a
  // later one.
  const restoredMode = { ...next.returnModes.confirmClose };
  next = withMode(next, restoredMode);
  return {
    ...next,
    operations: new Map(next.operations).set(key, {
      ...context,
      restoredMode,
    }),
  };
}

function completedPaneKill(
  model: AppModel,
  attempt: number,
  outcome: "killed" | "failed" | "changed",
): AppModel {
  const done = endWork(model);
  const { mode } = done;
  if (attempt !== done.paneKillAttempt) return done;
  if (mode.type !== "ConfirmKill" && mode.type !== "ConfirmAgentKill")
    return done;
  const settled: AppModel = { ...done, confirmPending: null };
  switch (outcome) {
    case "changed":
      return withError(
        returnFromConfirmation(settled, mode),
        "Agent pane changed or could not be verified",
      );
    case "failed":
      return withError(settled, "Failed to kill pane");
    case "killed":
      if (mode.type === "ConfirmAgentKill")
        return returnFromConfirmation(settled, mode);
      return withMode(
        restorePosition(settled, "kill", "owning-worktree"),
        Mode.Expanded(mode.workspaceKey),
      );
  }
}

export const actionHandlers = {
  CapturedConfirmation: (model, { modeId, confirmation, error }) => {
    const { mode } = model;
    if (
      model.modeId !== modeId ||
      (mode.type !== "ConfirmDown" && mode.type !== "ConfirmClose")
    )
      return model;
    if (confirmation) return { ...model, mode: { ...mode, confirmation } };
    return withError(
      returnFromConfirmation(model, mode),
      error ?? "Cannot read the Workspace configuration",
    );
  },
  ChangedLifecyclePhase: (model, { key, phase }) =>
    setLifecyclePhase(model, key, phase),
  MovedClientAway: (model, { key }) => movedClientAway(model, key),
  FinishedLifecycle: finishLifecycle,
  CompletedHandoff: (model, { messages }) =>
    withError(endWork(model), messages.join("\n")),
  CompletedSessionSwitch: (model, { error }) =>
    error ? withError(endWork(model), error) : endWork(model),
  CompletedPaneJump: (model, { outcome, agentTarget }) => {
    const done = endWork(model);
    if (!agentTarget) return done;
    // Several panes can be resolving in the same Workspace at once.
    const index = done.pendingAgentJumps.findIndex((target) =>
      sameSessionTarget(target, agentTarget),
    );
    const next =
      index < 0
        ? done
        : {
            ...done,
            pendingAgentJumps: done.pendingAgentJumps.toSpliced(index, 1),
          };
    switch (outcome) {
      case "switched":
        return next;
      case "failed":
        return withError(next, "Could not switch to agent pane");
      case "timeout":
        return withError(next, "Timed out verifying the agent's tmux session");
    }
  },
  CompletedPaneZoom: (model) => endWork(model),
  CompletedPrOpen: (model, { error }) =>
    error ? withError(model, error) : model,
  CompletedPaneKill: (model, { attempt, outcome }) =>
    completedPaneKill(model, attempt, outcome),
  CompletedProjectRegistration: (model, { path, error }) => {
    const done = endWork(model);
    if (error) return withError(done, error);
    return done.quitting
      ? withReport(done, `Registered project at '${path}'`)
      : done;
  },
  CompletedProjectRemoval: (model, { repoPath, keys, error, warnings }) => {
    const { confirmPending } = model;
    const ownsDialog =
      confirmPending?.type === "ConfirmRemoveProject" &&
      confirmPending.repoPath === repoPath &&
      keys.every(
        (key) => model.operations.get(key)?.confirm === confirmPending,
      );
    let next = endWork(model);
    for (const key of keys) next = releaseLifecycle(next, key);
    if (ownsDialog) {
      next = { ...next, confirmPending: null };
      if (model.mode === confirmPending) next = restoreProjectUi(next);
    }
    const message = error ?? (warnings.length > 0 ? warnings.join("; ") : "");
    return to(
      withError(next, message),
      ScanSessions.make(),
      DiscoverClients.make(),
    );
  },
  SubmittedOpenModal: (model, { result }) => submitOpenModal(model, result),
  CancelledOpenModal: (model) =>
    withMode({ ...model, openModal: null }, model.returnModes.modal),
  RequestedOpenModalPrRefresh: (model, { full, more }) =>
    model.openModal?.repoPath
      ? to(
          model,
          RefreshPrs.make({
            kind: more ? "pickerMore" : full ? "pickerRefresh" : "picker",
            repoPath: model.openModal.repoPath,
          }),
        )
      : model,
  SubmittedUpModal: (model, { profile, autoSwitch }) => {
    const { mode } = model;
    if (mode.type !== "UpModal") return model;
    const next = withMode(
      restorePosition(clearError(model), "up"),
      model.returnModes.upModal,
    );
    return startWorkspace(next, {
      worktreePath: mode.worktreePath,
      repoPath: mode.repoPath,
      project: mode.project,
      branch: mode.branch,
      isDetached: mode.isDetached,
      profile,
      autoSwitch,
    });
  },
  CancelledUpModal: (model) =>
    withMode(restorePosition(model, "up"), model.returnModes.upModal),
  SubmittedAddProjectModal: (model, { path, name, nameManuallyEdited }) => {
    // The modal reports every Submit press; only the first one counts.
    if (model.mode.type !== "AddProjectModal") return model;
    const next = withMode(clearError(model), model.returnModes.modal);
    if (model.quitting) return next;
    return to(
      beginWork(next),
      RegisterProject.make({
        path,
        ...(nameManuallyEdited ? { name } : {}),
      }),
    );
  },
  CancelledAddProjectModal: (model) => withMode(model, model.returnModes.modal),
  ClickedConfirm: (model) => submitConfirm(model),
  ClickedCancelConfirm: (model) => cancelConfirm(model),
} satisfies Partial<Handlers>;

export function closeWorktreeForAgent(
  model: AppModel,
  item: AgentListItem,
): Transition {
  const target = resolveWorktreeTarget(model.repos, item);
  if (!target) return to(model);
  return handleCloseWorktree(clearError(model), target.repo, target.worktree, {
    id: item.id,
    pr: item.pr,
  });
}
