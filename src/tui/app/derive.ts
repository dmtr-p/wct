import type { WorkspaceIdentityKey } from "../../services/identities";
import { associatedPr } from "../../services/pr-cache-service";
import type { PrFacts } from "../../services/pr-model";
import {
  agentConfirmationLayout,
  type AgentListItem,
  type AgentListRow,
  buildAgentList,
  insertClosingWorkspace,
  retainWorkspaceHeader,
} from "../agent-view";
import {
  presentAgentSnapshot,
  sameSnapshotPresentation,
  workspaceAgents,
  type WorkspaceAgentSnapshot,
} from "../agents";
import {
  type AgentConfirmMode,
  confirmModalRowCount,
  type ConfirmMode,
  isAgentClose,
  isAgentConfirmation,
  isConfirmMode,
} from "../confirm";
import { HEADER_ROWS } from "../header";
import {
  type LifecycleEntry,
  lifecycleEntryFor,
  WAIT_CANCEL_HINT,
  worktreeWaitCancellationTarget,
} from "../lifecycle";
import {
  type PrMenuAnchor,
  type PrMenuLayout,
  prMenuLayout,
} from "../pr-menu-layout";
import { workspacePaneMap } from "../session-utils";
import { statusBarRowCount } from "../status-bar";
import {
  buildTreeItems,
  buildTreeRows,
  confirmationRows,
  detachedPathsWithSharedNames,
  insertConfirmationRows,
  resolveConfirmationAnchorItemIndex,
  resolvePrMenuAnchorItemIndex,
  resolveSelectedWorktreeTarget,
  type TreeRow,
  worktreeExpansionKey,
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
  for (const [key, entry] of associations) {
    const pr = associatedPr(entry);
    if (pr) data.set(key, pr);
  }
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

interface InlineDialog {
  /** First row of the dialog. */
  readonly start: number;
  readonly count: number;
  /** Rows above the dialog that should stay visible with it. */
  readonly contextRows: number;
}

interface AgentViewDerived {
  readonly items: AgentListItem[];
  readonly rows: AgentListRow[];
  readonly selectedIndex: number;
  readonly offset: number;
  readonly viewportRows: number;
  readonly shownProgress: LifecycleEntry[];
  readonly cancellationTarget: LifecycleEntry | undefined;
  readonly confirmation: ReturnType<typeof agentConfirmationLayout> | null;
  /** The confirmation or PR menu in the list. */
  readonly dialog: InlineDialog | null;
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
  readonly confirmationAnchorItemIndex: number | null;
  readonly prMenu: PrMenuLayout | null;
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

/** Two borders with the confirm actions, or with one option and its hint. */
const MIN_PR_MENU_ROWS = 4;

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

  const agentConfirmation = isAgentConfirmation(mode) ? mode : null;
  const confirmationMode =
    isConfirmMode(mode) && !agentConfirmation ? mode : null;
  const confirmationAnchorItemIndex = confirmationMode
    ? resolveConfirmationAnchorItemIndex(
        confirmationMode,
        treeItems,
        filteredRepos,
        pendingRemoval,
      )
    : null;
  const removalStatus =
    pendingRemoval && confirmationAnchorItemIndex === null
      ? `${cancellationTarget ? "Esc cancels wait · " : ""}Removing project ${mode.project}…`
      : null;
  const viewportFor = (hasRepoError: boolean) =>
    Math.max(
      0,
      height -
        HEADER_ROWS -
        bottomChromeRows(model, hasRepoError) -
        (removalStatus ? 1 : 0),
    );
  const viewportRows = viewportFor(Boolean(repoError));

  const openMenu = mode.type === "PrMenu" ? model.prMenu : null;
  // Leave room for the row that names the menu's PR or Workspace.
  const menuContextRows = viewportRows > MIN_PR_MENU_ROWS ? 1 : 0;
  const prMenu =
    openMenu &&
    prMenuLayout(
      openMenu.state,
      openMenu.selected,
      width,
      viewportRows - menuContextRows,
    );
  const treeMenu = model.agentsView ? null : prMenu;

  let rows = baseRows;
  if (confirmationMode && confirmationAnchorItemIndex !== null)
    rows = insertConfirmationRows(
      baseRows,
      confirmationAnchorItemIndex,
      confirmModalRowCount(confirmationMode, width),
    );
  else if (openMenu && treeMenu) {
    const anchor = resolvePrMenuAnchorItemIndex(
      openMenu.anchor,
      treeItems,
      filteredRepos,
    );
    // A submission can outlive its Workspace. Keep its status at the end.
    rows =
      anchor === null
        ? [...baseRows, ...confirmationRows(treeMenu.count)]
        : insertConfirmationRows(baseRows, anchor, treeMenu.count);
  }

  const navigation: TreeNavigationSnapshot = {
    items: treeItems,
    repos: filteredRepos,
    rows,
    viewportRows,
    viewportRowsForSelection: (itemIndex) =>
      viewportFor(Boolean(repoErrorFor(itemIndex))),
    searchQuery: model.searchQuery,
    lifecycle: model.lifecycle,
    confirming: confirmationMode !== null || treeMenu !== null,
    confirmationSlot: confirmationMode
      ? confirmationSlot(confirmationMode)
      : treeMenu
        ? "pr-menu"
        : null,
    confirmationContextRows: treeMenu ? menuContextRows : 0,
  };

  return {
    filteredRepos,
    detachedPaths: detachedPaths(model.repos),
    panes,
    agents,
    treeItems,
    rows,
    confirmationMode,
    confirmationAnchorItemIndex,
    prMenu,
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
      agentConfirmation,
      openMenu && prMenu
        ? {
            workspace: openMenu.anchor.workspace,
            pr:
              openMenu.state.target.kind === "pr"
                ? openMenu.state.target.pr
                : undefined,
            count: prMenu.count,
            contextRows: menuContextRows,
          }
        : null,
    ),
  };
}

