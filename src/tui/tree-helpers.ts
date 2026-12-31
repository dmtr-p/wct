import { basename } from "node:path";
import type { AgentObservation } from "../services/agent-model";
import {
  type WorkspaceIdentityKey,
  worktreeIdentityKey,
} from "../services/identities";
import type { WorkspacePrEntry } from "../services/pr-cache-service";
import { type PrFacts, prIdentity } from "../services/pr-model";
import { worktreeSessionName } from "../services/session-identity";
import { formatSync } from "../services/worktree-service";
import {
  isLifecycleActive,
  type LifecycleEntry,
  lifecycleEntryFor,
  type LifecyclePhase,
  type LifecycleState,
  type LifecycleTarget,
  workspaceIdentityKey,
  worktreeLifecycleTarget,
} from "./lifecycle";
import { wrapPrTitle } from "./pr-layout";
import type { PrMenuAnchor } from "./pr-menu-layout";
import { candidatePrLabel, derivePrPresentation } from "./pr-status";
import {
  type DetailActivation,
  Mode,
  type PaneInfo,
  type RepoInfo,
  type TreeItem,
  type WorktreeInfo,
} from "./types";
import { terminalSingleLine } from "./utils/truncate";

const NO_LIFECYCLE: LifecycleState = new Map();
const worktreeCollator = new Intl.Collator("en", { numeric: true });

type WorktreeOrder = Pick<WorktreeInfo, "branch"> &
  Partial<Pick<WorktreeInfo, "isMainWorktree" | "path">>;

export function compareWorktreeOrder(
  a: WorktreeOrder,
  b: WorktreeOrder,
): number {
  const mainOrder =
    Number(b.isMainWorktree ?? false) - Number(a.isMainWorktree ?? false);
  if (mainOrder !== 0) return mainOrder;
  if (a.branch !== b.branch) return compareWorktreeNames(a.branch, b.branch);
  return compareWorktreeNames(a.path ?? "", b.path ?? "");
}

function compareWorktreeNames(a: string, b: string): number {
  if (a === b) return 0;
  // Collation can equate distinct names, such as "01" and "1".
  return worktreeCollator.compare(a, b) || (a < b ? -1 : 1);
}

export function worktreeLabel(
  target:
    | Pick<WorktreeInfo, "branch" | "path" | "isDetached">
    | Pick<LifecycleTarget, "branch" | "worktreePath" | "isDetached">,
  showPath = false,
): string {
  const { branch } = target;
  const worktreePath = "path" in target ? target.path : target.worktreePath;
  if (!target.isDetached || !worktreePath) return branch;
  const directory = terminalSingleLine(
    showPath ? worktreePath : basename(worktreePath),
  );
  return directory ? `${directory} ${branch}` : branch;
}

export function detachedPathsWithSharedNames(
  repos: readonly RepoInfo[],
): Set<string> {
  const paths = new Set<string>();
  for (const repo of repos) {
    const firstPathByLabel = new Map<string, string>();
    for (const worktree of repo.worktrees) {
      if (!worktree.isDetached) continue;
      const label = worktreeLabel(worktree);
      const firstPath = firstPathByLabel.get(label);
      if (firstPath === undefined) {
        firstPathByLabel.set(label, worktree.path);
      } else if (firstPath !== worktree.path) {
        paths.add(firstPath);
        paths.add(worktree.path);
      }
    }
  }
  return paths;
}

export function prExpansionKey(
  workspaceKey: WorkspaceIdentityKey,
  pr: PrFacts,
): string {
  return `${workspaceKey}\0${prIdentity(pr)}`;
}

export function worktreeExpansionKey({
  repoPath,
  branch,
  worktreePath,
  isDetached,
}: LifecycleTarget): WorkspaceIdentityKey {
  return isDetached && worktreePath !== undefined
    ? worktreeIdentityKey(repoPath, worktreePath)
    : workspaceIdentityKey(repoPath, branch);
}

/**
 * Lifecycle expansion must not change the user's stored expansion preference.
 */
export function isWorktreeEffectivelyExpanded({
  expandedWorkspaceKeys,
  lifecycle = NO_LIFECYCLE,
  ...target
}: LifecycleTarget & {
  expandedWorkspaceKeys?: Set<WorkspaceIdentityKey>;
  lifecycle?: LifecycleState;
}): boolean {
  return (
    expandedWorkspaceKeys?.has(worktreeExpansionKey(target)) ||
    isLifecycleActive(lifecycle, target)
  );
}

