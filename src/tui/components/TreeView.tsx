import { Box } from "ink";
import { useMemo } from "react";
import {
  type WorkspaceIdentityKey,
  worktreeIdentityKey,
} from "../../services/identities";
import type { WorkspacePrEntry } from "../../services/pr-cache-service";
import type { PrFacts } from "../../services/pr-model";
import {
  findWorkspaceSession,
  workspaceSessionName,
  workspaceSessionTarget,
} from "../../services/session-identity";
import { formatSync } from "../../services/worktree-service";
import type { WorkspaceAgentSnapshot } from "../hooks/useAgents";
import type { RepoInfo } from "../hooks/useRegistry";
import type { TmuxSessionInfo } from "../hooks/useTmux";
import {
  type LifecycleState,
  workspaceIdentityKey,
  worktreeWaitCancellationTarget,
} from "../lifecycle";
import {
  detachedPathsWithSharedNames,
  isWorktreeEffectivelyExpanded,
  type TreeRow,
} from "../tree-helpers";
import type { PaneInfo, TreeItem } from "../types";
import { ConfirmModal, type ConfirmMode } from "./ConfirmModal";
import { DetailRow } from "./DetailRow";
import { LifecycleProgressRow } from "./LifecycleProgressRow";
import { RepoEmptyRow } from "./RepoEmptyRow";
import { RepoNode } from "./RepoNode";
import { WorktreeItem } from "./WorktreeItem";
import { WorktreeStatsRow } from "./WorktreeStatsRow";

interface Props {
  agents?: WorkspaceAgentSnapshot;
  repos: RepoInfo[];
  sessions: TmuxSessionInfo[];
  selectedIndex: number;
  items: TreeItem[];
  /** Share App's row model so rendering and mouse hit-testing agree. */
  rows: TreeRow[];
  detachedPaths?: ReadonlySet<string>;
  hoveredItemIndex?: number | null;
  lifecycle?: LifecycleState;
  prData: Map<WorkspaceIdentityKey, PrFacts>;
  associations?: Map<WorkspaceIdentityKey, WorkspacePrEntry>;
  panes: Map<string, PaneInfo[]>;
  expandedWorkspaceKeys?: Set<WorkspaceIdentityKey>;
  maxWidth: number;
  refreshingProjects?: Set<string>;
  errors?: Map<string, string>;
  scrollOffset?: number;
  viewportRows?: number;
  confirmation?: {
    mode: ConfirmMode;
    width: number;
    onConfirm: () => void;
    onCancel: () => void;
  };
}

const EMPTY_LIFECYCLE: LifecycleState = new Map();

export function getDetailRowKey(
  repoId: string,
  worktreePath: string,
  item: Extract<TreeItem, { type: "detail" }>,
): string {
  const base = `detail-${repoId}-${encodeURIComponent(worktreePath)}-${item.detailKind}`;
  if (item.detailKind === "pane") {
    return `${base}-${item.meta.paneId}`;
  }
  return `${base}-${item.label}`;
}

export function TreeView({
  repos,
  sessions,
  selectedIndex,
  items,
  rows,
  detachedPaths,
  hoveredItemIndex = null,
  lifecycle = EMPTY_LIFECYCLE,
  prData,
  associations,
  panes,
  agents,
  expandedWorkspaceKeys,
  maxWidth,
  refreshingProjects,
  errors,
  scrollOffset = 0,
  viewportRows,
  confirmation,
}: Props) {
  const sessionMap = useMemo(
    () =>
      new Map(
        repos.flatMap((repo) =>
          repo.worktrees.flatMap((worktree) => {
            const target = workspaceSessionTarget(repo.repoPath, worktree);
            const session = findWorkspaceSession(sessions, target);
            return session
              ? [
                  [
                    worktreeIdentityKey(repo.repoPath, worktree.path),
                    session,
                  ] as const,
                ]
              : [];
          }),
        ),
      ),
    [repos, sessions],
  );

  const selectedItem = items[selectedIndex];
  const pathsToShow = useMemo(
    () => detachedPaths ?? detachedPathsWithSharedNames(repos),
    [detachedPaths, repos],
  );

  const visibleRows =
    viewportRows === undefined
      ? rows
      : rows.slice(scrollOffset, scrollOffset + viewportRows);

  const elements: React.ReactNode[] = [];

  for (let i = 0; i < visibleRows.length; i++) {
    const row = visibleRows[i];
    if (!row) continue;
    const element = renderRow(row, {
      repos,
      pathsToShow,
      items,
      selectedIndex,
      selectedItem,
      hoveredItemIndex,
      expandedWorkspaceKeys,
      lifecycle,
      sessionMap,
      prData,
      associations,
      panes,
      agents,
      maxWidth,
      refreshingProjects,
      errors,
      confirmation,
    });
    if (element) elements.push(element);
  }

  return <Box flexDirection="column">{elements}</Box>;
}

