import type { AgentObservation, AgentState } from "../services/agent-model";
import type { AgentSnapshot } from "../services/agent-service";
import type { WorkspaceIdentityKey } from "../services/identities";
import type { PrFacts } from "../services/pr-model";
import { worktreeSessionName } from "../services/session-identity";
import type { TmuxPaneInfo } from "../services/tmux";
import {
  type LifecycleEntry,
  type LifecyclePhase,
  workspaceIdentityKey,
  worktreeLifecycleTarget,
} from "./lifecycle";
import type { PrTone } from "./pr-status";
import type { AgentCloseAnchor, RepoInfo } from "./types";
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

const priority = { blocked: 0, idle: 1, unknown: 2, working: 3 };
const agentParts = ["workspace", "title", "status"] as const;
export const AGENT_ROWS = agentParts.length;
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
  LifecycleEntry,
  "project" | "branch" | "worktreePath" | "isDetached"
>;

export type AgentListRow =
  | { kind: "workingHeader"; count: number }
  | { kind: "agent"; itemIndex: number; part: (typeof agentParts)[number] }
  | { kind: "closingWorkspace"; itemId: string; workspace: AgentWorkspace }
  | { kind: "closeProgress"; phase: LifecyclePhase }
  | { kind: "confirmation"; partIndex: number };

/** Keep the checkout in the visual list without retaining an actionable pane. */
export function insertClosingWorkspace(
  rows: AgentListRow[],
  anchor: AgentCloseAnchor,
  workspace: AgentWorkspace,
  phase?: LifecyclePhase,
): AgentListRow[] {
  const next = rows.findIndex(
    (row) => row.kind === "agent" && row.itemIndex === anchor.index,
  );
  const index = next < 0 ? rows.length : next;
  const retained: AgentListRow[] = [
    { kind: "closingWorkspace", itemId: anchor.id, workspace },
  ];
  if (phase) retained.push({ kind: "closeProgress", phase });
  return [...rows.slice(0, index), ...retained, ...rows.slice(index)];
}

export function insertAgentConfirmationRows(
  rows: AgentListRow[],
  itemIndex: number,
  itemId: string,
  rowCount: number,
): AgentListRow[] {
  const anchor = rows.findIndex(
    (row) =>
      (row.kind === "agent" &&
        row.itemIndex === itemIndex &&
        row.part === "status") ||
      (row.kind === "closingWorkspace" && row.itemId === itemId),
  );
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
  const items: AgentListItem[] = [];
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
        items.push({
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
  items.sort((a, b) => priority[a.state] - priority[b.state]);
  const workingStart = items.findIndex((item) => item.state === "working");
  for (const itemIndex of items.keys()) {
    if (itemIndex > 0 && itemIndex === workingStart)
      rows.push({ kind: "workingHeader", count: items.length - itemIndex });
    for (const part of agentParts)
      rows.push({ kind: "agent", itemIndex, part });
  }
  return { items, rows };
}