interface BuildTreeOptions {
  agents?: ReadonlyMap<string, AgentObservation>;
  repos: RepoInfo[];
  expandedWorkspaceKeys?: Set<WorkspaceIdentityKey>;
  lifecycle?: LifecycleState;
  prData: Map<WorkspaceIdentityKey, PrFacts>;
  associations?: ReadonlyMap<WorkspaceIdentityKey, WorkspacePrEntry>;
  expandedPrKeys?: Set<string>;
  panes: ReadonlyMap<string, PaneInfo[]>;
}

interface BuildTreeRowsOptions {
  items: TreeItem[];
  repos: RepoInfo[];
  expandedWorkspaceKeys?: Set<WorkspaceIdentityKey>;
  lifecycle?: LifecycleState;
  /** Defaults to `Infinity` so callers that don't model wrapping keep a 1:1 row-per-detail mapping. */
  maxWidth?: number;
}

/**
 * Null item indices make visual-only rows unselectable. Wrapped PR lines
 * share their PR's item index so clicking any continuation selects the PR.
 */
export type TreeRow =
  | { itemIndex: number; kind: "repo" }
  | { itemIndex: null; kind: "repo-empty"; repoIndex: number }
  | { itemIndex: number; kind: "worktree" }
  | {
      itemIndex: null;
      kind: "worktree-stats";
      repoIndex: number;
      worktreeIndex: number;
    }
  | { itemIndex: number; kind: "detail"; prLine?: string }
  | {
      itemIndex: number;
      kind: "detail-pr-cont";
      pieceIndex: number;
      prLine: string;
    }
  | {
      itemIndex: null;
      kind: "pending-workspace";
      repoIndex: number;
      branch: string;
    }
  | {
      itemIndex: null;
      kind: "lifecycle-progress";
      repoIndex: number;
      branch: string;
      /** Keep the operation's original target when an Open discovers its checkout. */
      worktreePath?: string;
      phase: LifecyclePhase;
    }
  | ConfirmationRow;

/** Space reserved in a list for an inline confirmation or PR menu. */
export interface ConfirmationRow {
  itemIndex: null;
  kind: "confirmation";
  partIndex: number;
}

export function confirmationRows(count: number): ConfirmationRow[] {
  return Array.from({ length: count }, (_, partIndex) => ({
    itemIndex: null,
    kind: "confirmation",
    partIndex,
  }));
}

export function insertConfirmationRows(
  rows: TreeRow[],
  anchorItemIndex: number,
  rowCount: number,
): TreeRow[] {
  // Wrapped PR titles span several rows.
  const anchorRowIndex = rows.findLastIndex(
    (row) => row.itemIndex === anchorItemIndex,
  );
  if (anchorRowIndex === -1 || rowCount <= 0) return rows;

  return rows.toSpliced(anchorRowIndex + 1, 0, ...confirmationRows(rowCount));
}

export function confirmationRowRange(
  rows: TreeRow[],
): { start: number; end: number } | null {
  const start = rows.findIndex(
    (row) => row.kind === "confirmation" && row.partIndex === 0,
  );
  if (start === -1) return null;

  let end = start;
  while (rows[end + 1]?.kind === "confirmation") end += 1;
  return { start, end };
}

export function scrollRangeToKeepVisible(
  range: { start: number; end: number },
  scrollOffset: number,
  viewportRows: number,
): number {
  if (viewportRows <= 0) return scrollOffset;
  const rangeRows = range.end - range.start + 1;
  if (rangeRows > viewportRows) return range.start;
  if (range.start < scrollOffset) return range.start;
  if (range.end >= scrollOffset + viewportRows) {
    return range.end - viewportRows + 1;
  }
  return scrollOffset;
}

interface ResolveSelectedPaneOptions {
  repos: RepoInfo[];
  items: TreeItem[];
  panes: ReadonlyMap<string, PaneInfo[]>;
  selectedIndex: number;
}

interface SelectedPaneResolution {
  pane: PaneInfo;
  label: string;
  workspaceKey: WorkspaceIdentityKey;
}