interface RenderRowContext {
  agents?: WorkspaceAgentSnapshot;
  repos: RepoInfo[];
  pathsToShow: ReadonlySet<string>;
  items: TreeItem[];
  selectedIndex: number;
  selectedItem: TreeItem | undefined;
  hoveredItemIndex: number | null;
  expandedWorkspaceKeys?: Set<WorkspaceIdentityKey>;
  lifecycle: LifecycleState;
  sessionMap: Map<WorkspaceIdentityKey, { name: string; attached: boolean }>;
  prData: Map<WorkspaceIdentityKey, PrFacts>;
  associations?: Map<WorkspaceIdentityKey, WorkspacePrEntry>;
  panes: Map<string, PaneInfo[]>;
  maxWidth: number;
  refreshingProjects?: Set<string>;
  errors?: Map<string, string>;
  confirmation?: Props["confirmation"];
}

function renderRow(row: TreeRow, ctx: RenderRowContext): React.ReactNode {
  switch (row.kind) {
    case "confirmation":
      if (row.partIndex !== 0 || !ctx.confirmation) return null;
      return (
        <ConfirmModal
          key="confirmation"
          mode={ctx.confirmation.mode}
          width={ctx.confirmation.width}
          onConfirm={ctx.confirmation.onConfirm}
          onCancel={ctx.confirmation.onCancel}
        />
      );
    case "repo-empty":
      return <RepoEmptyRow key={`repo-empty-${row.repoIndex}`} />;
    case "pending-workspace": {
      const repo = ctx.repos[row.repoIndex];
      if (!repo) return null;
      // Identity only — the lifecycle-progress row beneath shows status.
      return (
        <WorktreeItem
          key={`pending-${repo.id}-${row.branch}`}
          branch={row.branch}
          hasSession={false}
          isAttached={false}
          isSelected={false}
          isExpanded
          maxWidth={ctx.maxWidth}
        />
      );
    }
    case "lifecycle-progress": {
      const repo = ctx.repos[row.repoIndex];
      if (!repo) return null;
      const selectedRepo = ctx.selectedItem
        ? ctx.repos[ctx.selectedItem.repoIndex]
        : undefined;
      const selectedWorktree =
        selectedRepo && ctx.selectedItem && ctx.selectedItem.type !== "repo"
          ? selectedRepo.worktrees[ctx.selectedItem.worktreeIndex]
          : undefined;
      const target = selectedRepo
        ? worktreeWaitCancellationTarget(
            ctx.lifecycle,
            selectedRepo,
            selectedWorktree?.branch,
            selectedWorktree?.path,
          )
        : undefined;
      return (
        <LifecycleProgressRow
          key={
            row.worktreePath === undefined
              ? `lifecycle-open-${repo.id}-${row.branch}`
              : `lifecycle-worktree-${repo.id}-${row.worktreePath}`
          }
          phase={row.phase}
          canCancel={
            target?.repoPath === repo.repoPath &&
            (target.worktreePath === undefined
              ? target.branch === row.branch
              : target.worktreePath === row.worktreePath)
          }
          maxWidth={ctx.maxWidth}
        />
      );
    }
    case "worktree-stats": {
      const repo = ctx.repos[row.repoIndex];
      const wt = repo?.worktrees[row.worktreeIndex];
      if (!repo || !wt) return null;
      return (
        <WorktreeStatsRow
          key={`wt-stats-${repo.id}-${wt.path}`}
          sync={formatSync(wt.sync)}
          changedFiles={wt.changedFiles}
        />
      );
    }
    case "repo":
      return renderRepoRow(row.itemIndex, ctx);
    case "worktree":
      return renderWorktreeRow(row.itemIndex, ctx);
    case "detail":
      return renderDetailRow(row.itemIndex, ctx, 0, row.prLine);
    case "detail-pr-cont":
      return renderDetailRow(row.itemIndex, ctx, row.pieceIndex, row.prLine);
  }
}

