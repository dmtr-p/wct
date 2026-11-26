import type { Dispatch, RefObject, SetStateAction } from "react";
import { toWctError } from "../../errors";
import type { WorkspaceIdentityKey } from "../../services/identities";
import {
  findWorkspaceSession,
  workspaceSessionName,
  type WorkspaceSessionTarget,
  workspaceSessionTarget,
} from "../../services/session-identity";
import type { TmuxClient } from "../../services/tmux";
import {
  type WorkspaceCloseResult,
  type WorkspaceDownResult,
  WorkspaceService,
  type WorkspaceUpResult,
} from "../../services/workspace-service";
import {
  captureWorkspaceConfirmation,
  type WorkspaceConfirmation,
} from "../../services/workspace-target";
import {
  closeRetentionMessage,
  type LifecycleClaims,
  type LifecycleState,
  type LifecycleTarget,
  rejectIfLifecycleActive as refuseWhenLifecycleActive,
  runLifecycleOperation,
  worktreeLifecycleTarget,
} from "../lifecycle";
import { tuiRuntime } from "../runtime";
import {
  createSessionHandoff,
  type SessionHandoffDeps,
} from "../session-handoff";
import {
  resolveSessionsHandoff,
  resolveStartActionMessage,
  resolveWorktreeSession,
} from "../session-utils";
import {
  resolveSelectedWorktreeTarget,
  worktreeExpansionKey,
} from "../tree-helpers";
import type { ReturnDestination, ReturnSlot } from "../tree-navigation";
import { Mode, type TreeItem } from "../types";
import { formatWorkspaceWarning } from "../workspace-warning";
import type { RepoInfo, WorktreeInfo } from "./useRegistry";
import type { TmuxClientDiscovery, TmuxSessionInfo } from "./useTmux";

export interface SessionActionDeps extends SessionHandoffDeps {
  treeItems: TreeItem[];
  filteredRepos: RepoInfo[];
  sessions: TmuxSessionInfo[];
  tmuxClient: TmuxClient | null;
  selectedIndex: number;
  mode: Mode;
  lifecycle: LifecycleState;
  lifecycleClaims: LifecycleClaims;

  captureTreeReturnPosition: (
    slot: ReturnSlot,
    preserveSelection?: boolean,
  ) => void;
  restoreTreeReturnPosition: (
    slot: ReturnSlot,
    destination?: ReturnDestination,
  ) => void;
  setMode: (m: Mode) => void;
  modeRef: RefObject<Mode>;
  setLifecycle: Dispatch<SetStateAction<LifecycleState>>;

  showActionError: (msg: string) => void;
  clearActionError: () => void;

  detachClient: (client?: TmuxClient | null) => Promise<boolean>;
  discoverClient: (signal?: AbortSignal) => Promise<TmuxClientDiscovery>;
  refreshSessions: (signal?: AbortSignal) => Promise<TmuxSessionInfo[]>;

  refreshAll: () => Promise<RepoInfo[] | null>;
  confirmDownReturnModeRef: RefObject<Mode>;
  confirmCloseReturnModeRef: RefObject<Mode>;
}

function rejectIfLifecycleActive(
  deps: SessionActionDeps,
  repoPath: string,
  worktree: WorktreeInfo,
): boolean {
  return refuseWhenLifecycleActive({
    lifecycle: deps.lifecycle,
    target: worktreeLifecycleTarget(repoPath, worktree),
    showActionError: deps.showActionError,
  });
}

export function createSwitchClientAway(deps: SessionActionDeps) {
  const switchAwayFromSessions = createSwitchClientAwayFromSessions(deps);
  return (sessionName: string, target?: WorkspaceSessionTarget) =>
    switchAwayFromSessions([sessionName], target ? [target] : undefined);
}