interface ResolveRecoveredSelectionIndexOptions {
  prevTree: TreeItem[];
  prevRepos: RepoInfo[];
  treeItems: TreeItem[];
  prevSelectionId: string | null;
  prevSelectionParentId?: string | null;
  /**
   * Pane recovery falls back to the worktree only during an active lifecycle;
   * an ordinary pane disappearance clamps to the adjacent row. PR and candidate
   * details can recover to their enclosing items without an active lifecycle.
   */
  lifecycle?: LifecycleState;
  selectedIndex: number;
  repos: RepoInfo[];
  skipIdentityRecovery?: boolean;
}

export function resolveWorktreeTarget(
  repos: readonly RepoInfo[],
  target: LifecycleTarget,
) {
  const repo = repos.find(
    (candidate) => candidate.repoPath === target.repoPath,
  );
  const worktree = repo?.worktrees.find(
    (wt) =>
      wt.path === target.worktreePath &&
      wt.branch === target.branch &&
      Boolean(wt.isDetached) === Boolean(target.isDetached),
  );
  return repo && worktree ? { repo, worktree } : undefined;
}

export function resolveConfirmationAnchorItemIndex(
  mode: Mode,
  items: TreeItem[],
  repos: RepoInfo[],
  pendingRemoval = false,
): number | null {
  if (mode.type === "ConfirmRemoveProject") {
    const repoIndex = items.findIndex((item) => {
      if (item.type !== "repo") return false;
      const repo = repos[item.repoIndex];
      return (
        repo?.repoPath === mode.repoPath &&
        (pendingRemoval || repo.id === mode.registrationId)
      );
    });
    return repoIndex === -1 ? null : repoIndex;
  }

  if (mode.type === "ConfirmKill") {
    const paneIndex = items.findIndex((item) => {
      if (item.type !== "detail" || item.detailKind !== "pane") return false;
      if (item.meta.paneId !== mode.paneId) return false;
      const repo = repos[item.repoIndex];
      const worktree = repo?.worktrees[item.worktreeIndex];
      return (
        repo !== undefined &&
        worktree !== undefined &&
        worktreeExpansionKey(
          worktreeLifecycleTarget(repo.repoPath, worktree),
        ) === mode.workspaceKey
      );
    });
    return paneIndex === -1 ? null : paneIndex;
  }

  if (
    mode.type !== "ConfirmDown" &&
    mode.type !== "ConfirmClose" &&
    mode.type !== "ConfirmCloseForce"
  ) {
    return null;
  }

  const target = resolveWorktreeTarget(repos, mode);
  if (!target) return null;
  const worktreeIndex = items.findIndex(
    (item) =>
      item.type === "worktree" &&
      repos[item.repoIndex] === target.repo &&
      target.repo.worktrees[item.worktreeIndex] === target.worktree,
  );
  return worktreeIndex === -1 ? null : worktreeIndex;
}

/**
 * A refresh can replace the row a PR menu was opened from. Fall back to the
 * Workspace's current PR row, then to its branch.
 */
export function resolvePrMenuAnchorItemIndex(
  { itemId, workspace }: PrMenuAnchor,
  items: TreeItem[],
  repos: RepoInfo[],
): number | null {
  const opened = items.findIndex((item) => treeItemId(item, repos) === itemId);
  if (opened >= 0) return opened;
  const target = resolveWorktreeTarget(repos, workspace);
  if (!target) return null;
  const inWorkspace = (item: TreeItem) =>
    item.type !== "repo" &&
    repos[item.repoIndex] === target.repo &&
    target.repo.worktrees[item.worktreeIndex] === target.worktree;
  const pr = items.findIndex(
    (item) =>
      item.type === "detail" &&
      (item.detailKind === "pr" || item.detailKind === "candidate-group") &&
      inWorkspace(item),
  );
  if (pr >= 0) return pr;
  const branch = items.findIndex(inWorkspace);
  return branch >= 0 ? branch : null;
}

export function resolveTreeReturnMode(mode: Mode): Mode {
  return mode.type === "Expanded" ? mode : Mode.Navigate;
}

export function reconcileExpandedWorkspaceKeys(
  previous: Set<WorkspaceIdentityKey>,
  repos: RepoInfo[],
): Set<WorkspaceIdentityKey> {
  const available = new Set<WorkspaceIdentityKey>(
    repos.flatMap((repo) =>
      repo.worktrees.map((worktree) =>
        worktreeExpansionKey(worktreeLifecycleTarget(repo.repoPath, worktree)),
      ),
    ),
  );
  const uncertainRepoPrefixes = repos
    .filter((repo) => repo.error !== undefined)
    .flatMap((repo) => [
      workspaceIdentityKey(repo.repoPath, ""),
      worktreeIdentityKey(repo.repoPath, ""),
    ]);
  const next = new Set(
    [...previous].filter(
      (key) =>
        available.has(key) ||
        uncertainRepoPrefixes.some((prefix) => key.startsWith(prefix)),
    ),
  );
  return next.size === previous.size ? previous : next;
}

