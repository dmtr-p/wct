import type { AgentObservation, AgentState } from "../services/agent-model";
import type { AgentSnapshot } from "../services/agent-service";
import type { WorkspaceIdentityKey } from "../services/identities";
import type { PrFacts } from "../services/pr-model";
import { worktreeSessionName } from "../services/session-identity";
import type { TmuxPaneInfo } from "../services/tmux";
import type { AgentCloseMode } from "./confirm";
import {
  type LifecycleEntry,
  workspaceIdentityKey,
  worktreeLifecycleTarget,
} from "./lifecycle";
import type { PrTone } from "./pr-status";
import { compareWorktreeOrder, worktreeExpansionKey } from "./tree-helpers";
import type { RepoInfo } from "./types";
import { terminalSingleLine } from "./utils/truncate";

export interface AgentListItem {
  id: string;
  paneId: string;
  project: string;
  repoPath: string;
  worktreePath: string;
  branch: string;
  isDetached?: boolean;
  title: string;
  observation: AgentObservation;
  state: AgentState;
  pr?: PrFacts;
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

export type AgentWorkspace = Pick<
  AgentListItem,
  "repoPath" | "project" | "branch" | "worktreePath" | "isDetached" | "pr"
>;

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
  | { kind: "confirmation"; partIndex: number };

/** Empty checkouts still have a position in the current repository scan. */
function closingWorkspaceIndex(
  rows: readonly AgentListRow[],
  repos: readonly RepoInfo[],
  mode: AgentCloseMode,
): number {
  const repoIndex = repos.findIndex((repo) => repo.repoPath === mode.repoPath);
  const repo = repos[repoIndex];
  if (!repo) return rows.length;
  const laterRepos = new Set(
    repos.slice(repoIndex + 1).map((item) => item.repoPath),
  );
  const order = new Map(repo.worktrees.map((wt, index) => [wt.path, index]));
  const position = order.get(mode.worktreePath);
  const next = rows.findIndex((row) => {
    if (row.kind !== "workspace") return false;
    const { repoPath, worktreePath, branch } = row.workspace;
    if (repoPath !== mode.repoPath) return laterRepos.has(repoPath);
    const other = order.get(worktreePath);
    if (position !== undefined && other !== undefined) return other > position;
    // Validation may already have removed the checkout from the scan.
    return (
      compareWorktreeOrder(
        {
          branch,
          path: worktreePath,
          isMainWorktree: worktreePath === repoPath,
        },
        {
          branch: mode.branch,
          path: mode.worktreePath,
          isMainWorktree: mode.worktreePath === repo.repoPath,
        },
      ) > 0
    );
  });
  return next < 0 ? rows.length : next;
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
  const result = rows.slice();
  const itemIndex = items.findIndex(
    (item) =>
      item.id === anchor.id && worktreeExpansionKey(item) === workspaceKey,
  );
  let header = result.findIndex(
    (row) => row.kind === "workspace" && row.workspaceKey === workspaceKey,
  );
  // The last scan can drop the PR association before validation finishes.
  const workspace = { ...mode, pr: prData.get(workspaceKey) ?? anchor.pr };
  const existing = header >= 0;
  if (!existing) header = closingWorkspaceIndex(rows, repos, mode);
  // A closing header keeps its PR link but no longer targets a tmux pane.
  result.splice(header, existing ? 1 : 0, {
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

export function agentConfirmationAnchor(
  rows: readonly AgentListRow[],
  itemIndex: number,
  itemId: string,
  retainedKey?: WorkspaceIdentityKey,
): number {
  return rows.findLastIndex(
    (row) =>
      (row.kind === "agent" &&
        row.itemIndex === itemIndex &&
        row.part === "status") ||
      (row.kind === "workspace" && row.workspaceKey === retainedKey) ||
      (row.kind === "closeProgress" && row.itemId === itemId),
  );
}

export function insertAgentConfirmationRows(
  rows: AgentListRow[],
  anchor: number,
  rowCount: number,
): AgentListRow[] {
  // A pane kill can still be pending after its agent disappears.
  const insertionIndex = anchor < 0 ? rows.length : anchor + 1;
  const confirmationRows: AgentListRow[] = Array.from(
    { length: rowCount },
    (_, partIndex) => ({ kind: "confirmation", partIndex }),
  );
  return [
    ...rows.slice(0, insertionIndex),
    ...confirmationRows,
    ...rows.slice(insertionIndex),
  ];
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
      const session = worktreeSessionName(repo.repoPath, worktree);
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
