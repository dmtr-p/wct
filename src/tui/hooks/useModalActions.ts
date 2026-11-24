import type { Dispatch, RefObject, SetStateAction } from "react";
import { toWctError } from "../../errors";
import type { WorkspaceIdentityKey } from "../../services/identities";
import { registerProject } from "../../services/project-registration";
import { workspaceSessionTarget } from "../../services/session-identity";
import {
  type WorkspaceOpenResult,
  WorkspaceService,
} from "../../services/workspace-service";
import type { AddProjectModalResult } from "../components/AddProjectModal";
import type { OpenModalResult } from "../components/OpenModal";
import type { UpModalResult } from "../components/UpModal";
import {
  type LifecycleClaims,
  type LifecycleState,
  rejectIfLifecycleActive,
  runLifecycleOperation,
  worktreeLifecycleTarget,
} from "../lifecycle";
import type { TuiLifetime } from "../lifetime";
import { runTuiSilentPromise, tuiRuntime } from "../runtime";
import {
  createSessionHandoff,
  type SessionHandoffDeps,
} from "../session-handoff";
import {
  resolveSelectedWorktreeTarget,
  resolveTreeReturnMode,
  worktreeExpansionKey,
} from "../tree-helpers";
import type { ReturnSlot } from "../tree-navigation";
import { Mode, type TreeItem } from "../types";
import { formatWorkspaceWarning } from "../workspace-warning";
import type { RepoInfo } from "./useRegistry";
import type { StartWorkspaceTarget } from "./useSessionActions";

function discoveredWorkspaceIdentityKey(
  snapshot: readonly RepoInfo[],
  repoPath: string,
  branch: string,
): WorkspaceIdentityKey | undefined {
  if (!repoPath) return undefined;
  for (const repo of snapshot) {
    if (repo.repoPath !== repoPath) continue;
    const worktree = repo.worktrees.find((wt) => wt.branch === branch);
    if (!worktree) continue;
    return worktreeExpansionKey(repo.repoPath, worktree.branch, worktree.path);
  }
  return undefined;
}

export interface ModalActionDeps extends SessionHandoffDeps {
  lifetime?: TuiLifetime;
  treeItems: TreeItem[];
  filteredRepos: RepoInfo[];
  selectedIndex: number;
  mode: Mode;
  openModalRepoProject: string;
  openModalRepoPath: string;
  lifecycle: LifecycleState;
  lifecycleClaims: LifecycleClaims;

  setLifecycle: Dispatch<SetStateAction<LifecycleState>>;
  setMode: (m: Mode) => void;
  captureTreeReturnPosition: (slot: ReturnSlot) => void;
  restoreTreeReturnPosition: (slot: ReturnSlot) => void;
  setOpenModalBase: (v: string | undefined) => void;
  setOpenModalProfiles: (v: string[]) => void;
  setOpenModalRepoProject: (v: string) => void;
  setOpenModalRepoPath: (v: string) => void;

  markWorkspaceDiscovered: (workspaceKey: WorkspaceIdentityKey) => void;

  showActionError: (msg: string) => void;
  clearActionError: () => void;
  startWorkspace: (target: StartWorkspaceTarget) => Promise<void>;
  refreshAll: () => Promise<RepoInfo[] | null>;

  upModalReturnModeRef: RefObject<Mode>;
  modalReturnModeRef: RefObject<Mode>;
}

export function createPrepareOpenModal(deps: ModalActionDeps) {
  return () => {
    deps.modalReturnModeRef.current = resolveTreeReturnMode(deps.mode);
    const selected = deps.treeItems[deps.selectedIndex];
    let base: string | undefined;
    let profiles: string[] = [];
    let project = "";
    let repoPath = "";
    if (selected) {
      const repo = deps.filteredRepos[selected.repoIndex];
      if (repo) {
        profiles = repo.profileNames;
        project = repo.project;
        repoPath = repo.repoPath;
        base = repo.baseBranch;
      }
      if (
        repo &&
        (selected.type === "worktree" || selected.type === "detail")
      ) {
        const wt = repo.worktrees[selected.worktreeIndex];
        if (wt && !base) {
          base = wt.branch;
        }
      }
    }
    deps.setOpenModalBase(base);
    deps.setOpenModalProfiles(profiles);
    deps.setOpenModalRepoProject(project);
    deps.setOpenModalRepoPath(repoPath);
    deps.setMode(Mode.OpenModal);
  };
}