export function openPrActivation(
  repoPath: string,
  pr: PrFacts,
  url = pr.url,
): DetailActivation {
  return {
    type: "open-pr",
    repoPath,
    number: pr.number,
    ...(url ? { url } : {}),
  };
}

export function buildTreeItems({
  repos,
  expandedWorkspaceKeys,
  lifecycle = NO_LIFECYCLE,
  prData,
  associations,
  expandedPrKeys,
  panes,
  agents,
}: BuildTreeOptions): TreeItem[] {
  const items: TreeItem[] = [];
  for (let ri = 0; ri < repos.length; ri++) {
    const repo = repos[ri];
    if (!repo) {
      continue;
    }

    items.push({ type: "repo", repoIndex: ri });
    for (let wi = 0; wi < repo.worktrees.length; wi++) {
      items.push({ type: "worktree", repoIndex: ri, worktreeIndex: wi });

      const wt = repo.worktrees[wi];
      if (!wt) continue;
      const target = worktreeLifecycleTarget(repo.repoPath, wt);
      // Keep detail rows from moving under the cursor when a lifecycle phase changes.
      if (
        lifecycleEntryFor(lifecycle, target) ||
        !expandedWorkspaceKeys?.has(worktreeExpansionKey(target))
      )
        continue;

      const sessionName = worktreeSessionName(repo.repoPath, wt);

      const workspaceKey = workspaceIdentityKey(repo.repoPath, wt.branch);
      const association = wt.isDetached
        ? undefined
        : associations?.get(workspaceKey);
      const pr = wt.isDetached ? undefined : prData.get(workspaceKey);
      if (pr) {
        const prKey = prExpansionKey(workspaceKey, pr);
        const presentation = derivePrPresentation(pr);
        const expanded = expandedPrKeys?.has(prKey) ?? false;
        const openUrl = openPrActivation(repo.repoPath, pr);
        items.push({
          type: "detail",
          repoIndex: ri,
          worktreeIndex: wi,
          detailKind: "pr",
          label: `#${pr.number} ${presentation.primary}`,
          meta: {
            prKey,
            presentation,
            pr,
            expanded,
          },
          activation: openUrl,
        });
        if (expanded) {
          for (const detail of presentation.details) {
            items.push({
              type: "detail",
              repoIndex: ri,
              worktreeIndex: wi,
              detailKind: detail.key === "title" ? "pr-title" : "pr-fact",
              label: detail.text,
              meta:
                detail.key === "title"
                  ? { prKey }
                  : { prKey, factKey: detail.key, tone: detail.tone },
              activation: detail.url
                ? openPrActivation(repo.repoPath, pr, detail.url)
                : openUrl,
            } as TreeItem);
          }
          if (association?.newerOpenPr) {
            const candidate = association.candidates.find(
              (other) =>
                other.state === "OPEN" &&
                other.number === association.newerOpenPr &&
                prIdentity(other) !== prIdentity(pr),
            );
            items.push({
              type: "detail",
              repoIndex: ri,
              worktreeIndex: wi,
              detailKind: "pr-fact",
              label: `Newer open PR: #${association.newerOpenPr}`,
              meta: { prKey, factKey: "newer", candidate },
              ...(candidate
                ? { activation: openPrActivation(repo.repoPath, candidate) }
                : {}),
            });
          }
        }
      } else if (association?.candidates.length || association?.link) {
        const groupKey = `${workspaceKey}\0candidates`;
        const expanded = expandedPrKeys?.has(groupKey) ?? false;
        items.push({
          type: "detail",
          repoIndex: ri,
          worktreeIndex: wi,
          detailKind: "candidate-group",
          label:
            association.link && !association.candidates.length
              ? `Linked PR: ${association.link.baseRepository}#${association.link.number}`
              : `${association.candidates.length} candidate PR${association.candidates.length === 1 ? "" : "s"}`,
          meta: {
            groupKey,
            expanded,
            ...(association.candidates.length ? {} : { linkOnly: true }),
          },
        });
        if (expanded)
          for (const candidate of association.candidates) {
            items.push({
              type: "detail",
              repoIndex: ri,
              worktreeIndex: wi,
              detailKind: "candidate",
              label: candidatePrLabel(candidate),
              meta: { groupKey, pr: candidate },
              ...(candidate.url
                ? { activation: openPrActivation(repo.repoPath, candidate) }
                : {}),
            });
          }
      }

      const sessionPanes = panes.get(sessionName);
      if (sessionPanes && sessionPanes.length > 0) {
        items.push({
          type: "detail",
          repoIndex: ri,
          worktreeIndex: wi,
          detailKind: "pane-header",
          label: `Panes (${sessionPanes.length})`,
        });
        for (const pane of sessionPanes) {
          items.push({
            type: "detail",
            repoIndex: ri,
            worktreeIndex: wi,
            detailKind: "pane",
            label: `${pane.window}:${pane.paneIndex} ${pane.command}`,
            meta: {
              paneId: pane.paneId,
              zoomed: pane.zoomed,
              active: pane.active,
              window: pane.window,
              paneIndex: pane.paneIndex,
              command: pane.command,
              agent: agents?.get(pane.paneId),
            },
            activation: { type: "jump-pane", paneId: pane.paneId },
          });
        }
      }
    }
  }
  return items;
}

