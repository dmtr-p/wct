import type { WorkspaceIdentityKey } from "../../services/identities";
import type { PrFacts } from "../../services/pr-model";
import {
  type AgentListItem,
  type AgentListRow,
  buildAgentList,
  insertAgentConfirmationRows,
} from "../agent-view";
import {
  presentAgentSnapshot,
  workspaceAgents,
  type WorkspaceAgentSnapshot,
} from "../agents";
import {
  confirmModalRowCount,
  type ConfirmMode,
  isConfirmMode,
} from "../confirm";
import { HEADER_OFFSET } from "../input/mouse";
import {
  isLifecycleActive,
  type LifecycleEntry,
  lifecycleEntryFor,
  worktreeLifecycleTarget,
} from "../lifecycle";
import { workspacePaneMap } from "../session-utils";
import { statusBarRowCount } from "../status-bar";
import {
  buildTreeItems,
  buildTreeRows,
  detachedPathsWithSharedNames,
  findOwningWorktreeIndex,
  insertConfirmationRows,
  isWorktreeEffectivelyExpanded,
  resolveConfirmationAnchorItemIndex,
  type ResolvedStatusBarProps,
  resolveStatusBarProps,
  type TreeRow,
  worktreeLabel,
} from "../tree-helpers";
import {
  effectiveTreeScrollOffset,
  type ReturnSlot,
  type TreeNavigationSnapshot,
} from "../tree-navigation";
import type { PaneInfo, RepoInfo, TreeItem, WorktreeInfo } from "../types";
import { clampListScrollOffset } from "../utils/list-scroll";
import type { AppModel } from "./model";

/** Recompute only when an input changes by identity; update and view share results. */
function memo<A extends readonly unknown[], R>(f: (...args: A) => R) {
  let last: { args: A; result: R } | undefined;
  return (...args: A): R => {
    if (
      last &&
      last.args.length === args.length &&
      last.args.every((value, index) => Object.is(value, args[index]))
    )
      return last.result;
    const result = f(...args);
    last = { args, result };
    return result;
  };
}

const filterRepos = memo(
  (repos: RepoInfo[], searchQuery: string): RepoInfo[] => {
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
  },
);

const detachedPaths = memo(detachedPathsWithSharedNames);
const panesFor = memo(workspacePaneMap);
const prDataFor = memo((associations: AppModel["pr"]["associations"]) => {
  const data = new Map<WorkspaceIdentityKey, PrFacts>();
  for (const [key, entry] of associations)
    if (entry.pr)
      data.set(key, {
        ...entry.pr,
        lastError: entry.lastError ?? entry.pr.lastError,
      });
  return data;
});
const agentsFor = memo(
  (
    repos: RepoInfo[],
    sessions: AppModel["sessions"],
    snapshot: AppModel["agents"],
    now: number,
  ): WorkspaceAgentSnapshot =>
    workspaceAgents(repos, sessions, presentAgentSnapshot(snapshot, now)),
);
const treeItemsFor = memo(
  (
    repos: RepoInfo[],
    expandedWorkspaceKeys: AppModel["expandedWorkspaceKeys"],
    lifecycle: AppModel["lifecycle"],
    prData: Map<WorkspaceIdentityKey, PrFacts>,
    associations: AppModel["pr"]["associations"],
    expandedPrKeys: AppModel["expandedPrKeys"],
    panes: Map<string, PaneInfo[]>,
    agents: WorkspaceAgentSnapshot,
  ) =>
    buildTreeItems({
      repos,
      expandedWorkspaceKeys,
      lifecycle,
      prData,
      associations,
      expandedPrKeys,
      panes,
      agents: agents.observations,
    }),
);
const baseRowsFor = memo(
  (
    items: TreeItem[],
    repos: RepoInfo[],
    expandedWorkspaceKeys: AppModel["expandedWorkspaceKeys"],
    lifecycle: AppModel["lifecycle"],
    maxWidth: number,
  ) =>
    buildTreeRows({ items, repos, expandedWorkspaceKeys, lifecycle, maxWidth }),
);
const agentListFor = memo(buildAgentList);

export interface SelectedWorktree {
  readonly index: number;
  readonly repo: RepoInfo;
  readonly worktree: WorktreeInfo;
}

export interface AgentViewDerived {
  readonly items: AgentListItem[];
  readonly rows: AgentListRow[];
  readonly selectedIndex: number;
  readonly offset: number;
  readonly viewportRows: number;
  readonly waiting: LifecycleEntry[];
  readonly shownWaiting: LifecycleEntry[];
  readonly cancellationTarget: LifecycleEntry | undefined;
  readonly maxQuestionRows: number;
}