function renderRepoRow(idx: number, ctx: RenderRowContext): React.ReactNode {
  const item = ctx.items[idx];
  if (item?.type !== "repo") return null;
  const repo = ctx.repos[item.repoIndex];
  if (!repo) return null;

  const childSelected =
    idx !== ctx.selectedIndex &&
    !!ctx.selectedItem &&
    ctx.selectedItem.type !== "repo" &&
    ctx.selectedItem.repoIndex === item.repoIndex;

  return (
    <RepoNode
      key={`repo-${repo.id}`}
      project={repo.project}
      isSelected={idx === ctx.selectedIndex}
      isChildSelected={childSelected}
      isHovered={idx === ctx.hoveredItemIndex}
      maxWidth={ctx.maxWidth}
      isRefreshing={ctx.refreshingProjects?.has(repo.repoPath)}
      hasError={ctx.errors?.has(repo.repoPath)}
    />
  );
}

function renderWorktreeRow(
  idx: number,
  ctx: RenderRowContext,
): React.ReactNode {
  const item = ctx.items[idx];
  if (item?.type !== "worktree") return null;
  const repo = ctx.repos[item.repoIndex];
  if (!repo) return null;

  const wt = repo.worktrees[item.worktreeIndex];
  if (!wt) return null;

  const sessionName = workspaceSessionName(
    workspaceSessionTarget(repo.repoPath, wt),
  );
  const worktreeKey = worktreeIdentityKey(repo.repoPath, wt.path);
  const session = ctx.sessionMap.get(worktreeKey);
  const wtPr = ctx.prData.get(workspaceIdentityKey(repo.repoPath, wt.branch));
  const wtPanes = ctx.panes.get(sessionName);
  const hasExpandableData =
    !!wtPr ||
    !!ctx.associations?.get(workspaceIdentityKey(repo.repoPath, wt.branch))
      ?.candidates.length ||
    (wtPanes && wtPanes.length > 0);

  const wtChildSelected =
    idx !== ctx.selectedIndex &&
    !!ctx.selectedItem &&
    ctx.selectedItem.type === "detail" &&
    ctx.selectedItem.repoIndex === item.repoIndex &&
    ctx.selectedItem.worktreeIndex === item.worktreeIndex;

  return (
    <WorktreeItem
      key={`wt-${repo.id}-${wt.path}`}
      branch={wt.branch}
      worktreePath={wt.path}
      showWorktreePath={ctx.pathsToShow.has(wt.path)}
      agentSummary={ctx.agents?.summaries.get(worktreeKey)}
      hasSession={!!session}
      isAttached={session?.attached ?? false}
      isSelected={idx === ctx.selectedIndex}
      isChildSelected={wtChildSelected}
      isHovered={idx === ctx.hoveredItemIndex}
      isExpanded={isWorktreeEffectivelyExpanded({
        expandedWorkspaceKeys: ctx.expandedWorkspaceKeys,
        lifecycle: ctx.lifecycle,
        repoPath: repo.repoPath,
        branch: wt.branch,
        worktreePath: wt.path,
      })}
      hasExpandableData={!!hasExpandableData}
      maxWidth={ctx.maxWidth}
    />
  );
}

function renderDetailRow(
  idx: number,
  ctx: RenderRowContext,
  pieceIndex: number,
  prLine?: string,
): React.ReactNode {
  const item = ctx.items[idx];
  if (item?.type !== "detail") return null;
  const repo = ctx.repos[item.repoIndex];
  const wt = repo?.worktrees[item.worktreeIndex];
  if (!repo || !wt) return null;
  const key = getDetailRowKey(repo.id, wt.path, item);

  return (
    <DetailRow
      key={pieceIndex > 0 ? `${key}-cont-${pieceIndex}` : key}
      item={item}
      isSelected={idx === ctx.selectedIndex}
      isHovered={idx === ctx.hoveredItemIndex}
      maxWidth={ctx.maxWidth}
      prLine={prLine}
    />
  );
}
