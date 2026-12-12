import {
  AGENT_FRESHNESS_MS,
  type AgentObservation,
  agentSummary,
  expireAgentObservation,
  sameAgentPresentation,
} from "../services/agent-model";
import type { AgentSnapshot } from "../services/agent-service";
import {
  type WorkspaceIdentityKey,
  worktreeIdentityKey,
} from "../services/identities";
import {
  findWorkspaceSession,
  workspaceSessionName,
  workspaceSessionTarget,
  worktreeSessionName,
} from "../services/session-identity";
import type { RepoInfo, TmuxSessionInfo } from "./types";

export interface WorkspaceAgentSnapshot extends AgentSnapshot {
  summaries: Map<WorkspaceIdentityKey, string>;
}

export function sameSnapshotPresentation(
  a: AgentSnapshot,
  b: AgentSnapshot,
): boolean {
  if (
    a.observations.size !== b.observations.size ||
    a.memberships.size !== b.memberships.size
  )
    return false;
  for (const [id, observation] of a.observations)
    if (!sameAgentPresentation(observation, b.observations.get(id)))
      return false;
  // The Agents view lists panes in membership order within each Workspace.
  for (const [session, ids] of a.memberships) {
    const other = b.memberships.get(session);
    if (!other || other.size !== ids.size) return false;
    const ordered = other.values();
    for (const id of ids) if (ordered.next().value !== id) return false;
  }
  return true;
}

/** Observations age out between observation cycles. */
export function presentAgentSnapshot(
  raw: AgentSnapshot,
  now: number,
): AgentSnapshot {
  return {
    ...raw,
    observations: new Map<string, AgentObservation>(
      [...raw.observations].map(([id, observation]) => [
        id,
        expireAgentObservation(observation, now),
      ]),
    ),
  };
}

/**
 * When the next presented observation ages out after `now`, so presentation
 * expires even while an observation cycle is still in flight.
 */
export function nextAgentExpiry(
  raw: AgentSnapshot,
  now: number,
): number | undefined {
  let deadline: number | undefined;
  for (const observation of raw.observations.values()) {
    if (observation.freshness === "unavailable") continue;
    const at =
      observation.freshness === "stale"
        ? (observation.lastValid?.at ?? observation.observedAt)
        : observation.observedAt;
    const expires = at + AGENT_FRESHNESS_MS;
    if (expires > now && (deadline === undefined || expires < deadline))
      deadline = expires;
  }
  return deadline;
}

export function workspaceAgentSummaries(
  repos: readonly RepoInfo[],
  snapshot: AgentSnapshot,
): Map<WorkspaceIdentityKey, string> {
  const summaries = new Map<WorkspaceIdentityKey, string>();
  for (const repo of repos)
    for (const worktree of repo.worktrees) {
      const ids = snapshot.memberships.get(
        worktreeSessionName(repo.repoPath, worktree),
      );
      const observations = [...(ids ?? [])].flatMap((id) => {
        const observation = snapshot.observations.get(id);
        return observation ? [observation] : [];
      });
      summaries.set(
        worktreeIdentityKey(repo.repoPath, worktree.path),
        agentSummary(observations),
      );
    }
  return summaries;
}

/** Re-key memberships from live session names to Workspace session names. */
export function projectWorkspaceAgents(
  repos: readonly RepoInfo[],
  sessions: readonly TmuxSessionInfo[],
  snapshot: AgentSnapshot,
): AgentSnapshot {
  const memberships = new Map<string, ReadonlySet<string>>();
  for (const repo of repos)
    for (const worktree of repo.worktrees) {
      const target = workspaceSessionTarget(repo.repoPath, worktree);
      const session = findWorkspaceSession(sessions, target);
      const members = session
        ? snapshot.memberships.get(session.name)
        : undefined;
      if (members) memberships.set(workspaceSessionName(target), members);
    }
  return { ...snapshot, memberships };
}

export function workspaceAgents(
  repos: readonly RepoInfo[],
  sessions: readonly TmuxSessionInfo[],
  snapshot: AgentSnapshot,
): WorkspaceAgentSnapshot {
  const projected = projectWorkspaceAgents(repos, sessions, snapshot);
  return { ...projected, summaries: workspaceAgentSummaries(repos, projected) };
}