export interface Derived {
  readonly filteredRepos: RepoInfo[];
  readonly detachedPaths: ReadonlySet<string>;
  readonly panes: Map<string, PaneInfo[]>;
  readonly prData: Map<WorkspaceIdentityKey, PrFacts>;
  readonly agents: WorkspaceAgentSnapshot;
  readonly treeItems: TreeItem[];
  readonly rows: TreeRow[];
  readonly confirmationMode: ConfirmMode | null;
  readonly agentConfirmationMode: ConfirmMode | null;
  readonly agentConfirmationItemId: string | undefined;
  readonly agentCloseTargetExists: boolean;
  readonly confirmationWidth: number;
  readonly confirmationAnchorItemIndex: number | null;
  readonly repoError: string | undefined;
  readonly viewportRows: number;
  readonly navigation: TreeNavigationSnapshot;
  readonly scrollOffset: number;
  readonly statusBar: ResolvedStatusBarProps;
  readonly selectedWorktree: SelectedWorktree | undefined;
  readonly canCollapse: boolean;
  readonly agentView: AgentViewDerived;
}

export function confirmationSlot(mode: ConfirmMode): ReturnSlot {
  switch (mode.type) {
    case "ConfirmAgentKill":
    case "ConfirmKill":
      return "kill";
    case "ConfirmDown":
      return "down";
    case "ConfirmClose":
    case "ConfirmCloseForce":
      return "close";
    case "ConfirmRemoveProject":
      return "remove-project";
  }
}

function bottomChromeRows(model: AppModel, hasRepoError: boolean): number {
  return (
    statusBarRowCount(model.mode, hasRepoError) +
    (model.tmuxError || model.actionError ? 1 : 0) +
    (model.prOutcome ? 1 : 0)
  );
}

const deriveMemo = new WeakMap<AppModel, Derived>();

export function derive(model: AppModel): Derived {
  const cached = deriveMemo.get(model);
  if (cached) return cached;
  const result = compute(model);
  deriveMemo.set(model, result);
  return result;
}

