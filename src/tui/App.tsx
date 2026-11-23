import { Box, type Key, render, Text, useApp, useWindowSize } from "ink";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { WorkspaceIdentityKey } from "../services/identities";
import { AddProjectModal } from "./components/AddProjectModal";
import { AgentsView } from "./components/AgentsView";
import {
  confirmModalRowCount,
  type ConfirmMode,
  isConfirmMode,
} from "./components/ConfirmModal";
import { OpenModal } from "./components/OpenModal";
import { PrActionsModal } from "./components/PrActionsModal";
import { ShortcutsModal } from "./components/ShortcutsModal";
import { StatusBar, statusBarRowCount } from "./components/StatusBar";
import { TreeView } from "./components/TreeView";
import { UpModal } from "./components/UpModal";
import { getHeaderLayout } from "./header";
import { useActionError } from "./hooks/useActionError";
import { useAgents, verifyAgentGeneration } from "./hooks/useAgents";
import { useGitHub } from "./hooks/useGitHub";
import { useGuardedInput } from "./hooks/useGuardedInput";
import { useModalActions } from "./hooks/useModalActions";
import { useMouse } from "./hooks/useMouse";
import { usePrActions } from "./hooks/usePrActions";
import { useProjectActions } from "./hooks/useProjectActions";
import { useRefresh } from "./hooks/useRefresh";
import type { RepoInfo } from "./hooks/useRegistry";
import { useRegistry } from "./hooks/useRegistry";
import { useSessionActions } from "./hooks/useSessionActions";
import { useTextEditing } from "./hooks/useTextEditing";
import { useTmux } from "./hooks/useTmux";
import { useTreeNavigation } from "./hooks/useTreeNavigation";
import { executeConfirmKill } from "./input/confirm-kill";
import type { ExpandedContext } from "./input/expanded";
import { handleExpandedInput } from "./input/expanded";
import {
  detectDoubleClick,
  HEADER_OFFSET,
  isAddProjectButtonPress,
  isAddProjectButtonTarget,
  isViewToggleButtonTarget,
  type MouseClickHistory,
  mouseClickTargetId,
  type MouseEvent,
  resolveHoverItemIndex,
  resolveMouseAction,
  resolveTreeDoubleClickAction,
} from "./input/mouse";
import type { NavigateContext } from "./input/navigate";
import { handleNavigateInput } from "./input/navigate";
import { createTerminalInput } from "./input/terminal-input";
import {
  closeRetentionMessage,
  createLifecycleClaims,
  isLifecycleActive,
  lifecycleIdentityKey,
  workspaceIdentityKey,
  worktreeWaitCancellationTarget,
} from "./lifecycle";
import type { LifecycleState } from "./lifecycle";
import {
  createTuiLifetime,
  runTuiInvocation,
  type TuiLifetime,
} from "./lifetime";
import { bindTuiRuntime, createTuiRuntime } from "./runtime";
import { workspacePaneMap } from "./session-utils";
import {
  buildTreeItems,
  buildTreeRows,
  detachedPathsWithSharedNames,
  findOwningWorktreeIndex,
  insertConfirmationRows,
  isWorktreeEffectivelyExpanded,
  isWorktreeLifecycleActive,
  reconcileExpandedWorkspaceKeys,
  resolveConfirmationAnchorItemIndex,
  resolveStatusBarProps,
  resolveTreeReturnMode,
  treeItemId,
  worktreeExpansionKey,
  worktreeLabel,
} from "./tree-helpers";
import type {
  ReturnDestination,
  ReturnSlot,
  TreeNavigationSnapshot,
} from "./tree-navigation";
import { Mode } from "./types";
import { toSingleLine } from "./utils/truncate";

// Share the chrome height with mouse hit-testing so viewport rows align.
const TOP_CHROME_ROWS = HEADER_OFFSET;

interface ConfirmationReturnContext {
  slot: ReturnSlot;
  returnMode: Mode;
}

