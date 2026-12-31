import type { AgentObservation, AgentState } from "../services/agent-model";
import type { AgentSnapshot } from "../services/agent-service";
import type { WorkspaceIdentityKey } from "../services/identities";
import type { PrFacts } from "../services/pr-model";
import {
  workspaceSessionName,
  type WorkspaceSessionTarget,
  workspaceSessionTarget,
} from "../services/session-identity";
import type { TmuxPaneInfo } from "../services/tmux";
import {
  type AgentCloseMode,
  type AgentConfirmMode,
  confirmModalRowCount,
} from "./confirm";
import {
  type LifecycleEntry,
  workspaceIdentityKey,
  worktreeLifecycleTarget,
} from "./lifecycle";
import type { PrTone } from "./pr-status";
import {
  compareWorktreeOrder,
  type ConfirmationRow,
  worktreeExpansionKey,
} from "./tree-helpers";
import type { RepoInfo } from "./types";
import { terminalSingleLine } from "./utils/truncate";

export interface AgentWorkspace {
  project: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  isDetached?: boolean;
  pr?: PrFacts;
}

export interface AgentListItem extends AgentWorkspace {
  id: string;
  paneId: string;
  sessionTarget: WorkspaceSessionTarget;
  title: string;
  observation: AgentObservation;
  state: AgentState;
}

const agentParts = ["title", "status"] as const;
export const AGENT_SPINNER = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";

export function isLiveWorkingAgent(item: AgentListItem): boolean {
  return item.state === "working" && item.observation.freshness === "fresh";
}

const prIcons = {
  OPEN: { symbol: "↗", octicon: "\uf407", tone: "green" },
  MERGED: { symbol: "✓", octicon: "\uf419", tone: "mauve" },
  CLOSED: { symbol: "×", octicon: "\uf4dc", tone: "red" },
  DRAFT: { symbol: "◌", octicon: "\uf4dd", tone: "muted" },
} as const;

export function agentPrLabel(
  pr: PrFacts,
  nerdFont: boolean,
): {
  text: string;
  tone: PrTone;
} {
  const icon = prIcons[pr.state === "OPEN" && pr.isDraft ? "DRAFT" : pr.state];
  return {
    text: `${nerdFont ? icon.octicon : icon.symbol} #${pr.number}`,
    tone: icon.tone,
  };
}

export type AgentListRow =
  | {
      kind: "workspace";
      workspaceKey: WorkspaceIdentityKey;
      workspace: AgentWorkspace;
      /** A shared header cannot target a specific pane. */
      itemIndex?: number;
    }
  | { kind: "agent"; itemIndex: number; part: (typeof agentParts)[number] }
  | {
      kind: "closeProgress";
      entry: LifecycleEntry;
      itemId: string;
      itemIndex?: number;
    }
  | ConfirmationRow;

function worktreeOrder({
  branch,
  worktreePath: path,
  repoPath,
}: AgentWorkspace) {
  return { branch, path, isMainWorktree: path === repoPath };
}

/** Empty checkouts still have a position in the current repository scan. */
function emptyWorkspaceIndex(
  rows: readonly AgentListRow[],
  repos: readonly RepoInfo[],
  workspace: AgentWorkspace,
): number {
  const repoIndex = repos.findIndex(
    (repo) => repo.repoPath === workspace.repoPath,
  );
  const repo = repos[repoIndex];
  if (!repo) return rows.length;
  const laterRepos = new Set(
    repos.slice(repoIndex + 1).map((item) => item.repoPath),
  );
  const order = new Map(repo.worktrees.map((wt, index) => [wt.path, index]));
  const position = order.get(workspace.worktreePath);
  const next = rows.findIndex((row) => {
    if (row.kind !== "workspace") return false;
    const { repoPath, worktreePath } = row.workspace;
    if (repoPath !== workspace.repoPath) return laterRepos.has(repoPath);
    const other = order.get(worktreePath);
    if (position !== undefined && other !== undefined) return other > position;
    // Validation may already have removed the checkout from the scan.
    return (
      compareWorktreeOrder(
        worktreeOrder(row.workspace),
        worktreeOrder(workspace),
      ) > 0
    );
  });
  return next < 0 ? rows.length : next;
}

// A pane can move to another checkout without changing its generation.
function matchesClosingAgent(item: AgentListItem, mode: AgentCloseMode) {
  return (
    item.id === mode.agentAnchor.id &&
    worktreeExpansionKey(item) === mode.workspaceKey
  );
}

/** Keep one header even when the closing pane exits before its siblings. */
export function insertClosingWorkspace(
  rows: AgentListRow[],
  items: AgentListItem[],
  repos: readonly RepoInfo[],
  mode: AgentCloseMode,
  prData: ReadonlyMap<WorkspaceIdentityKey, PrFacts>,
  entry?: LifecycleEntry,
): AgentListRow[] {
  const { agentAnchor: anchor, workspaceKey } = mode;
  const itemIndex = items.findIndex((item) => matchesClosingAgent(item, mode));
  if (!entry && itemIndex >= 0) return rows;
  let header = rows.findIndex(
    (row) => row.kind === "workspace" && row.workspaceKey === workspaceKey,
  );
  // The last scan can drop the PR association before validation finishes.
  const workspace = { ...mode, pr: prData.get(workspaceKey) ?? anchor.pr };
  const existing = header >= 0;
  if (!existing) header = emptyWorkspaceIndex(rows, repos, mode);
  // A closing header keeps its PR link but no longer targets a tmux pane.
  const result = rows.toSpliced(header, existing ? 1 : 0, {
    kind: "workspace",
    workspaceKey,
    workspace,
  });
  if (entry) {
    const title = result.findIndex(
      (row) => row.kind === "agent" && row.itemIndex === itemIndex,
    );
    const progress: AgentListRow = {
      kind: "closeProgress",
      entry,
      itemId: anchor.id,
      itemIndex: itemIndex < 0 ? undefined : itemIndex,
    };
    if (title < 0) result.splice(header + 1, 0, progress);
    else result.splice(title, agentParts.length, progress);
  }
  return result;
}