function compute(model: AppModel): Derived {
  const { mode, width, height } = model;
  const filteredRepos = filterRepos(model.repos, model.searchQuery);
  const panes = panesFor(model.repos, model.sessions, model.panes);
  const prData = prDataFor(model.pr.associations);
  const agents = agentsFor(
    model.repos,
    model.sessions,
    model.agents,
    model.agentsObservedAt,
  );
  const treeItems = treeItemsFor(
    filteredRepos,
    model.expandedWorkspaceKeys,
    model.lifecycle,
    prData,
    model.pr.associations,
    model.expandedPrKeys,
    panes,
    agents,
  );
  const selectedIndex = model.nav.selectedIndex;
  const statusBar = resolveStatusBarProps({
    mode,
    items: treeItems,
    selectedIndex,
    repos: filteredRepos,
  });

  const owner = findOwningWorktreeIndex(treeItems, selectedIndex);
  const ownerItem = owner === null ? undefined : treeItems[owner];
  const ownerRepo =
    ownerItem?.type === "worktree"
      ? filteredRepos[ownerItem.repoIndex]
      : undefined;
  const ownerWorktree =
    ownerItem?.type === "worktree"
      ? ownerRepo?.worktrees[ownerItem.worktreeIndex]
      : undefined;
  const selectedWorktree =
    owner !== null && ownerRepo && ownerWorktree
      ? { index: owner, repo: ownerRepo, worktree: ownerWorktree }
      : undefined;
  const canCollapse = Boolean(
    selectedWorktree &&
    !isLifecycleActive(
      model.lifecycle,
      worktreeLifecycleTarget(
        selectedWorktree.repo.repoPath,
        selectedWorktree.worktree,
      ),
    ) &&
    isWorktreeEffectivelyExpanded({
      expandedWorkspaceKeys: model.expandedWorkspaceKeys,
      lifecycle: model.lifecycle,
      repoPath: selectedWorktree.repo.repoPath,
      branch: selectedWorktree.worktree.branch,
      worktreePath: selectedWorktree.worktree.path,
    }),
  );

  const repoErrorFor = (itemIndex: number) => {
    const path = filteredRepos[treeItems[itemIndex]?.repoIndex ?? -1]?.repoPath;
    return path ? model.pr.errors.get(path) : undefined;
  };
  const repoError =
    !model.agentsView && statusBar.selectedProject
      ? repoErrorFor(selectedIndex)
      : undefined;

  const baseRows = baseRowsFor(
    treeItems,
    filteredRepos,
    model.expandedWorkspaceKeys,
    model.lifecycle,
    width,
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
    ? model.repos.some(
        (repo) =>
          repo.repoPath === agentCloseMode.repoPath &&
          repo.worktrees.some(
            (wt) =>
              wt.path === agentCloseMode.worktreePath &&
              wt.branch === agentCloseMode.branch,
          ),
      )
    : false;
  const confirmationWidth = Math.min(width, 60);
  const confirmationAnchorItemIndex = resolveConfirmationAnchorItemIndex(
    mode,
    treeItems,
    filteredRepos,
  );
  const rows =
    !confirmationMode || confirmationAnchorItemIndex === null
      ? baseRows
      : insertConfirmationRows(
          baseRows,
          confirmationAnchorItemIndex,
          confirmModalRowCount(confirmationMode, confirmationWidth),
        );

  const viewportFor = (hasRepoError: boolean) =>
    Math.max(0, height - HEADER_OFFSET - bottomChromeRows(model, hasRepoError));
  const viewportRows = viewportFor(Boolean(repoError));
  const navigation: TreeNavigationSnapshot = {
    items: treeItems,
    repos: filteredRepos,
    rows,
    viewportRows,
    viewportRowsForSelection: (itemIndex) =>
      viewportFor(Boolean(repoErrorFor(itemIndex))),
    searchQuery: model.searchQuery,
    lifecycle: model.lifecycle,
    confirming: confirmationMode !== null,
    confirmationSlot: confirmationMode
      ? confirmationSlot(confirmationMode)
      : null,
  };

  return {
    filteredRepos,
    detachedPaths: detachedPaths(model.repos),
    panes,
    prData,
    agents,
    treeItems,
    rows,
    confirmationMode,
    agentConfirmationMode,
    agentConfirmationItemId,
    agentCloseTargetExists,
    confirmationWidth,
    confirmationAnchorItemIndex,
    repoError,
    viewportRows,
    navigation,
    scrollOffset: effectiveTreeScrollOffset(model.nav, navigation),
    statusBar,
    selectedWorktree,
    canCollapse,
    agentView: deriveAgentView(
      model,
      agents,
      panes,
      viewportRows,
      agentConfirmationMode,
      agentConfirmationItemId,
      confirmationWidth,
    ),
  };
}

function deriveAgentView(
  model: AppModel,
  agents: WorkspaceAgentSnapshot,
  panes: ReadonlyMap<string, PaneInfo[]>,
  viewportRows: number,
  confirmation: ConfirmMode | null,
  confirmationItemId: string | undefined,
  confirmationWidth: number,
): AgentViewDerived {
  const waiting = [...model.lifecycle.values()].filter(
    (entry) => entry.phase._tag === "Waiting",
  );
  const maxQuestionRows = Math.max(1, viewportRows - 4);
  const confirmationRows = confirmation
    ? confirmModalRowCount(confirmation, confirmationWidth, maxQuestionRows)
    : 0;
  const shownWaiting = waiting.slice(
    0,
    Math.max(0, viewportRows - confirmationRows),
  );
  const agentViewportRows = Math.max(0, viewportRows - shownWaiting.length);
  const { items, rows: baseRows } = agentListFor(model.repos, agents, panes);
  const rows =
    confirmation && confirmationItemId
      ? insertAgentConfirmationRows(
          baseRows,
          items.findIndex((item) => item.id === confirmationItemId),
          confirmationRows,
        )
      : baseRows;
  const { selection } = model.agentNav;
  const selectedIndex =
    selection === undefined
      ? items.length
        ? 0
        : -1
      : items.findIndex((item) => item.id === selection);
  const selectedAgent = items[selectedIndex];
  const selectedWait = selectedAgent
    ? lifecycleEntryFor(model.lifecycle, selectedAgent)
    : undefined;
  return {
    items,
    rows,
    selectedIndex,
    offset: clampListScrollOffset(
      model.agentNav.scrollOffset,
      rows.length,
      agentViewportRows,
    ),
    viewportRows: agentViewportRows,
    waiting,
    shownWaiting,
    cancellationTarget:
      selectedWait?.phase._tag === "Waiting" ? selectedWait : waiting[0],
    maxQuestionRows,
  };
}