export function createSwitchClientAwayFromSessions(deps: SessionActionDeps) {
  return async (
    sessionNames: readonly string[],
    targets?: readonly WorkspaceSessionTarget[],
  ): Promise<boolean> => {
    try {
      // A session can appear in the refreshed list even if its shutdown
      // releases the claim before both discovery calls return.
      const initialEntries = deps.lifecycleClaims.activeEntries();
      // Attach both rejection handlers before a dependency can throw synchronously.
      const [client, latestSessions] = await Promise.all([
        Promise.resolve().then(() => deps.discoverClient()),
        Promise.resolve().then(() => deps.refreshSessions()),
      ]);
      const excludedFallbacks = new Set<string>();
      for (const entry of [
        ...initialEntries,
        ...deps.lifecycleClaims.activeEntries(),
      ]) {
        if (
          (entry.operation !== "close" && entry.operation !== "down") ||
          entry.worktreePath === undefined
        )
          continue;
        const target = workspaceSessionTarget(entry.repoPath, {
          branch: entry.branch,
          path: entry.worktreePath,
        });
        const owned = findWorkspaceSession(latestSessions, target);
        if (owned) excludedFallbacks.add(owned.name);
        // A session can disappear before discovery reads its ownership.
        const confirmed = entry.shutdownSession;
        if (confirmed?.id && confirmed.server) {
          const listed = latestSessions.find(
            ({ id, server }) =>
              id === confirmed.id && server === confirmed.server,
          );
          if (listed) excludedFallbacks.add(listed.name);
        } else if (!owned && confirmed !== null) {
          excludedFallbacks.add(
            confirmed?.name ?? workspaceSessionName(target),
          );
        }
      }
      const handoff = resolveSessionsHandoff({
        client,
        excludedFallbacks,
        targetSessions: targets
          ? targets.map(
              (target, index) =>
                findWorkspaceSession(latestSessions, target)?.name ??
                sessionNames[index] ??
                workspaceSessionName(target),
            )
          : sessionNames,
        sessions: latestSessions,
      });

      if (handoff.type === "not-needed") {
        return true;
      }

      if (handoff.type === "blocked" || client.type !== "single") {
        return false;
      }

      if (handoff.type === "detach") {
        return await deps.detachClient(client.client);
      }

      return (
        (await deps.switchSession(handoff.sessionName, client.client)) === true
      );
    } catch {
      return false;
    }
  };
}

export interface StartWorkspaceTarget extends LifecycleTarget {
  worktreePath: string;
  project: string;
  profile?: string;
  autoSwitch: boolean;
}

export function createStartWorkspace(deps: SessionActionDeps) {
  const sessionHandoff = createSessionHandoff(deps);

  return (target: StartWorkspaceTarget): Promise<void> =>
    runLifecycleOperation<WorkspaceUpResult>({
      claims: deps.lifecycleClaims,
      setLifecycle: deps.setLifecycle,
      refreshAll: deps.refreshAll,
      showActionError: deps.showActionError,
      entry: {
        operation: "up",
        repoPath: target.repoPath,
        project: target.project,
        branch: target.branch,
        worktreePath: target.worktreePath,
        phase: { _tag: "Preparing" },
      },
      run: (reporter) =>
        tuiRuntime.runPromise(
          WorkspaceService.use((service) =>
            service.up({
              path: target.worktreePath,
              ...(target.profile ? { profile: target.profile } : {}),
              reporter,
            }),
          ),
        ),
      resultWarnings: (result) => {
        const message = resolveStartActionMessage(result);
        return message ? [message] : [];
      },
      afterCleanup: (result) =>
        sessionHandoff({
          lifecycleTarget: target,
          sessionName: result.sessionName,
          target: workspaceSessionTarget(target.repoPath, {
            path: target.worktreePath,
            branch: target.branch,
          }),
          tmux: result.attempts.tmux,
          autoSwitch: target.autoSwitch,
          wording: { action: "start", completed: "Started" },
        }),
    });
}

export function createHandleSpaceSwitch(deps: SessionActionDeps) {
  const startWorkspace = createStartWorkspace(deps);

  return () => {
    const item = deps.treeItems[deps.selectedIndex];
    if (!item) return;

    if (item.type === "detail" && item.action) {
      item.action();
      return;
    }

    const target = resolveSelectedWorktreeTarget(
      deps.filteredRepos,
      deps.treeItems,
      deps.selectedIndex,
    );
    if (!target) return;
    const { repo, worktree: wt } = target;
    if (rejectIfLifecycleActive(deps, repo.repoPath, wt)) return;
    const {
      name: sessionName,
      session,
      target: sessionTarget,
    } = resolveWorktreeSession(deps.sessions, repo.repoPath, wt);
    if (session) {
      if (!deps.tmuxClient) return;
      deps.clearActionError();
      const run = () =>
        deps
          .switchSession(sessionName, undefined, sessionTarget)
          .then((switched) => {
            if (switched === false) {
              deps.showActionError(
                `Failed to switch to tmux session '${sessionName}'`,
              );
            }
          })
          .catch((error) => {
            deps.showActionError(
              `Failed to switch to tmux session '${sessionName}': ${toWctError(error).message}`,
            );
          });
      const lifetime = deps.lifecycleClaims.lifetime;
      if (lifetime?.closing) return;
      void (lifetime ? lifetime.track(run) : run());
    } else {
      deps.clearActionError();
      void startWorkspace({
        worktreePath: wt.path,
        repoPath: repo.repoPath,
        project: repo.project,
        branch: wt.branch,
        autoSwitch: deps.tmuxClient !== null,
      });
    }
  };
}