function pendingWorkspacesByRepoIndex(
  repos: RepoInfo[],
  lifecycle: LifecycleState,
): Map<number, LifecycleEntry[]> {
  const pending = new Map<number, LifecycleEntry[]>();
  if (lifecycle.size === 0) return pending;
  for (let ri = 0; ri < repos.length; ri++) {
    const repo = repos[ri];
    if (!repo) continue;
    const branches = new Set(
      repo.worktrees.filter((wt) => !wt.isDetached).map((wt) => wt.branch),
    );
    for (const entry of lifecycle.values()) {
      if (entry.operation !== "open") continue;
      if (entry.repoPath !== repo.repoPath) continue;
      if (branches.has(entry.branch)) continue;
      const existing = pending.get(ri) ?? [];
      existing.push(entry);
      pending.set(ri, existing);
    }
    // Pop the next pending entry while walking the repo's sorted checkouts.
    pending.get(ri)?.sort((a, b) => compareWorktreeOrder(b, a));
  }
  return pending;
}

/**
 * Each entry must occupy one terminal row so viewport slicing accounts for
 * wrapped PR titles and lifecycle progress.
 */
export function buildTreeRows({
  items,
  repos,
  expandedWorkspaceKeys,
  lifecycle = NO_LIFECYCLE,
  maxWidth = Number.POSITIVE_INFINITY,
}: BuildTreeRowsOptions): TreeRow[] {
  const rows: TreeRow[] = [];
  const pendingWorkspaces = pendingWorkspacesByRepoIndex(repos, lifecycle);

  const pushPendingWorkspace = (repoIndex: number, entry: LifecycleEntry) => {
    rows.push({
      itemIndex: null,
      kind: "pending-workspace",
      repoIndex,
      branch: entry.branch,
    });
    rows.push({
      itemIndex: null,
      kind: "lifecycle-progress",
      repoIndex,
      branch: entry.branch,
      worktreePath: entry.worktreePath,
      phase: entry.phase,
    });
  };

  const emitPending = (repoIndex: number, before?: WorktreeInfo) => {
    const repoPending = pendingWorkspaces.get(repoIndex);
    if (!repoPending) return;
    let entry = repoPending.at(-1);
    while (entry && (!before || compareWorktreeOrder(entry, before) < 0)) {
      repoPending.pop();
      pushPendingWorkspace(repoIndex, entry);
      entry = repoPending.at(-1);
    }
  };

  let currentRepoIndex = -1;
  for (let idx = 0; idx < items.length; idx++) {
    const item = items[idx];
    if (!item) continue;

    const repo = repos[item.repoIndex];
    if (!repo) continue;

    if (item.type === "repo") {
      emitPending(currentRepoIndex);
      currentRepoIndex = item.repoIndex;
      rows.push({ itemIndex: idx, kind: "repo" });
      if (
        repo.worktrees.length === 0 &&
        !pendingWorkspaces.has(item.repoIndex)
      ) {
        rows.push({
          itemIndex: null,
          kind: "repo-empty",
          repoIndex: item.repoIndex,
        });
      }
      continue;
    }

    if (item.type === "detail") {
      // Wrap once so rendering cannot change the row count.
      if (
        item.detailKind === "pr-title" ||
        (item.detailKind === "pr-fact" &&
          (item.meta.factKey.startsWith("request:") ||
            item.meta.factKey.startsWith("check:") ||
            item.meta.factKey === "review-status" ||
            item.meta.factKey === "discussion"))
      ) {
        const lines = wrapPrTitle(item.label, maxWidth);
        rows.push({ itemIndex: idx, kind: "detail", prLine: lines[0] ?? "" });
        for (let piece = 1; piece < lines.length; piece++) {
          rows.push({
            itemIndex: idx,
            kind: "detail-pr-cont",
            pieceIndex: piece,
            prLine: lines[piece] ?? "",
          });
        }
      } else {
        rows.push({ itemIndex: idx, kind: "detail" });
      }
      continue;
    }

    const worktreeIndex = item.worktreeIndex;
    const wt = repo.worktrees[worktreeIndex];
    if (!wt) continue;

    emitPending(item.repoIndex, wt);
    rows.push({ itemIndex: idx, kind: "worktree" });

    const target = worktreeLifecycleTarget(repo.repoPath, wt);
    const lifecycleEntry = lifecycleEntryFor(lifecycle, target);
    if (lifecycleEntry) {
      // Takes the stats row's place for the checkout running the operation.
      rows.push({
        itemIndex: null,
        kind: "lifecycle-progress",
        repoIndex: item.repoIndex,
        branch: wt.branch,
        worktreePath: lifecycleEntry.worktreePath,
        phase: lifecycleEntry.phase,
      });
    } else {
      const isExpanded = expandedWorkspaceKeys?.has(
        worktreeExpansionKey(target),
      );
      const sync = formatSync(wt.sync);
      const hasStats = (sync !== "" && sync !== "✓") || wt.changedFiles > 0;
      if (isExpanded && hasStats) {
        rows.push({
          itemIndex: null,
          kind: "worktree-stats",
          repoIndex: item.repoIndex,
          worktreeIndex,
        });
      }
    }
  }

  emitPending(currentRepoIndex);

  return rows;
}