/** The Workspace header stays above its PR menu even if every agent exits. */
export function retainWorkspaceHeader(
  rows: AgentListRow[],
  repos: readonly RepoInfo[],
  workspace: AgentWorkspace,
): { rows: AgentListRow[]; header: number } {
  const workspaceKey = worktreeExpansionKey(workspace);
  const header = rows.findIndex(
    (row) => row.kind === "workspace" && row.workspaceKey === workspaceKey,
  );
  if (header >= 0) return { rows, header };
  const index = emptyWorkspaceIndex(rows, repos, workspace);
  return {
    rows: rows.toSpliced(index, 0, {
      kind: "workspace",
      workspaceKey,
      workspace,
    }),
    header: index,
  };
}

export function agentConfirmationLayout(
  rows: readonly AgentListRow[],
  items: readonly AgentListItem[],
  mode: AgentConfirmMode,
  width: number,
  viewportRows: number,
) {
  const anchor = rows.findLastIndex((row) => {
    if (row.kind === "agent") {
      const item = items[row.itemIndex];
      if (!item) return false;
      return mode.type === "ConfirmAgentKill"
        ? item.id === mode.itemId
        : matchesClosingAgent(item, mode);
    }
    if (row.kind === "closeProgress")
      return mode.type === "ConfirmAgentKill"
        ? row.itemId === mode.itemId
        : worktreeExpansionKey(row.entry) === mode.workspaceKey;
    if (row.kind === "workspace")
      return (
        mode.type !== "ConfirmAgentKill" &&
        row.workspaceKey === mode.workspaceKey
      );
    return false;
  });
  // A pending kill can outlive its pane. Keep the dialog at the end.
  const start = anchor < 0 ? rows.length : anchor + 1;
  const progress = rows[anchor]?.kind === "closeProgress" ? 1 : 0;
  const header = rows[anchor - progress]?.kind === "workspace" ? 1 : 0;
  // The compact dialog needs two borders, a question and its actions.
  const contextRows = Math.min(
    progress + header,
    Math.max(0, viewportRows - 4),
  );
  const room = viewportRows - contextRows;
  const compact = room < 5;
  const maxQuestionRows = Math.max(1, room - 4);
  const count = confirmModalRowCount(mode, width, maxQuestionRows, compact);
  return { mode, start, count, contextRows, maxQuestionRows, compact };
}

export function buildAgentList(
  repos: readonly RepoInfo[],
  snapshot: AgentSnapshot,
  panes: ReadonlyMap<string, readonly TmuxPaneInfo[]>,
  prData?: ReadonlyMap<WorkspaceIdentityKey, PrFacts>,
): { items: AgentListItem[]; rows: AgentListRow[] } {
  const agents: AgentListItem[] = [];
  const rows: AgentListRow[] = [];
  for (const repo of repos) {
    const seen = new Set<string>();
    for (const worktree of repo.worktrees) {
      const sessionTarget = workspaceSessionTarget(repo.repoPath, worktree);
      const session = workspaceSessionName(sessionTarget);
      const pr = worktree.isDetached
        ? undefined
        : prData?.get(workspaceIdentityKey(repo.repoPath, worktree.branch));
      const sessionPanes = new Map(
        panes.get(session)?.map((pane) => [pane.paneId, pane]),
      );
      for (const paneId of snapshot.memberships.get(session) ?? []) {
        const observation = snapshot.observations.get(paneId);
        if (!observation || seen.has(paneId)) continue;
        seen.add(paneId);
        agents.push({
          id: JSON.stringify([repo.repoPath, paneId, observation.generation]),
          paneId,
          sessionTarget,
          project: terminalSingleLine(repo.project),
          ...worktreeLifecycleTarget(repo.repoPath, worktree),
          title: terminalSingleLine(sessionPanes.get(paneId)?.title ?? ""),
          observation,
          state:
            observation.freshness === "unavailable"
              ? "unknown"
              : observation.state,
          pr,
        });
      }
    }
  }
  // Preserve checkout and pane order when observations change state.
  const items: AgentListItem[] = [];
  const groups = Map.groupBy(agents, (item) => worktreeExpansionKey(item));
  for (const [workspaceKey, group] of groups) {
    const workspace = group[0];
    if (!workspace) continue;
    rows.push({
      kind: "workspace",
      workspaceKey,
      workspace,
      itemIndex: group.length === 1 ? items.length : undefined,
    });
    for (const item of group) {
      const itemIndex = items.push(item) - 1;
      for (const part of agentParts)
        rows.push({ kind: "agent", itemIndex, part });
    }
  }
  return { items, rows };
}