export function createExecuteDown(deps: SessionActionDeps) {
  const switchClientAway = createSwitchClientAway(deps);

  return async (
    sessionName: string,
    branch: string,
    worktreePath: string,
    repoPath: string,
    project: string,
    confirmation?: WorkspaceConfirmation,
  ) => {
    deps.clearActionError();

    await runLifecycleOperation<WorkspaceDownResult>({
      claims: deps.lifecycleClaims,
      setLifecycle: deps.setLifecycle,
      refreshAll: deps.refreshAll,
      showActionError: deps.showActionError,
      resultWarnings: (result) => result.warnings.map(formatWorkspaceWarning),
      entry: {
        operation: "down",
        shutdownSession: confirmation
          ? confirmation.session
          : { name: sessionName },
        repoPath,
        project,
        branch,
        worktreePath,
        phase: { _tag: "Preparing" },
      },
      run: async (reporter) => {
        const canProceed = await switchClientAway(sessionName, {
          mainRepoPath: repoPath,
          worktreePath,
          branch,
        });
        if (!canProceed) {
          throw new Error(
            "Cannot safely stop the tmux session because the active client could not be moved away",
          );
        }

        deps.restoreTreeReturnPosition("down", "owning-worktree");
        deps.setMode(deps.confirmDownReturnModeRef.current);

        return tuiRuntime.runPromise(
          WorkspaceService.use((service) =>
            service.down({
              path: worktreePath,
              reporter,
              ...(confirmation ? { confirmation } : {}),
            }),
          ),
        );
      },
    });
  };
}

export function createHandleCloseSelectedWorktree(deps: SessionActionDeps) {
  const handleCloseWorktree = createHandleCloseWorktree(deps);
  return () => {
    const target = resolveSelectedWorktreeTarget(
      deps.filteredRepos,
      deps.treeItems,
      deps.selectedIndex,
    );
    if (!target) return;
    handleCloseWorktree(target.repo, target.worktree);
  };
}

export function createHandleCloseWorktree(deps: SessionActionDeps) {
  return (repo: RepoInfo, wt: WorktreeInfo, agentItemId?: string) => {
    if (rejectIfLifecycleActive(deps, repo.repoPath, wt)) return;

    const {
      name: sessionName,
      session,
      target: sessionTarget,
    } = resolveWorktreeSession(deps.sessions, repo.repoPath, wt);
    const workspaceKey = worktreeExpansionKey(
      repo.repoPath,
      wt.branch,
      wt.path,
    );
    if (!agentItemId) deps.captureTreeReturnPosition("close");
    const currentMode = deps.mode;
    deps.confirmCloseReturnModeRef.current =
      agentItemId || currentMode.type === "Navigate"
        ? currentMode
        : currentMode.type === "Expanded"
          ? Mode.Expanded(workspaceKey)
          : Mode.Navigate;
    const mode = Mode.ConfirmClose(
      sessionName,
      wt.branch,
      wt.path,
      workspaceKey,
      repo.repoPath,
      repo.project,
      wt.changedFiles,
      agentItemId,
    );
    try {
      if (mode.type === "ConfirmClose")
        mode.confirmation = captureWorkspaceConfirmation(
          sessionTarget,
          session ?? null,
        );
      deps.setMode(mode);
    } catch (error) {
      deps.showActionError(toWctError(error).message);
    }
  };
}

