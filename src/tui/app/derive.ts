import type { WorkspaceIdentityKey } from "../../services/identities";
import type { PrFacts } from "../../services/pr-model";
import {
  agentConfirmationAnchor,
  type AgentListItem,
  type AgentListRow,
  buildAgentList,
  insertAgentConfirmationRows,
  insertClosingWorkspace,
} from "../agent-view";
import {
  presentAgentSnapshot,
  sameSnapshotPresentation,
  workspaceAgents,
  type WorkspaceAgentSnapshot,
} from "../agents";
import {
  confirmModalRowCount,
  type ConfirmMode,
  isAgentClose,
  isConfirmMode,
} from "../confirm";
import { HEADER_ROWS } from "../header";
import {
  type LifecycleEntry,
  lifecycleEntryFor,
  WAIT_CANCEL_HINT,
  worktreeWaitCancellationTarget,
} from "../lifecycle";
import { workspacePaneMap } from "../session-utils";
import { statusBarRowCount } from "../status-bar";
import {
  buildTreeItems,
  buildTreeRows,
  detachedPathsWithSharedNames,
  insertConfirmationRows,
  resolveConfirmationAnchorItemIndex,
  resolveSelectedWorktreeTarget,
  type TreeRow,
  worktreeLabel,
} from "../tree-helpers";
import {
  effectiveTreeScrollOffset,
  type ReturnSlot,
  type TreeNavigationSnapshot,
} from "../tree-navigation";
import type { PaneInfo, RepoInfo, TreeItem } from "../types";
import { clampListScrollOffset } from "../utils/list-scroll";
import { memo } from "./memo";
import type { AppModel } from "./model";