export function firstRowForItem(
  rows: TreeRow[],
  itemIndex: number,
): number | null {
  for (let i = 0; i < rows.length; i++) {
    if (rows[i]?.itemIndex === itemIndex) {
      return i;
    }
  }
  return null;
}

export function clampScrollOffset(
  offset: number,
  rowsLength: number,
  viewportRows: number,
): number {
  const max = Math.max(0, rowsLength - viewportRows);
  if (offset < 0) return 0;
  if (offset > max) return max;
  return offset;
}

/** Nudge only — never re-center. */
export function scrollToKeepVisible(
  rowIndex: number,
  offset: number,
  viewportRows: number,
): number {
  if (viewportRows <= 0) return offset;
  if (rowIndex < offset) {
    return rowIndex;
  }
  if (rowIndex > offset + viewportRows - 1) {
    return rowIndex - viewportRows + 1;
  }
  return offset;
}

function lifecycleProgressRowIndex(
  rows: TreeRow[],
  repos: RepoInfo[],
  mainRepoPath: string,
  branch: string,
  worktreePath?: string,
): number | null {
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row?.kind !== "lifecycle-progress") continue;
    if (
      worktreePath === undefined
        ? row.branch !== branch
        : row.worktreePath !== worktreePath
    )
      continue;
    if (repos[row.repoIndex]?.repoPath !== mainRepoPath) continue;
    return i;
  }
  return null;
}

interface LifecycleReveal {
  /** The operation key to mark revealed, so this happens exactly once. */
  key: WorkspaceIdentityKey;
  scrollOffset: number;
}

/**
 * Leave filtered-out operations unrevealed until their rows exist. Recording
 * returned keys in `revealed` prevents later phase events from moving the viewport.
 */
export function resolveLifecycleReveal({
  rows,
  repos,
  lifecycle,
  revealed,
  scrollOffset,
  viewportRows,
}: {
  rows: TreeRow[];
  repos: RepoInfo[];
  lifecycle: LifecycleState;
  revealed: ReadonlySet<WorkspaceIdentityKey>;
  scrollOffset: number;
  viewportRows: number;
}): LifecycleReveal | null {
  for (const [key, entry] of lifecycle) {
    if (revealed.has(key)) continue;
    const rowIndex = lifecycleProgressRowIndex(
      rows,
      repos,
      entry.repoPath,
      entry.branch,
      entry.worktreePath,
    );
    if (rowIndex === null) continue;
    return {
      key,
      scrollOffset: clampScrollOffset(
        scrollRangeToKeepVisible(
          { start: rowIndex, end: rowIndex },
          scrollOffset,
          viewportRows,
        ),
        rows.length,
        viewportRows,
      ),
    };
  }
  return null;
}