export function App({
  lifetime: suppliedLifetime,
}: { lifetime?: TuiLifetime } = {}) {
  const [lifetime] = useState(
    () => suppliedLifetime ?? createTuiLifetime(async () => {}),
  );
  const presentationMounted = useRef(true);
  const presentationEnded = useRef<(() => void) | undefined>(undefined);
  const [presentationEnd] = useState(
    () =>
      new Promise<void>((resolve) => {
        presentationEnded.current = resolve;
      }),
  );
  const { exit, waitUntilRenderFlush } = useApp();
  const { columns: termCols, rows: termRows } = useWindowSize();
  const { disableMouse } = useMouse();
  const [quitting, setQuitting] = useState(false);
  const { repos, loading, refresh: refreshRegistry } = useRegistry();
  const {
    prData,
    associations,
    setExplicit: setExplicitPr,
    clearExplicit: clearExplicitPr,
    openPrs,
    errors: githubErrors,
    refresh: refreshGitHub,
    refreshCurrent: refreshGitHubCurrent,
    refreshAfterCurrent: refreshGitHubAfterCurrent,
    refreshingProjects,
  } = useGitHub(repos);
  const {
    client: tmuxClient,
    sessions,
    panes: sessionPanes,
    error: tmuxError,
    switchSession,
    detachClient,
    jumpToPane: untrackedJumpToPane,
    zoomPane: untrackedZoomPane,
    killPane,
    refreshSessions,
    discoverClient,
  } = useTmux();
  // Track direct input actions; lifecycle handoffs remain inside their existing drain.
  const jumpToPane = useCallback(
    (paneId: string) => {
      if (lifetime.closing) return Promise.resolve(false);
      return lifetime.track(() => untrackedJumpToPane(paneId));
    },
    [lifetime, untrackedJumpToPane],
  );
  const zoomPane = useCallback(
    (paneId: string) => {
      if (lifetime.closing) return Promise.resolve(false);
      return lifetime.track(() => untrackedZoomPane(paneId));
    },
    [lifetime, untrackedZoomPane],
  );
  const panes = useMemo(
    () => workspacePaneMap(repos, sessions, sessionPanes),
    [repos, sessions, sessionPanes],
  );
  const agents = useAgents(repos, sessions);
  const [agentsView, setAgentsView] = useState(false);
  const [isViewToggleHovered, setIsViewToggleHovered] = useState(false);

  const navigation = useTreeNavigation(() => navigationSnapshot);
  const dispatchTreeNavigation = navigation.dispatch;
  const selectedIndex = navigation.selectedIndex;
  const selectTreeItem = useCallback(
    (itemIndex: number) =>
      dispatchTreeNavigation({ type: "select", itemIndex }),
    [dispatchTreeNavigation],
  );
  const captureTreeReturnPosition = useCallback(
    (slot: ReturnSlot, preserveSelection?: boolean) =>
      dispatchTreeNavigation({ type: "capture", slot, preserveSelection }),
    [dispatchTreeNavigation],
  );
  const restoreTreeReturnPosition = useCallback(
    (slot: ReturnSlot, destination?: ReturnDestination) =>
      dispatchTreeNavigation({ type: "restore", slot, destination }),
    [dispatchTreeNavigation],
  );
  const [openModalBase, setOpenModalBase] = useState<string | undefined>();
  const [openModalProfiles, setOpenModalProfiles] = useState<string[]>([]);
  const [openModalRepoProject, setOpenModalRepoProject] = useState("");
  const [openModalRepoPath, setOpenModalRepoPath] = useState("");
  const [mode, setMode] = useState<Mode>(Mode.Navigate);
  // Async continuations must read the current mode after awaiting.
  const modeRef = useRef<Mode>(mode);
  const [expandedWorkspaceKeys, setExpandedWorkspaceKeys] = useState<
    Set<WorkspaceIdentityKey>
  >(new Set());
  const [expandedPrKeys, setExpandedPrKeys] = useState<Set<string>>(new Set());
  const setPrExpanded = useCallback((key: string, expanded: boolean) => {
    setExpandedPrKeys((previous) => {
      if (previous.has(key) === expanded) return previous;
      const next = new Set(previous);
      if (expanded) next.add(key);
      else next.delete(key);
      return next;
    });
  }, []);
  const [searchQuery, setSearchQuery] = useState("");
  const searchEditing = useTextEditing(
    searchQuery,
    setSearchQuery,
    mode.type === "Search",
  );
  const [isAddProjectButtonHovered, setIsAddProjectButtonHovered] =
    useState(false);
  const [lastHoverPosition, setLastHoverPosition] = useState<{
    col: number;
    row: number;
  } | null>(null);
  const {
    actionError,
    showActionError: displayActionError,
    clearActionError,
  } = useActionError();
  const showActionError = useCallback(
    (message: string) => {
      if (lifetime.closing || !presentationMounted.current)
        lifetime.report(message);
      if (presentationMounted.current) displayActionError(message);
    },
    [lifetime, displayActionError],
  );
  const prActions = usePrActions({
    lifetime,
    mode,
    setMode,
    showActionError,
    refresh: refreshGitHub,
    refreshAfterCurrent: refreshGitHubAfterCurrent,
    setExplicit: setExplicitPr,
    clearExplicit: clearExplicitPr,
  });
  const { menu: prMenu, outcome: prOutcome } = prActions;
  const [lifecycle, setLifecycle] = useState<LifecycleState>(new Map());
  // Tmux handoff must wait until progress-row removal reaches the terminal.
  const lifecycleRef = useRef(lifecycle);
  const lifecycleCleanupWaitersRef = useRef<
    Map<WorkspaceIdentityKey, Set<() => void>>
  >(new Map());
  const waitForLifecyclePresentationCleanup = useCallback(
    async (
      repoPath: string,
      branch: string,
      worktreePath?: string,
    ): Promise<boolean> => {
      if (!presentationMounted.current) return false;
      const key = lifecycleIdentityKey(repoPath, branch, worktreePath);
      if (lifecycleRef.current.has(key)) {
        await new Promise<void>((resolve) => {
          const waiters = lifecycleCleanupWaitersRef.current.get(key);
          if (waiters) {
            waiters.add(resolve);
          } else {
            lifecycleCleanupWaitersRef.current.set(key, new Set([resolve]));
          }
        });
      }
      // A React commit can precede Ink's throttled stdout write.
      if (!presentationMounted.current) return false;
      await Promise.race([waitUntilRenderFlush(), presentationEnd]);
      return presentationMounted.current;
    },
    [waitUntilRenderFlush, presentationEnd],
  );
  const lifecycleClaimsRef = useRef(createLifecycleClaims(lifetime));
  const lifecycleClaims = lifecycleClaimsRef.current;
  const reportedForceClose = useRef<Mode | undefined>(undefined);
  const reportPendingForceClose = useCallback(() => {
    const current = modeRef.current;
    if (
      current.type !== "ConfirmCloseForce" ||
      reportedForceClose.current === current
    )
      return;
    // A submitted force retry owns its own outcome; an idle dialog has none.
    if (
      lifecycleClaims.active(
        current.repoPath,
        current.branch,
        current.worktreePath,
      )
    )
      return;
    reportedForceClose.current = current;
    lifetime.report(closeRetentionMessage(current.branch));
  }, [lifetime, lifecycleClaims]);
  const requestQuit = () => {
    reportPendingForceClose();
    setQuitting(true);
    void lifetime.quit().then(() => {
      disableMouse();
      exit();
    });
  };
  useLayoutEffect(
    () => () => {
      void lifetime.quit();
      reportPendingForceClose();
      presentationMounted.current = false;
      presentationEnded.current?.();
      for (const waiters of lifecycleCleanupWaitersRef.current.values()) {
        for (const resolve of waiters) resolve();
      }
      lifecycleCleanupWaitersRef.current.clear();
    },
    [lifetime, reportPendingForceClose],
  );
  const confirmDownReturnModeRef = useRef<Mode>(Mode.Navigate);
  const agentKillReturnModeRef = useRef<Mode>(Mode.Navigate);
  const confirmCloseReturnModeRef = useRef<Mode>(Mode.Navigate);
  const confirmRemoveProjectReturnModeRef = useRef<Mode>(Mode.Navigate);
  const upModalReturnModeRef = useRef<Mode>(Mode.Navigate);
  const searchReturnModeRef = useRef<Mode>(Mode.Navigate);
  const shortcutsReturnModeRef = useRef<Mode>(Mode.Navigate);
  const modalReturnModeRef = useRef<Mode>(Mode.Navigate);
  const confirmPendingRef = useRef(false);
  const [isPaneKillPending, setIsPaneKillPending] = useState(false);
  const confirmKillAttemptRef = useRef(0);
  const lastMouseClickRef = useRef<MouseClickHistory | null>(null);

  const confirmationReturnContext = useCallback(
    (confirmMode: ConfirmMode): ConfirmationReturnContext => {
      switch (confirmMode.type) {
        case "ConfirmAgentKill":
          return { slot: "kill", returnMode: agentKillReturnModeRef.current };
        case "ConfirmKill":
          return {
            slot: "kill",
            returnMode: Mode.Expanded(confirmMode.workspaceKey),
          };
        case "ConfirmDown":
          return {
            slot: "down",
            returnMode: confirmDownReturnModeRef.current,
          };
        case "ConfirmClose":
        case "ConfirmCloseForce":
          return {
            slot: "close",
            returnMode: confirmCloseReturnModeRef.current,
          };
        case "ConfirmRemoveProject":
          return {
            slot: "remove-project",
            returnMode: confirmRemoveProjectReturnModeRef.current,
          };
      }
    },
    [],
  );

  const returnFromConfirmation = useCallback(
    (confirmMode: ConfirmMode) => {
      const context = confirmationReturnContext(confirmMode);
      if (
        confirmMode.type !== "ConfirmAgentKill" &&
        !(
          (confirmMode.type === "ConfirmClose" ||
            confirmMode.type === "ConfirmCloseForce") &&
          confirmMode.agentItemId
        )
      )
        restoreTreeReturnPosition(context.slot);
      if (
        confirmMode.type === "ConfirmKill" ||
        confirmMode.type === "ConfirmAgentKill"
      ) {
        confirmKillAttemptRef.current += 1;
        confirmPendingRef.current = false;
        setIsPaneKillPending(false);
      }
      setMode(context.returnMode);
    },
    [confirmationReturnContext, restoreTreeReturnPosition],
  );

  const detachedPaths = useMemo(
    () => detachedPathsWithSharedNames(repos),
    [repos],
  );
  const filteredRepos = useMemo(() => {
    if (!searchQuery) return repos;
    const q = searchQuery.toLowerCase();
    return repos
      .map((repo) => ({
        ...repo,
        worktrees: repo.worktrees.filter(
          (wt) =>
            worktreeLabel(wt.branch, wt.path).toLowerCase().includes(q) ||
            (wt.branch === "(detached)" && wt.path.toLowerCase().includes(q)) ||
            repo.project.toLowerCase().includes(q),
        ),
      }))
      .filter(
        (repo) =>
          repo.worktrees.length > 0 || repo.project.toLowerCase().includes(q),
      );
  }, [repos, searchQuery]);

  useLayoutEffect(() => {
    modeRef.current = mode;
  }, [mode]);

  useLayoutEffect(() => {
    lifecycleRef.current = lifecycle;
  }, [lifecycle]);

  useEffect(() => {
    for (const [key, waiters] of lifecycleCleanupWaitersRef.current) {
      if (lifecycle.has(key)) continue;
      lifecycleCleanupWaitersRef.current.delete(key);
      for (const resolve of waiters) resolve();
    }
  }, [lifecycle]);

  useEffect(() => {
    setExpandedWorkspaceKeys((previous) =>
      reconcileExpandedWorkspaceKeys(previous, repos),
    );
  }, [repos]);

  useEffect(() => {
    if (
      mode.type !== "Expanded" ||
      expandedWorkspaceKeys.has(mode.workspaceKey)
    ) {
      return;
    }
    const remainingKey = expandedWorkspaceKeys.values().next().value;
    setMode(
      typeof remainingKey === "string"
        ? Mode.Expanded(remainingKey)
        : Mode.Navigate,
    );
  }, [expandedWorkspaceKeys, mode]);

  const treeItems = useMemo(
    () =>
      buildTreeItems({
        repos: filteredRepos,
        expandedWorkspaceKeys,
        lifecycle,
        prData,
        associations,
        expandedPrKeys,
        panes,
        agents: agents.observations,
        jumpToPane: (paneId) => {
          void jumpToPane(paneId);
        },
      }),
    [
      filteredRepos,
      expandedWorkspaceKeys,
      lifecycle,
      prData,
      associations,
      expandedPrKeys,
      panes,
      agents.observations,
      jumpToPane,
    ],
  );

  const statusBarProps = resolveStatusBarProps({
    mode,
    items: treeItems,
    selectedIndex,
    repos: filteredRepos,
  });
  const selectedWorktreeIndex = findOwningWorktreeIndex(
    treeItems,
    selectedIndex,
  );
  const selectedWorktree =
    selectedWorktreeIndex === null
      ? undefined
      : treeItems[selectedWorktreeIndex];
  const selectedWorktreeRepo =
    selectedWorktree?.type === "worktree"
      ? filteredRepos[selectedWorktree.repoIndex]
      : undefined;
  const selectedWorktreeData =
    selectedWorktree?.type === "worktree"
      ? selectedWorktreeRepo?.worktrees[selectedWorktree.worktreeIndex]
      : undefined;
  const canCollapse = Boolean(
    selectedWorktreeRepo &&
    selectedWorktreeData &&
    !isLifecycleActive(
      lifecycle,
      selectedWorktreeRepo.repoPath,
      selectedWorktreeData.branch,
      selectedWorktreeData.path,
    ) &&
    isWorktreeEffectivelyExpanded({
      expandedWorkspaceKeys,
      lifecycle,
      repoPath: selectedWorktreeRepo.repoPath,
      branch: selectedWorktreeData.branch,
      worktreePath: selectedWorktreeData.path,
    }),
  );

  const repoError =
    !agentsView && statusBarProps.selectedProject
      ? githubErrors.get(
          filteredRepos[treeItems[selectedIndex]?.repoIndex ?? -1]?.repoPath ??
            "",
        )
      : undefined;

  // The shared visual-row model drives both windowing here and the row-by-row
  // render in TreeView. Logical items are not 1:1 with terminal rows.
  const baseRows = useMemo(
    () =>
      buildTreeRows({
        items: treeItems,
        repos: filteredRepos,
        expandedWorkspaceKeys,
        lifecycle,
        maxWidth: termCols,
      }),
    [treeItems, filteredRepos, expandedWorkspaceKeys, lifecycle, termCols],
  );

  const agentKillMode = mode.type === "ConfirmAgentKill" ? mode : null;
  const agentCloseMode =
    (mode.type === "ConfirmClose" || mode.type === "ConfirmCloseForce") &&
    mode.agentItemId
      ? mode
      : null;
  const agentConfirmationMode = agentKillMode ?? agentCloseMode;
  const agentConfirmationItemId =
    agentKillMode?.itemId ?? agentCloseMode?.agentItemId;
  const confirmationMode =
    isConfirmMode(mode) && !agentConfirmationMode ? mode : null;
  const agentCloseTargetExists = agentCloseMode
    ? repos.some(
        (repo) =>
          repo.repoPath === agentCloseMode.repoPath &&
          repo.worktrees.some(
            (wt) =>
              wt.path === agentCloseMode.worktreePath &&
              wt.branch === agentCloseMode.branch,
          ),
      )
    : false;
  const confirmationWidth = Math.min(termCols, 60);
  const confirmationAnchorItemIndex = useMemo(
    () => resolveConfirmationAnchorItemIndex(mode, treeItems, filteredRepos),
    [mode, treeItems, filteredRepos],
  );
  const rows = useMemo(() => {
    if (!confirmationMode || confirmationAnchorItemIndex === null) {
      return baseRows;
    }
    return insertConfirmationRows(
      baseRows,
      confirmationAnchorItemIndex,
      confirmModalRowCount(confirmationMode, confirmationWidth),
    );
  }, [
    baseRows,
    confirmationMode,
    confirmationAnchorItemIndex,
    confirmationWidth,
  ]);

  const bottomChromeRowsForRepoError = (hasRepoError: boolean) =>
    statusBarRowCount(mode, hasRepoError) +
    (tmuxError || actionError ? 1 : 0) +
    (prOutcome ? 1 : 0);
  const bottomChromeRows = bottomChromeRowsForRepoError(Boolean(repoError));

  const viewportRows = Math.max(
    0,
    termRows - TOP_CHROME_ROWS - bottomChromeRows,
  );

  const navigationSnapshot: TreeNavigationSnapshot = {
    items: treeItems,
    repos: filteredRepos,
    rows,
    viewportRows,
    viewportRowsForSelection: (itemIndex) => {
      const targetRepoPath =
        filteredRepos[treeItems[itemIndex]?.repoIndex ?? -1]?.repoPath;
      const hasRepoError = Boolean(
        targetRepoPath && githubErrors.get(targetRepoPath),
      );
      return Math.max(
        0,
        termRows - TOP_CHROME_ROWS - bottomChromeRowsForRepoError(hasRepoError),
      );
    },
    searchQuery,
    lifecycle,
    confirming: confirmationMode !== null,
    confirmationSlot: confirmationMode
      ? confirmationReturnContext(confirmationMode).slot
      : null,
  };
  const effectiveScrollOffset =
    navigation.effectiveScrollOffset(navigationSnapshot);

  // Derived from the last raw pointer position rather than stored directly,
  // so a mode change or tree reshape with no intervening mouse move can't
  // leave a stale row hovered.
  const hoveredItemIndex = useMemo(() => {
    if (!lastHoverPosition) return null;
    return resolveHoverItemIndex(
      { kind: "move", col: lastHoverPosition.col, row: lastHoverPosition.row },
      {
        mode,
        rows,
        effectiveScrollOffset,
        viewportRows,
        treeItems,
        repos: filteredRepos,
      },
    );
  }, [
    lastHoverPosition,
    mode,
    rows,
    effectiveScrollOffset,
    viewportRows,
    treeItems,
    filteredRepos,
  ]);

  useEffect(() => {
    if (!confirmationMode || confirmationAnchorItemIndex !== null) return;
    returnFromConfirmation(confirmationMode);
  }, [confirmationMode, confirmationAnchorItemIndex, returnFromConfirmation]);

  useEffect(() => {
    if (agentCloseMode && !agentCloseTargetExists && !confirmPendingRef.current)
      returnFromConfirmation(agentCloseMode);
  }, [agentCloseMode, agentCloseTargetExists, returnFromConfirmation]);

  useEffect(() => {
    if (mode.type !== "ConfirmAgentKill" || isPaneKillPending) return;
    if (agents.observations.get(mode.paneId)?.generation !== mode.generation)
      returnFromConfirmation(mode);
  }, [agents.observations, mode, isPaneKillPending, returnFromConfirmation]);

  const refreshAll = useCallback(async (): Promise<RepoInfo[] | null> => {
    const [refreshedRepos] = await Promise.all([
      refreshRegistry(),
      refreshSessions(),
      discoverClient(),
    ]);
    return refreshedRepos;
  }, [refreshRegistry, refreshSessions, discoverClient]);

  const pollRefresh = useCallback(async (): Promise<void> => {
    await refreshAll();
  }, [refreshAll]);

  useRefresh(pollRefresh);

  const expandWorktree = useCallback((workspaceKey: WorkspaceIdentityKey) => {
    setExpandedWorkspaceKeys((previous) => {
      const next = new Set(previous);
      next.add(workspaceKey);
      return next;
    });
    setMode(Mode.Expanded(workspaceKey));
  }, []);

  const collapseWorktree = useCallback((workspaceKey: WorkspaceIdentityKey) => {
    setExpandedWorkspaceKeys((previous) => {
      if (!previous.has(workspaceKey)) return previous;
      const next = new Set(previous);
      next.delete(workspaceKey);
      return next;
    });
  }, []);

  const markWorkspaceDiscovered = useCallback(
    (workspaceKey: WorkspaceIdentityKey) => {
      setExpandedWorkspaceKeys((previous) => {
        if (previous.has(workspaceKey)) return previous;
        const next = new Set(previous);
        next.add(workspaceKey);
        return next;
      });
    },
    [],
  );

  const openModalPRList = useMemo(() => {
    return openPrs.get(openModalRepoPath) ?? [];
  }, [openPrs, openModalRepoPath]);

  const openModalOnRefresh = useCallback(
    (signal?: AbortSignal, full = false) => {
      void (full ? refreshGitHub : refreshGitHubCurrent)(
        openModalRepoPath,
        signal,
      );
    },
    [refreshGitHub, refreshGitHubCurrent, openModalRepoPath],
  );

  const sessionActions = useSessionActions({
    treeItems,
    filteredRepos,
    sessions,
    selectedIndex,
    mode,
    lifecycle,
    lifecycleClaims,
    captureTreeReturnPosition,
    restoreTreeReturnPosition,
    setMode,
    modeRef,
    setLifecycle,
    waitForLifecyclePresentationCleanup,
    isPresentationActive: () => presentationMounted.current,
    showActionError,
    clearActionError,
    switchSession,
    detachClient,
    discoverClient,
    refreshSessions,
    refreshAll,
    confirmDownReturnModeRef,
    confirmCloseReturnModeRef,
  });

  const modalActions = useModalActions({
    lifetime,
    treeItems,
    filteredRepos,
    selectedIndex,
    mode,
    openModalRepoProject,
    openModalRepoPath,
    lifecycle,
    lifecycleClaims,
    setLifecycle,
    setMode,
    captureTreeReturnPosition,
    restoreTreeReturnPosition,
    setOpenModalBase,
    setOpenModalProfiles,
    setOpenModalRepoProject,
    setOpenModalRepoPath,
    markWorkspaceDiscovered,
    waitForLifecyclePresentationCleanup,
    isPresentationActive: () => presentationMounted.current,
    showActionError,
    clearActionError,
    switchSession,
    discoverClient,
    startWorkspace: sessionActions.startWorkspace,
    refreshAll,
    upModalReturnModeRef,
    modalReturnModeRef,
  });

  const projectActions = useProjectActions({
    lifetime,
    treeItems,
    filteredRepos,
    repos,
    selectedIndex,
    mode,
    lifecycle,
    lifecycleClaims,
    setLifecycle,
    captureTreeReturnPosition,
    restoreTreeReturnPosition,
    setMode,
    showActionError,
    clearActionError,
    refreshAll,
    switchClientAwayFromSessions: sessionActions.switchClientAwayFromSessions,
    confirmRemoveProjectReturnModeRef,
  });

  const setTreeInputMode = useCallback(
    (nextMode: Mode) => {
      if (nextMode.type === "Search") {
        searchReturnModeRef.current = resolveTreeReturnMode(mode);
      }
      setMode(nextMode);
    },
    [mode],
  );

  const navCtx: NavigateContext = {
    treeItems,
    filteredRepos,
    selectedIndex,
    tmuxClient,
    lifecycle,
    setMode: setTreeInputMode,
    setSearchQuery,
    expandWorktree,
    navigateTree: (direction) =>
      navigation.dispatch({ type: "move", direction }),
    prepareOpenModal: modalActions.prepareOpenModal,
    prepareUpModal: modalActions.prepareUpModal,
    prepareAddProjectModal: modalActions.prepareAddProjectModal,
    handleSpaceSwitch: sessionActions.handleSpaceSwitch,
    handleDownSelectedWorktree: sessionActions.handleDownSelectedWorktree,
    handleCloseSelectedWorktree: sessionActions.handleCloseSelectedWorktree,
    prepareRemoveProject: projectActions.prepareRemoveProject,
    refreshRepo: (repoPath: string) => void refreshGitHub(repoPath),
  };

  const expCtx: ExpandedContext = {
    ...navCtx,
    panes,
    selectTreeItem,
    captureTreeReturnPosition,
    zoomPane,
    refreshSessions,
    collapseWorktree,
  };

  function openPrActions(item: (typeof treeItems)[number]) {
    if (item.type !== "detail") return;
    const relevant = [
      "pr",
      "pr-title",
      "pr-fact",
      "candidate-group",
      "candidate",
    ].includes(item.detailKind);
    if (!relevant) return;
    const repo = filteredRepos[item.repoIndex];
    const wt = repo?.worktrees[item.worktreeIndex];
    if (!repo || !wt) return;
    const association = associations.get(
      workspaceIdentityKey(repo.repoPath, wt.branch),
    );
    const prRow =
      item.detailKind === "pr-title" || item.detailKind === "pr-fact"
        ? treeItems.find(
            (candidate) =>
              candidate.type === "detail" &&
              candidate.detailKind === "pr" &&
              candidate.meta.prKey === item.meta.prKey &&
              candidate.repoIndex === item.repoIndex &&
              candidate.worktreeIndex === item.worktreeIndex,
          )
        : item;
    const pr =
      item.detailKind === "candidate"
        ? item.meta.pr
        : prRow?.type === "detail" && prRow.detailKind === "pr"
          ? prRow.meta.pr
          : null;
    const kind =
      item.detailKind === "candidate"
        ? "candidate"
        : item.detailKind === "candidate-group"
          ? "group"
          : "pr";
    const target = {
      repoPath: repo.repoPath,
      branch: wt.branch,
      candidates: association?.candidates ?? [],
      explicit: association?.explicit === true,
    };
    if (kind === "group") prActions.open({ ...target, kind });
    else if (pr) prActions.open({ ...target, kind, pr });
  }

  function handleSearchInput(input: string, key: Key) {
    if (key.escape) {
      setMode(searchReturnModeRef.current);
      setSearchQuery("");
    } else if (key.return) {
      setMode(searchReturnModeRef.current);
    } else {
      searchEditing.handleInput(input, key);
    }
  }

  function cancelConfirm() {
    if (!isConfirmMode(mode)) return;
    // A confirmed destructive action keeps ownership of the modal until its
    // async work settles. Leaving now would make the action look cancelled
    // while it continues in the background, and its completion could later
    // overwrite whatever mode or selection the user moved to.
    if (confirmPendingRef.current) {
      if (mode.type === "ConfirmRemoveProject") {
        const waiting = [...lifecycle.values()].find(
          (entry) =>
            entry.repoPath === mode.repoPath && entry.phase._tag === "Waiting",
        );
        if (waiting)
          lifecycleClaims.cancelWait?.(
            waiting.repoPath,
            waiting.branch,
            waiting.worktreePath,
          );
      }
      return;
    }
    returnFromConfirmation(mode);
  }

  function submitConfirm() {
    if (!isConfirmMode(mode)) return;
    if (
      mode.type === "ConfirmAgentKill"
        ? agents.observations.get(mode.paneId)?.generation !== mode.generation
        : agentCloseMode
          ? !agentCloseTargetExists
          : confirmationAnchorItemIndex === null
    ) {
      cancelConfirm();
      return;
    }
    switch (mode.type) {
      case "ConfirmAgentKill":
      case "ConfirmKill": {
        if (confirmPendingRef.current) return;
        confirmPendingRef.current = true;
        setIsPaneKillPending(true);
        const attempt = ++confirmKillAttemptRef.current;
        const isCurrent = () => confirmKillAttemptRef.current === attempt;
        const target = mode;
        const targetRepos = repos;
        clearActionError();
        void lifetime
          .track(async () => {
            // The cached snapshot can lag a pane restart by a poll interval.
            if (
              target.type === "ConfirmAgentKill" &&
              !(await verifyAgentGeneration(
                targetRepos,
                target.paneId,
                target.generation,
              ))
            ) {
              if (!isCurrent()) return;
              returnFromConfirmation(target);
              showActionError("Agent pane changed or could not be verified");
              return;
            }
            if (!isCurrent()) return;
            await executeConfirmKill({
              paneId: target.paneId,
              killPane,
              refreshSessions,
              isCurrent,
              showActionError,
              onSuccess: () => {
                if (target.type === "ConfirmAgentKill")
                  returnFromConfirmation(target);
                else {
                  restoreTreeReturnPosition("kill", "owning-worktree");
                  setMode(Mode.Expanded(target.workspaceKey));
                }
              },
            });
          })
          .finally(() => {
            if (confirmKillAttemptRef.current === attempt) {
              confirmPendingRef.current = false;
              setIsPaneKillPending(false);
            }
          });
        return;
      }
      case "ConfirmDown": {
        if (confirmPendingRef.current) return;
        confirmPendingRef.current = true;
        void sessionActions
          .executeDown(
            mode.sessionName,
            mode.branch,
            mode.worktreePath,
            mode.repoPath,
            mode.project,
            mode.confirmation,
          )
          .finally(() => {
            confirmPendingRef.current = false;
          });
        return;
      }
      case "ConfirmClose":
      case "ConfirmCloseForce": {
        if (confirmPendingRef.current) return;
        confirmPendingRef.current = true;
        void sessionActions
          .executeClose(
            mode.sessionName,
            mode.branch,
            mode.worktreePath,
            mode.workspaceKey,
            mode.repoPath,
            mode.project,
            mode.type === "ConfirmCloseForce",
            mode.agentItemId,
            mode.type === "ConfirmCloseForce" ? mode.previousClose : undefined,
            mode.type === "ConfirmClose" ? mode.confirmation : undefined,
          )
          .finally(() => {
            confirmPendingRef.current = false;
          });
        return;
      }
      case "ConfirmRemoveProject": {
        if (confirmPendingRef.current) return;
        confirmPendingRef.current = true;
        void projectActions
          .executeRemoveProject(mode.repoPath, mode.project)
          .finally(() => {
            confirmPendingRef.current = false;
          });
        return;
      }
    }
  }

  function handleConfirmInput(key: Key) {
    if (key.escape) cancelConfirm();
    else if (key.return) submitConfirm();
  }

  function toggleView() {
    // A view change ends ownership of deferred prompts even when the mode's
    // tag remains Navigate or Expanded. Async continuations compare identity.
    const nextMode = { ...mode };
    modeRef.current = nextMode;
    setMode(nextMode);
    setAgentsView((previous) => !previous);
  }

  function handleMouse(event: MouseEvent) {
    if (lifetime.closing) return;
    if (event.kind === "move" || event.kind === "press") {
      setIsViewToggleHovered(
        isViewToggleButtonTarget(event, mode, termCols, agentsView),
      );
      setIsAddProjectButtonHovered(
        isAddProjectButtonTarget(event, mode, termCols, agentsView),
      );
    }

    if (event.kind === "move") {
      setLastHoverPosition({ col: event.col, row: event.row });
    }

    if (isAddProjectButtonPress(event, mode, termCols, agentsView)) {
      lastMouseClickRef.current = null;
      modalActions.prepareAddProjectModal();
      return;
    }

    if (
      event.kind === "press" &&
      event.button === "left" &&
      isViewToggleButtonTarget(event, mode, termCols, agentsView)
    ) {
      lastMouseClickRef.current = null;
      toggleView();
      return;
    }

    if (agentsView) return;

    const action = resolveMouseAction(event, {
      mode,
      rows,
      effectiveScrollOffset,
      viewportRows,
      treeItems,
      repos: filteredRepos,
    });
    switch (action.kind) {
      case "none":
        if (event.kind === "press") lastMouseClickRef.current = null;
        return;
      case "scroll":
        lastMouseClickRef.current = null;
        navigation.dispatch({ type: "wheel", delta: action.delta });
        return;
      case "select": {
        selectTreeItem(action.itemIndex);
        const target = treeItems[action.itemIndex];
        if (!target) return;
        const itemId = treeItemId(target, filteredRepos);
        const targetId = itemId && mouseClickTargetId(itemId, action.rowIndex);
        if (!targetId) return;
        const detection = detectDoubleClick(
          lastMouseClickRef.current,
          targetId,
          Date.now(),
        );
        lastMouseClickRef.current = detection.history;
        if (!detection.isDoubleClick) return;

        if (target.type === "detail") {
          const key =
            target.detailKind === "pr"
              ? target.meta.prKey
              : target.detailKind === "candidate-group"
                ? target.meta.groupKey
                : null;
          if (key) {
            setPrExpanded(key, !expandedPrKeys.has(key));
            return;
          }
          if (
            target.detailKind === "pr-title" ||
            target.detailKind === "pr-fact" ||
            target.detailKind === "candidate"
          )
            return;
        }

        // Same refusal as `canCollapse`: a double-click on a Workspace under
        // an active lifecycle must not write the stored expansion preference.
        if (
          target.type === "worktree" &&
          isWorktreeLifecycleActive(target, filteredRepos, lifecycle)
        ) {
          return;
        }
        const doubleClickAction = resolveTreeDoubleClickAction(
          target,
          filteredRepos,
          expandedWorkspaceKeys,
        );
        switch (doubleClickAction.type) {
          case "expand-worktree":
            expandWorktree(doubleClickAction.workspaceKey);
            return;
          case "collapse-worktree":
            collapseWorktree(doubleClickAction.workspaceKey);
            return;
          case "activate-detail":
            doubleClickAction.action();
            return;
          case "noop":
            return;
        }
        return;
      }
    }
  }

  useGuardedInput(
    (input, key) => {
      if (lifetime.closing) return;
      // Double-clicks require consecutive mouse presses. Any keyboard event
      // breaks the pair, even when it leaves the same row selected.
      lastMouseClickRef.current = null;
      if (
        !agentsView &&
        (mode.type === "Navigate" || mode.type === "Expanded")
      ) {
        const item = treeItems[selectedIndex];
        if (item?.type === "detail") {
          if (input === "p") {
            openPrActions(item);
            return;
          }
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
          if (key.return && (nodeKey || childKey)) {
            item.action?.();
            return;
          }
          if (key.rightArrow && nodeKey) {
            setPrExpanded(nodeKey, true);
            return;
          }
          if (key.leftArrow && childKey) {
            const parentIndex = treeItems.findIndex(
              (candidate) =>
                candidate.type === "detail" &&
                ((candidate.detailKind === "pr" &&
                  candidate.meta.prKey === childKey &&
                  candidate.repoIndex === item.repoIndex &&
                  candidate.worktreeIndex === item.worktreeIndex) ||
                  (candidate.detailKind === "candidate-group" &&
                    candidate.meta.groupKey === childKey &&
                    candidate.repoIndex === item.repoIndex &&
                    candidate.worktreeIndex === item.worktreeIndex)),
            );
            if (parentIndex >= 0) selectTreeItem(parentIndex);
            setPrExpanded(childKey, false);
            return;
          }
          if (key.leftArrow && nodeKey) {
            if (expandedPrKeys.has(nodeKey)) {
              setPrExpanded(nodeKey, false);
              return;
            }
            const owner = findOwningWorktreeIndex(treeItems, selectedIndex);
            const wtItem = owner === null ? undefined : treeItems[owner];
            if (wtItem?.type === "worktree") {
              const repo = filteredRepos[wtItem.repoIndex];
              const wt = repo?.worktrees[wtItem.worktreeIndex];
              if (
                repo &&
                wt &&
                owner !== null &&
                !isWorktreeLifecycleActive(wtItem, filteredRepos, lifecycle)
              ) {
                selectTreeItem(owner);
                collapseWorktree(
                  worktreeExpansionKey(repo.repoPath, wt.branch, wt.path),
                );
              }
            }
            return;
          }
        }
      }

      if (
        key.escape &&
        !agentsView &&
        (mode.type === "Navigate" || mode.type === "Expanded")
      ) {
        const item = treeItems[selectedIndex];
        const repo = item ? filteredRepos[item.repoIndex] : undefined;
        const wt =
          repo && item && item.type !== "repo"
            ? repo.worktrees[item.worktreeIndex]
            : undefined;
        const target = repo
          ? worktreeWaitCancellationTarget(
              lifecycle,
              repo,
              wt?.branch,
              wt?.path,
            )
          : undefined;
        if (
          target &&
          lifecycleClaims.cancelWait?.(
            target.repoPath,
            target.branch,
            target.worktreePath,
          )
        )
          return;
      }
      if (key.ctrl && input === "c") {
        lifecycleClaims.cancelAllWaits?.();
        requestQuit();
        return;
      }

      if (
        input === "q" &&
        mode.type !== "OpenModal" &&
        mode.type !== "PrMenu" &&
        mode.type !== "UpModal" &&
        mode.type !== "AddProjectModal" &&
        mode.type !== "Search" &&
        mode.type !== "ConfirmKill" &&
        mode.type !== "ConfirmAgentKill" &&
        mode.type !== "ConfirmDown" &&
        mode.type !== "ConfirmClose" &&
        mode.type !== "ConfirmCloseForce" &&
        mode.type !== "ConfirmRemoveProject"
      ) {
        lifecycleClaims.cancelAllWaits?.();
        requestQuit();
        return;
      }

      if (
        input === "?" &&
        (mode.type === "Navigate" || mode.type === "Expanded")
      ) {
        shortcutsReturnModeRef.current = mode;
        setMode(Mode.Shortcuts);
        return;
      }

      if (mode.type === "Navigate" || mode.type === "Expanded") {
        if (input === "g") {
          toggleView();
          return;
        }
        if (agentsView) {
          if (input === "a") modalActions.prepareAddProjectModal();
          return;
        }
      }

      switch (mode.type) {
        case "Navigate":
          if (key.leftArrow && canCollapse) {
            return handleExpandedInput(expCtx, input, key);
          }
          return handleNavigateInput(navCtx, input, key);
        case "Search":
          return handleSearchInput(input, key);
        case "Shortcuts":
          if (key.escape) setMode(shortcutsReturnModeRef.current);
          return;
        case "OpenModal":
        case "PrMenu":
        case "UpModal":
        case "AddProjectModal":
          return;
        case "Expanded":
          return handleExpandedInput(expCtx, input, key);
        case "ConfirmKill":
        case "ConfirmAgentKill":
        case "ConfirmDown":
        case "ConfirmClose":
        case "ConfirmCloseForce":
        case "ConfirmRemoveProject":
          return handleConfirmInput(key);
      }
    },
    { onMouseEvent: handleMouse },
  );

  if (loading) {
    return (
      <Box flexDirection="column">
        <Text bold>wct</Text>
        <Text dimColor>Loading...</Text>
      </Box>
    );
  }

  if (quitting) {
    return (
      <Box flexDirection="column">
        <Text>Waiting for active Workspace Operations to finish…</Text>
      </Box>
    );
  }

  const header = getHeaderLayout(termCols, agentsView);

  return (
    <Box flexDirection="column" height={termRows}>
      {/* Only the tree may shrink; otherwise rows can overwrite the header. */}
      <Box flexDirection="column" flexShrink={0}>
        <Box
          justifyContent="space-between"
          height={1}
          flexShrink={0}
          overflowX="hidden"
          overflowY="hidden"
        >
          <Box width={header.title.length} flexShrink={0}>
            <Text bold wrap="truncate">
              {header.title}
            </Text>
          </Box>
          <Box gap={header.gap} width={header.controlsWidth} flexShrink={0}>
            <Box width={header.viewToggle.label.length} flexShrink={0}>
              <Text
                bold
                color="cyan"
                inverse={isViewToggleHovered}
                wrap="truncate"
              >
                {header.viewToggle.label}
              </Text>
            </Box>
            <Box width={header.addProject.label.length} flexShrink={0}>
              <Text
                bold
                color="cyan"
                inverse={isAddProjectButtonHovered}
                wrap="truncate"
              >
                {header.addProject.label}
              </Text>
            </Box>
          </Box>
        </Box>
        <Text> </Text>
      </Box>
      {/* Clip excess tree rows when a modal exceeds the footer budget. The
          inner wrapper preserves row heights instead of squeezing them. */}
      <Box
        flexDirection="column"
        flexGrow={1}
        flexShrink={1}
        overflowY="hidden"
      >
        <Box flexDirection="column" flexShrink={0}>
          {agentsView ? (
            <AgentsView
              repos={repos}
              lifecycle={lifecycle}
              onCancelWait={(repoPath, branch, worktreePath) =>
                lifecycleClaims.cancelWait?.(repoPath, branch, worktreePath)
              }
              agents={agents}
              panes={panes}
              maxWidth={termCols}
              viewportRows={viewportRows}
              isActive={mode.type === "Navigate" || mode.type === "Expanded"}
              confirmation={
                agentConfirmationMode && agentConfirmationItemId
                  ? {
                      mode: agentConfirmationMode,
                      itemId: agentConfirmationItemId,
                      width: confirmationWidth,
                      onConfirm: submitConfirm,
                      onCancel: cancelConfirm,
                    }
                  : undefined
              }
              onClose={(item) => {
                const repo = repos.find(
                  (repo) => repo.repoPath === item.repoPath,
                );
                const worktree = repo?.worktrees.find(
                  (wt) =>
                    wt.path === item.worktreePath && wt.branch === item.branch,
                );
                if (repo && worktree) {
                  clearActionError();
                  sessionActions.handleCloseWorktree(repo, worktree, item.id);
                }
              }}
              onKill={(item) => {
                agentKillReturnModeRef.current = mode;
                clearActionError();
                setMode(
                  Mode.ConfirmAgentKill(
                    item.id,
                    item.paneId,
                    item.observation.generation,
                    `${toSingleLine(worktreeLabel(item.branch, item.worktreePath, detachedPaths.has(item.worktreePath)))}${item.title ? ` · ${item.title}` : ""}`,
                  ),
                );
              }}
              onJump={(paneId) => {
                clearActionError();
                void jumpToPane(paneId).then((success) => {
                  if (!success)
                    showActionError(
                      tmuxClient
                        ? "Could not switch to agent pane"
                        : "No tmux client selected",
                    );
                });
              }}
            />
          ) : (
            <TreeView
              repos={filteredRepos}
              detachedPaths={detachedPaths}
              sessions={sessions}
              selectedIndex={selectedIndex}
              items={treeItems}
              rows={rows}
              hoveredItemIndex={hoveredItemIndex}
              lifecycle={lifecycle}
              prData={prData}
              associations={associations}
              panes={panes}
              agents={agents}
              expandedWorkspaceKeys={expandedWorkspaceKeys}
              maxWidth={termCols}
              refreshingProjects={refreshingProjects}
              errors={githubErrors}
              scrollOffset={effectiveScrollOffset}
              viewportRows={viewportRows}
              confirmation={
                confirmationMode
                  ? {
                      mode: confirmationMode,
                      width: confirmationWidth,
                      onConfirm: submitConfirm,
                      onCancel: cancelConfirm,
                    }
                  : undefined
              }
            />
          )}
        </Box>
      </Box>
      {/* Keep footer and form heights fixed while the tree shrinks. */}
      <Box flexDirection="column" flexShrink={0}>
        {mode.type === "Shortcuts" ? (
          <ShortcutsModal
            agentsView={agentsView}
            width={Math.min(termCols, 60)}
            onHide={() => setMode(shortcutsReturnModeRef.current)}
          />
        ) : mode.type === "PrMenu" && prMenu ? (
          <PrActionsModal
            key={prMenu.screen}
            title={prActions.title}
            options={prActions.options}
            width={Math.min(termCols, 70)}
            onChoose={prActions.choose}
            onCancel={prActions.close}
          />
        ) : mode.type === "OpenModal" ? (
          <OpenModal
            visible
            width={Math.min(termCols, 60)}
            defaultBase={openModalBase ?? ""}
            profileNames={openModalProfiles}
            repoPath={openModalRepoPath}
            prList={openModalPRList}
            isRefreshing={refreshingProjects.has(openModalRepoPath)}
            onRefresh={openModalOnRefresh}
            onSubmit={modalActions.handleOpen}
            onCancel={() => setMode(modalReturnModeRef.current)}
          />
        ) : mode.type === "UpModal" ? (
          <UpModal
            visible
            width={Math.min(termCols, 60)}
            profileNames={mode.profileNames}
            onSubmit={modalActions.handleUpSubmit}
            onCancel={() => {
              restoreTreeReturnPosition("up");
              setMode(upModalReturnModeRef.current);
            }}
          />
        ) : mode.type === "AddProjectModal" ? (
          <AddProjectModal
            visible
            width={Math.min(termCols, 60)}
            onSubmit={modalActions.handleAddProject}
            onCancel={() => setMode(modalReturnModeRef.current)}
          />
        ) : (
          <Box flexDirection="column">
            {tmuxError && !actionError ? (
              <Text color="yellow" wrap="truncate">
                {toSingleLine(tmuxError)}
              </Text>
            ) : null}
            {actionError ? (
              <Text color="red" wrap="truncate">
                {toSingleLine(actionError)}
              </Text>
            ) : null}
            {prOutcome ? (
              <Text color="#40a02b" wrap="truncate">
                {prOutcome}
              </Text>
            ) : null}
            {!confirmationMode && !agentConfirmationMode ? (
              <StatusBar
                {...statusBarProps}
                searchQuery={searchQuery}
                searchCursor={searchEditing.cursor}
                hasClient={tmuxClient !== null}
                canCollapse={canCollapse}
                repoError={repoError}
              />
            ) : null}
          </Box>
        )}
      </Box>
    </Box>
  );
}

export async function startTui(): Promise<void> {
  const runtime = createTuiRuntime();
  let unbind: (() => void) | undefined;
  let input: ReturnType<typeof createTerminalInput> | undefined;
  try {
    await runTuiInvocation({
      dispose: () => runtime.dispose(),
      start: (lifetime) => {
        unbind = bindTuiRuntime(runtime);
        input = createTerminalInput(process.stdin);
        return render(<App lifetime={lifetime} />, {
          stdin: input.stdin,
          alternateScreen: true,
          exitOnCtrlC: false,
        });
      },
      cleanup: () => input?.dispose(),
      report: (message) => {
        process.stderr.write(`${message}\n`);
      },
    });
  } finally {
    unbind?.();
  }
}