export function createExecuteClose(deps: SessionActionDeps) {
  const switchClientAway = createSwitchClientAway(deps);

  return async (
    sessionName: string,
    branch: string,
    worktreePath: string,
    workspaceKey: WorkspaceIdentityKey,
    repoPath: string,
    project: string,
    force: boolean,
    agentItemId?: string,
    previousClose?: WorkspaceCloseResult,
    confirmation?: WorkspaceConfirmation,
  ) => {
    deps.clearActionError();
    // Concurrent closes can both return to Navigate. Give each handoff an
    // identity so an earlier close cannot open its force prompt over a later one.
    const restoredMode = { ...deps.confirmCloseReturnModeRef.current };

    await runLifecycleOperation<WorkspaceCloseResult>({
      claims: deps.lifecycleClaims,
      setLifecycle: deps.setLifecycle,
      refreshAll: deps.refreshAll,
      showActionError: deps.showActionError,
      resultWarnings: (result) => result.warnings.map(formatWorkspaceWarning),
      entry: {
        operation: "close",
        shutdownSession: confirmation
          ? confirmation.session
          : { name: sessionName },
        repoPath,
        project,
        branch,
        worktreePath,
        phase: { _tag: "Preparing" },
      },
      run: async (reporter) => {
        const canProceed = await switchClientAway(sessionName, {
          mainRepoPath: repoPath,
          worktreePath,
          branch,
        });
        if (!canProceed) {
          throw new Error(
            "Cannot safely close the worktree because the active tmux client could not be moved away",
          );
        }

        if (!agentItemId)
          deps.restoreTreeReturnPosition("close", "owning-worktree");
        deps.modeRef.current = restoredMode;
        deps.setMode(restoredMode);

        return tuiRuntime.runPromise(
          WorkspaceService.use((service) =>
            previousClose
              ? service.retryCloseRemoval(previousClose, { reporter })
              : service.close(
                  force
                    ? {
                        path: worktreePath,
                        cwd: repoPath,
                        force,
                        reporter,
                        ...(confirmation ? { confirmation } : {}),
                      }
                    : {
                        path: worktreePath,
                        cwd: repoPath,
                        reporter,
                        ...(confirmation ? { confirmation } : {}),
                      },
                ),
          ),
        );
      },
      // Force confirmation needs a stable tree and a released lifecycle claim.
      afterCleanup: async (result) => {
        if (result.status !== "blocked_by_changes") return undefined;
        if (
          deps.lifecycleClaims.lifetime?.closing ||
          deps.isPresentationActive?.() === false
        ) {
          return closeRetentionMessage(branch);
        }
        // Avoid replacing a mode the user entered while validation was in flight.
        if (deps.modeRef.current !== restoredMode) {
          return `Worktree '${branch}' has uncommitted changes — press c to close it with force`;
        }
        if (!agentItemId) deps.captureTreeReturnPosition("close", true);
        const forceMode = Mode.ConfirmCloseForce(
          sessionName,
          branch,
          worktreePath,
          workspaceKey,
          repoPath,
          project,
          agentItemId,
        );
        if (forceMode.type === "ConfirmCloseForce")
          forceMode.previousClose = result;
        deps.confirmCloseReturnModeRef.current = restoredMode;
        // Quit can arrive before React commits the deferred confirmation.
        deps.modeRef.current = forceMode;
        deps.setMode(forceMode);
        return undefined;
      },
    });
  };
}

export function createHandleDownSelectedWorktree(deps: SessionActionDeps) {
  return () => {
    const target = resolveSelectedWorktreeTarget(
      deps.filteredRepos,
      deps.treeItems,
      deps.selectedIndex,
    );
    if (!target) return;
    const { repo, worktree: wt } = target;

    if (rejectIfLifecycleActive(deps, repo.repoPath, wt)) return;

    const {
      name: sessionName,
      session,
      target: sessionTarget,
    } = resolveWorktreeSession(deps.sessions, repo.repoPath, wt);
    const workspaceKey = worktreeExpansionKey(
      repo.repoPath,
      wt.branch,
      wt.path,
    );
    deps.captureTreeReturnPosition("down");
    deps.confirmDownReturnModeRef.current =
      deps.mode.type === "Expanded"
        ? Mode.Expanded(workspaceKey)
        : Mode.Navigate;
    const mode = Mode.ConfirmDown({
      sessionName,
      branch: wt.branch,
      worktreePath: wt.path,
      workspaceKey,
      repoPath: repo.repoPath,
      project: repo.project,
    });
    try {
      if (mode.type === "ConfirmDown")
        mode.confirmation = captureWorkspaceConfirmation(
          sessionTarget,
          session ?? null,
        );
      deps.setMode(mode);
    } catch (error) {
      deps.showActionError(toWctError(error).message);
    }
  };
}

export function useSessionActions(deps: SessionActionDeps) {
  return {
    switchClientAwayFromSessions: createSwitchClientAwayFromSessions(deps),
    startWorkspace: createStartWorkspace(deps),
    handleSpaceSwitch: createHandleSpaceSwitch(deps),
    handleCloseSelectedWorktree: createHandleCloseSelectedWorktree(deps),
    handleCloseWorktree: createHandleCloseWorktree(deps),
    executeClose: createExecuteClose(deps),
    handleDownSelectedWorktree: createHandleDownSelectedWorktree(deps),
    executeDown: createExecuteDown(deps),
  };
}
