import {
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
  worktreeIdentityKey,
} from "../services/identities";
import type { WorkspaceSession } from "../services/session-identity";
import type {
  WorkspaceOperation,
  WorkspacePhase,
} from "../services/workspace-service";
import type { WorktreeInfo } from "./types";
import { toSingleLine, truncateBranch } from "./utils/truncate";

export { workspaceIdentityKey } from "../services/identities";

export type LifecyclePhase = WorkspacePhase | { _tag: "Validating" };

export interface LifecycleTarget {
  repoPath: string;
  branch: string;
  /** An open can start before the checkout path is known. */
  worktreePath?: string;
}

export interface LifecycleEntry extends LifecycleTarget {
  operation: WorkspaceOperation;
  shutdownSession?: Pick<WorkspaceSession, "name" | "id" | "server"> | null;
  /** Display name only — not part of the Workspace Identity. */
  project: string;
  phase: LifecyclePhase;
}

export type LifecycleState = ReadonlyMap<WorkspaceIdentityKey, LifecycleEntry>;

export function worktreeLifecycleTarget(
  repoPath: string,
  worktree: Pick<WorktreeInfo, "branch" | "path">,
): LifecycleTarget {
  return { repoPath, branch: worktree.branch, worktreePath: worktree.path };
}

export function lifecycleIdentityKey({
  repoPath,
  branch,
  worktreePath,
}: LifecycleTarget): WorkspaceIdentityKey {
  return worktreePath === undefined
    ? workspaceIdentityKey(repoPath, branch)
    : worktreeIdentityKey(repoPath, worktreePath);
}

export function lifecycleEntryFor(
  lifecycle: LifecycleState,
  target: LifecycleTarget,
): LifecycleEntry | undefined {
  return (
    lifecycle.get(lifecycleIdentityKey(target)) ??
    lifecycle.get(workspaceIdentityKey(target.repoPath, target.branch))
  );
}

export function isLifecycleActive(
  lifecycle: LifecycleState,
  target: LifecycleTarget,
): boolean {
  return lifecycleEntryFor(lifecycle, target) !== undefined;
}

export function lifecycleBusyMessage(
  branch: string,
  phase?: LifecyclePhase,
): string {
  const suffix = phase ? ` (${lifecyclePhaseLabel(phase)})` : "";
  return `'${branch}' is busy${suffix}`;
}

export function worktreeWaitCancellationTarget(
  lifecycle: LifecycleState,
  repo: { repoPath: string; worktrees: readonly { branch: string }[] },
  worktree?: Pick<WorktreeInfo, "branch" | "path">,
): LifecycleEntry | undefined {
  const selected =
    worktree &&
    lifecycleEntryFor(
      lifecycle,
      worktreeLifecycleTarget(repo.repoPath, worktree),
    );
  if (selected?.phase._tag === "Waiting") return selected;
  return [...lifecycle.values()].find(
    (entry) =>
      entry.repoPath === repo.repoPath &&
      entry.operation === "open" &&
      entry.phase._tag === "Waiting" &&
      !repo.worktrees.some((worktree) => worktree.branch === entry.branch),
  );
}

export function lifecyclePhaseLabel(phase: LifecyclePhase): string {
  switch (phase._tag) {
    case "Waiting":
      return "Waiting for Workspace ownership…";
    case "Preparing":
      return "Preparing Workspace…";
    case "CreatingWorktree":
      return "Creating worktree…";
    case "CopyingFiles":
      return "Copying files…";
    case "RunningDown":
      return `Down: ${toSingleLine(phase.name)}…`;
    case "RunningSetup":
      return `Setup: ${toSingleLine(phase.name)}…`;
    case "StartingTmuxSession":
      return "Starting tmux session…";
    case "StoppingTmuxSession":
      return "Stopping tmux session…";
    case "RemovingWorktree":
      return "Removing worktree…";
    case "Validating":
      return "Validating Workspace…";
  }
}

export function closeRetentionMessage(branch: string): string {
  return `Worktree '${branch}' was retained because it has uncommitted changes — retry Close explicitly to confirm force removal`;
}

export function lifecycleValidationWarning(
  operation: WorkspaceOperation,
): string {
  return `Validation after ${operation} failed — showing the last known Workspace state`;
}

export const LIFECYCLE_ROW_PREFIX = "     └ ";

export function lifecycleProgressContent(
  phase: LifecyclePhase,
  maxWidth: number,
  canCancel = false,
): string {
  const label =
    lifecyclePhaseLabel(phase) +
    (canCancel && phase._tag === "Waiting" ? " (Esc cancels)" : "");
  const available = maxWidth - LIFECYCLE_ROW_PREFIX.length;
  if (available <= 0) return "";
  return `${LIFECYCLE_ROW_PREFIX}${truncateBranch(label, available)}`;
}