export function createHandleOpen(deps: ModalActionDeps) {
  const sessionHandoff = createSessionHandoff(deps);
  return (opts: OpenModalResult) => {
    deps.setMode(deps.modalReturnModeRef.current);
    const requestedBranch = opts.pr ? undefined : opts.branch;
    const project = deps.openModalRepoProject || "unknown";
    const repoPath = deps.openModalRepoPath;
    const lifecycleTarget = { repoPath, branch: opts.branch };

    // Create the entry before service.open so Pending Workspaces can render
    // before Git exposes their worktrees.
    void runLifecycleOperation<WorkspaceOpenResult>({
      claims: deps.lifecycleClaims,
      setLifecycle: deps.setLifecycle,
      refreshAll: deps.refreshAll,
      showActionError: deps.showActionError,
      entry: {
        operation: "open",
        ...lifecycleTarget,
        project,
        phase: { _tag: "Preparing" },
      },
      run: (reporter) =>
        tuiRuntime.runPromise(
          WorkspaceService.use((service) =>
            service.open({
              branch: requestedBranch,
              base: opts.base,
              cwd: deps.openModalRepoPath || undefined,
              pr: opts.pr,
              profile: opts.profile,
              existing: opts.existing,
              reporter,
            }),
          ),
        ),
      resultWarnings: (result) => result.warnings.map(formatWorkspaceWarning),
      onValidated: (snapshot) => {
        const discovered = discoveredWorkspaceIdentityKey(
          snapshot,
          repoPath,
          opts.branch,
        );
        if (discovered) deps.markWorkspaceDiscovered(discovered);
      },
      afterCleanup: (result) =>
        sessionHandoff({
          lifecycleTarget,
          sessionName: result.sessionName,
          target: workspaceSessionTarget(result.mainRepoPath, {
            path: result.worktreePath,
            branch: result.branch,
          }),
          tmux: result.attempts.tmux,
          autoSwitch: !opts.noAttach,
          wording: { action: "open", completed: "Opened" },
        }),
    });
  };
}

export function createPrepareUpModal(deps: ModalActionDeps) {
  return () => {
    const target = resolveSelectedWorktreeTarget(
      deps.filteredRepos,
      deps.treeItems,
      deps.selectedIndex,
    );
    if (!target) return;
    const { repo, worktree: wt } = target;

    if (
      rejectIfLifecycleActive({
        lifecycle: deps.lifecycle,
        target: worktreeLifecycleTarget(repo.repoPath, wt),
        showActionError: deps.showActionError,
      })
    ) {
      return;
    }

    const workspaceKey = worktreeExpansionKey(
      repo.repoPath,
      wt.branch,
      wt.path,
    );
    deps.captureTreeReturnPosition("up");
    deps.upModalReturnModeRef.current =
      deps.mode.type === "Expanded"
        ? Mode.Expanded(workspaceKey)
        : Mode.Navigate;
    deps.setMode(
      Mode.UpModal({
        worktreePath: wt.path,
        workspaceKey,
        repoPath: repo.repoPath,
        branch: wt.branch,
        project: repo.project,
        profileNames: repo.profileNames,
      }),
    );
  };
}

export function createHandleUpSubmit(deps: ModalActionDeps) {
  return (result: UpModalResult) => {
    if (deps.mode.type !== "UpModal") return;

    const { worktreePath, repoPath, branch, project } = deps.mode;
    deps.clearActionError();
    deps.restoreTreeReturnPosition("up");
    deps.setMode(deps.upModalReturnModeRef.current);

    void deps.startWorkspace({
      worktreePath,
      repoPath,
      project,
      branch,
      ...(result.profile ? { profile: result.profile } : {}),
      autoSwitch: result.autoSwitch,
    });
  };
}

export function createPrepareAddProjectModal(deps: ModalActionDeps) {
  return () => {
    deps.modalReturnModeRef.current = resolveTreeReturnMode(deps.mode);
    deps.setMode(Mode.AddProjectModal);
  };
}

export function createHandleAddProject(deps: ModalActionDeps) {
  return (result: AddProjectModalResult) => {
    if (deps.lifetime?.closing) return;
    deps.clearActionError();
    deps.setMode(deps.modalReturnModeRef.current);
    const run = async () => {
      try {
        await runTuiSilentPromise(
          registerProject({
            path: result.path,
            name: result.nameManuallyEdited ? result.name : undefined,
            forceRename: result.nameManuallyEdited,
            tolerateConfigErrors: true,
          }),
        );
        await deps.refreshAll();
        if (deps.lifetime?.closing)
          deps.lifetime.report(`Registered project at '${result.path}'`);
      } catch (error) {
        deps.showActionError(toWctError(error).message);
      }
    };
    void (deps.lifetime ? deps.lifetime.track(run) : run());
  };
}

export function useModalActions(deps: ModalActionDeps) {
  return {
    prepareOpenModal: createPrepareOpenModal(deps),
    handleOpen: createHandleOpen(deps),
    prepareUpModal: createPrepareUpModal(deps),
    handleUpSubmit: createHandleUpSubmit(deps),
    prepareAddProjectModal: createPrepareAddProjectModal(deps),
    handleAddProject: createHandleAddProject(deps),
  };
}