const filterRepos = memo(
  (repos: RepoInfo[], searchQuery: string): RepoInfo[] => {
    if (!searchQuery) return repos;
    const q = searchQuery.toLowerCase();
    return repos
      .map((repo) => ({
        ...repo,
        worktrees: repo.worktrees.filter(
          (wt) =>
            worktreeLabel(wt).toLowerCase().includes(q) ||
            (wt.isDetached && wt.path.toLowerCase().includes(q)) ||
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
// Expiry uses the latest raw timestamps. Only the view can reuse older observations.
const presentationFor = memo(presentAgentSnapshot, sameSnapshotPresentation);
const agentsFor = memo(workspaceAgents);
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

interface AgentViewDerived {
  readonly items: AgentListItem[];
  readonly rows: AgentListRow[];
  readonly selectedIndex: number;
  readonly offset: number;
  readonly viewportRows: number;
  readonly shownProgress: LifecycleEntry[];
  readonly cancellationTarget: LifecycleEntry | undefined;
  readonly maxQuestionRows: number;
  readonly compactConfirmation: boolean;
  readonly confirmationContextRows: number;
}

export function visibleAgentRows(
  view: Pick<AgentViewDerived, "rows" | "offset" | "viewportRows">,
) {
  return view.rows.slice(view.offset, view.offset + view.viewportRows);
}

export interface Derived {
  readonly filteredRepos: RepoInfo[];
  readonly detachedPaths: ReadonlySet<string>;
  readonly panes: Map<string, PaneInfo[]>;
  readonly agents: WorkspaceAgentSnapshot;
  readonly treeItems: TreeItem[];
  readonly rows: TreeRow[];
  readonly confirmationMode: ConfirmMode | null;
  readonly agentConfirmationMode: ConfirmMode | null;
  readonly agentCloseTargetExists: boolean;
  readonly confirmationAnchorItemIndex: number | null;
  readonly removalStatus: string | null;
  readonly repoError: string | undefined;
  readonly viewportRows: number;
  readonly navigation: TreeNavigationSnapshot;
  readonly scrollOffset: number;
  readonly selectedRepo: RepoInfo | undefined;
  readonly selectedWorktree: ReturnType<typeof resolveSelectedWorktreeTarget>;
  readonly cancellationTarget: LifecycleEntry | undefined;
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
    presentationFor(model.agents, model.agentsObservedAt),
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
  const selected = treeItems[selectedIndex];
  const selectedRepo = selected ? filteredRepos[selected.repoIndex] : undefined;
  const selectedWorktree = resolveSelectedWorktreeTarget(
    filteredRepos,
    treeItems,
    selectedIndex,
  );
  const pendingRemoval =
    mode.type === "ConfirmRemoveProject" && model.confirmPending === mode;
  const cancellationTarget = pendingRemoval
    ? [...model.lifecycle.values()].find(
        (entry) =>
          entry.repoPath === mode.repoPath && entry.phase._tag === "Waiting",
      )
    : selectedRepo && model.lifecycle.size > 0
      ? worktreeWaitCancellationTarget(
          model.lifecycle,
          selectedRepo,
          selectedWorktree?.worktree,
        )
      : undefined;

  const repoErrorFor = (itemIndex: number) => {
    const item = treeItems[itemIndex];
    const repo = item && filteredRepos[item.repoIndex];
    return repo?.repoPath ? model.pr.errors.get(repo.repoPath) : undefined;
  };
  const repoError =
    !model.agentsView && selectedRepo?.project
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
  const agentCloseMode = isAgentClose(mode) ? mode : null;
  const agentConfirmationMode = agentKillMode ?? agentCloseMode;
  const agentConfirmationItemId =
    agentKillMode?.itemId ?? agentCloseMode?.agentAnchor.id;
  const confirmationMode =
    isConfirmMode(mode) && !agentConfirmationMode ? mode : null;
  const agentCloseTargetExists = agentCloseMode
    ? model.repos.some(
        (repo) =>
          repo.repoPath === agentCloseMode.repoPath &&
          repo.worktrees.some(
            (wt) =>
              wt.path === agentCloseMode.worktreePath &&
              wt.branch === agentCloseMode.branch &&
              Boolean(wt.isDetached) === Boolean(agentCloseMode.isDetached),
          ),
      )
    : false;
  const confirmationAnchorItemIndex = resolveConfirmationAnchorItemIndex(
    mode,
    treeItems,
    filteredRepos,
    pendingRemoval,
  );
  const removalStatus =
    pendingRemoval && confirmationAnchorItemIndex === null
      ? `${cancellationTarget ? "Esc cancels wait · " : ""}Removing project ${mode.project}…`
      : null;
  const rows =
    !confirmationMode || confirmationAnchorItemIndex === null
      ? baseRows
      : insertConfirmationRows(
          baseRows,
          confirmationAnchorItemIndex,
          confirmModalRowCount(confirmationMode, width),
        );

  const viewportFor = (hasRepoError: boolean) =>
    Math.max(
      0,
      height -
        HEADER_ROWS -
        bottomChromeRows(model, hasRepoError) -
        (removalStatus ? 1 : 0),
    );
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
    agents,
    treeItems,
    rows,
    confirmationMode,
    agentConfirmationMode,
    agentCloseTargetExists,
    confirmationAnchorItemIndex,
    removalStatus,
    repoError,
    viewportRows,
    navigation,
    scrollOffset: effectiveTreeScrollOffset(model.nav, navigation),
    selectedRepo,
    selectedWorktree,
    cancellationTarget,
    agentView: deriveAgentView(
      model,
      agents,
      panes,
      prData,
      viewportRows,
      agentConfirmationMode,
      agentConfirmationItemId,
    ),
  };
}

function deriveAgentView(
  model: AppModel,
  agents: WorkspaceAgentSnapshot,
  panes: ReadonlyMap<string, PaneInfo[]>,
  prData: ReadonlyMap<WorkspaceIdentityKey, PrFacts>,
  viewportRows: number,
  confirmation: ConfirmMode | null,
  confirmationItemId: string | undefined,
): AgentViewDerived {
  const { items, rows: baseRows } = agentListFor(
    model.repos,
    agents,
    panes,
    prData,
  );
  let rows = baseRows;
  const waiting: LifecycleEntry[] = [];
  const closing: LifecycleEntry[] = [];
  for (const [key, entry] of model.lifecycle) {
    const isWaiting = entry.phase._tag === "Waiting";
    const mode = model.operations.get(key)?.confirm;
    if (entry.operation === "close" && isAgentClose(mode)) {
      rows = insertClosingWorkspace(
        rows,
        items,
        model.repos,
        mode,
        prData,
        entry,
      );
    } else if (isWaiting) waiting.push(entry);
    else if (entry.operation === "close") closing.push(entry);
  }
  const confirmationIndex = confirmationItemId
    ? items.findIndex((item) => item.id === confirmationItemId)
    : -1;
  const retainedClose =
    confirmationIndex < 0 && isAgentClose(confirmation) ? confirmation : null;
  if (retainedClose && model.confirmPending !== retainedClose)
    rows = insertClosingWorkspace(
      rows,
      items,
      model.repos,
      retainedClose,
      prData,
    );
  const anchor = confirmationItemId
    ? agentConfirmationAnchor(
        rows,
        confirmationIndex,
        confirmationItemId,
        retainedClose?.workspaceKey,
      )
    : -1;
  const above = rows[anchor];
  // A submitted close and a pane kill can both sit below inline progress.
  const contextRows =
    above?.kind === "closeProgress"
      ? rows[anchor - 1]?.kind === "workspace"
        ? 2
        : 1
      : above?.kind === "workspace"
        ? 1
        : 0;
  // The compact dialog needs two borders, a question and its actions.
  const confirmationContextRows = Math.min(
    contextRows,
    Math.max(0, viewportRows - 4),
  );
  const dialogRoom = viewportRows - confirmationContextRows;
  const compactConfirmation = dialogRoom < 5;
  const maxQuestionRows = Math.max(1, dialogRoom - 4);
  const confirmationRows = confirmation
    ? confirmModalRowCount(
        confirmation,
        model.width,
        maxQuestionRows,
        compactConfirmation,
      )
    : 0;
  // Reserve space for confirmations and cancellable waits before other progress.
  const shownProgress = [...waiting, ...closing].slice(
    0,
    Math.max(0, viewportRows - confirmationRows - confirmationContextRows),
  );
  const agentViewportRows = viewportRows - shownProgress.length;
  if (confirmationRows)
    rows = insertAgentConfirmationRows(rows, anchor, confirmationRows);
  const { selection } = model.agentNav;
  const selectedIndex =
    selection === undefined
      ? items.length
        ? 0
        : -1
      : items.findIndex((item) => item.id === selection);
  const viewport = {
    rows,
    selectedIndex,
    offset: clampListScrollOffset(
      model.agentNav.scrollOffset,
      rows.length,
      agentViewportRows,
    ),
    viewportRows: agentViewportRows,
  };
  let cancellationTarget: LifecycleEntry | undefined;
  if (
    model.lifecycle.size &&
    !confirmation &&
    model.width > WAIT_CANCEL_HINT.length
  ) {
    const visibleWaits = visibleAgentRows(viewport).flatMap((row) =>
      row.kind === "closeProgress" && row.entry.phase._tag === "Waiting"
        ? [row.entry]
        : [],
    );
    visibleWaits.push(
      ...shownProgress.filter((entry) => entry.phase._tag === "Waiting"),
    );
    const selected = items[selectedIndex];
    const preferred = selected && lifecycleEntryFor(model.lifecycle, selected);
    cancellationTarget =
      preferred && visibleWaits.includes(preferred)
        ? preferred
        : visibleWaits[0];
  }
  return {
    items,
    ...viewport,
    shownProgress,
    cancellationTarget,
    maxQuestionRows,
    compactConfirmation,
    confirmationContextRows,
  };
}