function deriveAgentView(
  model: AppModel,
  agents: WorkspaceAgentSnapshot,
  panes: ReadonlyMap<string, PaneInfo[]>,
  prData: ReadonlyMap<WorkspaceIdentityKey, PrFacts>,
  viewportRows: number,
  mode: AgentConfirmMode | null,
  menu: {
    workspace: PrMenuAnchor["workspace"];
    /** Shown when the Workspace is gone from the PR data. */
    pr: PrFacts | undefined;
    count: number;
    contextRows: number;
  } | null,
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
    const close = model.operations.get(key)?.confirm;
    if (entry.operation === "close" && isAgentClose(close)) {
      rows = insertClosingWorkspace(
        rows,
        items,
        model.repos,
        close,
        prData,
        entry,
      );
    } else if (entry.phase._tag === "Waiting") waiting.push(entry);
    else if (entry.operation === "close") closing.push(entry);
  }
  if (isAgentClose(mode) && model.confirmPending !== mode)
    rows = insertClosingWorkspace(rows, items, model.repos, mode, prData);

  const confirmation = mode
    ? agentConfirmationLayout(rows, items, mode, model.width, viewportRows)
    : null;
  let dialog: InlineDialog | null = confirmation;
  if (menu && model.agentsView) {
    const { workspace } = menu;
    const pr = prData.get(worktreeExpansionKey(workspace)) ?? menu.pr;
    const retained = retainWorkspaceHeader(rows, model.repos, {
      ...workspace,
      ...(pr ? { pr } : {}),
    });
    rows = retained.rows;
    dialog = {
      start: retained.header + 1,
      count: menu.count,
      contextRows: menu.contextRows,
    };
  }
  let progressRoom = viewportRows;
  if (dialog) {
    const { start, count, contextRows } = dialog;
    rows = rows.toSpliced(start, 0, ...confirmationRows(count));
    progressRoom -= count + contextRows;
  }
  const shownProgress = [...waiting, ...closing].slice(
    0,
    Math.max(0, progressRoom),
  );
  const agentViewportRows = viewportRows - shownProgress.length;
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
    !dialog &&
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
    confirmation,
    dialog,
  };
}