/**
 * Keep inert row kinds here so keyboard and mouse selection use the same rules.
 */
export function isInertTreeItem(item: TreeItem | undefined): boolean {
  return item?.type === "detail" && item.detailKind === "pane-header";
}

function prTreeItemId(
  repoId: string,
  worktreeId: string,
  prKey: string,
): string {
  return `detail:${repoId}/${worktreeId}/pr/${prKey}`;
}

export function treeItemId(item: TreeItem, repos: RepoInfo[]): string | null {
  const repo = repos[item.repoIndex];
  if (!repo) return null;
  if (item.type === "repo") return `repo:${repo.id}`;
  const wt = repo.worktrees[item.worktreeIndex];
  if (!wt) return null;
  const worktreeId = encodeURIComponent(wt.path);
  if (item.type === "worktree") return `wt:${repo.id}/${worktreeId}`;
  const base = `detail:${repo.id}/${worktreeId}/${item.detailKind}`;
  if (item.detailKind === "pr")
    return prTreeItemId(repo.id, worktreeId, item.meta.prKey);
  if (item.detailKind === "pr-title" || item.detailKind === "pr-fact")
    return `${base}/${item.meta.prKey}${item.detailKind === "pr-fact" ? `/${item.meta.factKey}` : ""}`;
  if (item.detailKind === "candidate-group")
    return `${base}/${item.meta.groupKey}`;
  if (item.detailKind === "candidate")
    return `${base}/${item.meta.groupKey}/${item.meta.pr.number}`;
  if (item.detailKind === "pane" && item.meta.paneId)
    return `${base}/${item.meta.paneId}`;
  return base;
}

/**
 * Return the enclosing PR, candidate group, or worktree identity for detail
 * rows. Recovery uses it when collapsing details or starting a lifecycle hides
 * the selected row; other item kinds have no parent fallback.
 */
export function treeItemParentId(
  item: TreeItem,
  repos: RepoInfo[],
): string | null {
  if (item.type !== "detail") return null;
  if (item.detailKind === "pr-title" || item.detailKind === "pr-fact") {
    const repo = repos[item.repoIndex];
    const wt = repo?.worktrees[item.worktreeIndex];
    return repo && wt
      ? prTreeItemId(repo.id, encodeURIComponent(wt.path), item.meta.prKey)
      : null;
  }
  if (item.detailKind === "candidate") {
    return treeItemId(
      {
        type: "detail",
        repoIndex: item.repoIndex,
        worktreeIndex: item.worktreeIndex,
        detailKind: "candidate-group",
        label: "",
        meta: { groupKey: item.meta.groupKey, expanded: false },
      },
      repos,
    );
  }
  return treeItemId(
    {
      type: "worktree",
      repoIndex: item.repoIndex,
      worktreeIndex: item.worktreeIndex,
    },
    repos,
  );
}

export function resolveRecoveredSelectionIndex({
  prevTree,
  prevRepos,
  treeItems,
  prevSelectionId,
  prevSelectionParentId = null,
  lifecycle = NO_LIFECYCLE,
  selectedIndex,
  repos,
  skipIdentityRecovery = false,
}: ResolveRecoveredSelectionIndexOptions): number | null {
  if (
    (prevTree === treeItems && prevRepos === repos) ||
    !prevSelectionId ||
    skipIdentityRecovery
  ) {
    return null;
  }

  const currentItem = treeItems[selectedIndex];
  if (currentItem && treeItemId(currentItem, repos) === prevSelectionId) {
    return null;
  }

  for (let i = 0; i < treeItems.length; i++) {
    const candidate = treeItems[i];
    if (candidate && treeItemId(candidate, repos) === prevSelectionId) {
      return i;
    }
  }

  if (prevSelectionParentId) {
    const oldIndex = prevTree.findIndex(
      (candidate) => treeItemId(candidate, prevRepos) === prevSelectionId,
    );
    const previousItem = prevTree[oldIndex];
    const previousDetailKind =
      previousItem?.type === "detail" ? previousItem.detailKind : null;
    const parentIndex = treeItems.findIndex(
      (candidate) => treeItemId(candidate, repos) === prevSelectionParentId,
    );
    if (
      parentIndex >= 0 &&
      (previousDetailKind === "pr-title" ||
        previousDetailKind === "pr-fact" ||
        previousDetailKind === "candidate")
    )
      return parentIndex;
    if (
      previousDetailKind === "pr" ||
      previousDetailKind === "candidate-group" ||
      previousDetailKind === "candidate" ||
      previousDetailKind === "pr-title" ||
      previousDetailKind === "pr-fact"
    ) {
      const oldOwner =
        oldIndex < 0 ? null : findOwningWorktreeIndex(prevTree, oldIndex);
      const oldWorktree = oldOwner === null ? undefined : prevTree[oldOwner];
      const worktreeId = oldWorktree
        ? treeItemId(oldWorktree, prevRepos)
        : null;
      const currentOwner = treeItems.findIndex(
        (candidate) =>
          candidate.type === "worktree" &&
          treeItemId(candidate, repos) === worktreeId,
      );
      if (currentOwner >= 0) {
        if (
          previousDetailKind === "candidate" ||
          previousDetailKind === "candidate-group"
        ) {
          const next = treeItems[currentOwner + 1];
          if (next?.type === "detail" && next.detailKind === "pr")
            return currentOwner + 1;
        }
        return currentOwner;
      }
    }
    for (let i = 0; i < treeItems.length; i++) {
      const candidate = treeItems[i];
      if (
        candidate?.type !== "worktree" ||
        treeItemId(candidate, repos) !== prevSelectionParentId
      ) {
        continue;
      }
      const repo = repos[candidate.repoIndex];
      const worktree = repo?.worktrees[candidate.worktreeIndex];
      if (
        repo &&
        worktree &&
        isLifecycleActive(
          lifecycle,
          worktreeLifecycleTarget(repo.repoPath, worktree),
        )
      ) {
        return i;
      }
      break;
    }
  }

  if (treeItems.length === 0) {
    return 0;
  }

  if (selectedIndex >= treeItems.length) {
    return treeItems.length - 1;
  }

  return null;
}

export function findOwningWorktreeIndex(
  items: TreeItem[],
  selectedIndex: number,
): number | null {
  const selected = items[selectedIndex];
  if (!selected) {
    return null;
  }

  if (selected.type === "worktree") {
    return selectedIndex;
  }

  if (selected.type !== "detail") {
    return null;
  }

  for (let i = selectedIndex - 1; i >= 0; i--) {
    const candidate = items[i];
    if (candidate?.type === "worktree") {
      return i;
    }
  }

  return null;
}

export function resolveSelectedWorktreeTarget(
  repos: RepoInfo[],
  items: TreeItem[],
  selectedIndex: number,
): { index: number; repo: RepoInfo; worktree: WorktreeInfo } | null {
  const worktreeIndex = findOwningWorktreeIndex(items, selectedIndex);
  if (worktreeIndex === null) return null;

  const item = items[worktreeIndex];
  if (item?.type !== "worktree") return null;

  const repo = repos[item.repoIndex];
  const worktree = repo?.worktrees[item.worktreeIndex];
  if (!repo || !worktree) return null;

  return { index: worktreeIndex, repo, worktree };
}

export function resolveSelectedPane({
  repos,
  items,
  panes,
  selectedIndex,
}: ResolveSelectedPaneOptions): SelectedPaneResolution | null {
  const selected = items[selectedIndex];
  if (selected?.type !== "detail" || selected.detailKind !== "pane") {
    return null;
  }

  const repo = repos[selected.repoIndex];
  const worktree = repo?.worktrees[selected.worktreeIndex];
  if (!repo || !worktree) {
    return null;
  }

  const sessionName = worktreeSessionName(repo.repoPath, worktree);
  const sessionPanes = panes.get(sessionName);
  if (!sessionPanes) {
    return null;
  }

  const paneId = selected.meta.paneId;
  if (!paneId) {
    return null;
  }

  const pane = sessionPanes.find((candidate) => candidate.paneId === paneId);

  if (!pane) {
    return null;
  }

  return {
    pane,
    label: selected.label,
    workspaceKey: worktreeExpansionKey(
      worktreeLifecycleTarget(repo.repoPath, worktree),
    ),
  };
}
