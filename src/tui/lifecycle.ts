import { Schema } from "effect";
import {
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
  worktreeIdentityKey,
} from "../services/identities";
import { WorkspaceSession } from "../services/session-identity";
import {
  WorkspaceOperation,
  WorkspacePhase,
} from "../services/workspace-service";
import type { WorktreeInfo } from "./types";
import { toSingleLine, truncateBranch } from "./utils/truncate";

export { workspaceIdentityKey } from "../services/identities";

export const LifecyclePhase = Schema.Union([
  WorkspacePhase,
  Schema.TaggedStruct("Validating", {}),
]);
export type LifecyclePhase = typeof LifecyclePhase.Type;

export const LifecycleTarget = Schema.Struct({
  repoPath: Schema.String,
  branch: Schema.String,
  isDetached: Schema.optional(Schema.Boolean),
  /** An open can start before the checkout path is known. */
  worktreePath: Schema.optional(Schema.String),
});
export type LifecycleTarget = typeof LifecycleTarget.Type;

export const LifecycleEntry = Schema.Struct({
  ...LifecycleTarget.fields,
  operation: WorkspaceOperation,
  shutdownSession: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        name: WorkspaceSession.fields.name,
        id: WorkspaceSession.fields.id,
        server: WorkspaceSession.fields.server,
      }),
    ),
  ),
  /** Display name only — not part of the Workspace Identity. */
  project: Schema.String,
  phase: LifecyclePhase,
});
export type LifecycleEntry = typeof LifecycleEntry.Type;

export type LifecycleState = ReadonlyMap<WorkspaceIdentityKey, LifecycleEntry>;

export function worktreeLifecycleTarget(
  repoPath: string,
  worktree: Pick<WorktreeInfo, "branch" | "path" | "isDetached">,
) {
  return {
    repoPath,
    branch: worktree.branch,
    worktreePath: worktree.path,
    ...(worktree.isDetached ? { isDetached: true } : {}),
  };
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
    (target.isDetached
      ? undefined
      : lifecycle.get(workspaceIdentityKey(target.repoPath, target.branch)))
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
  repo: {
    repoPath: string;
    worktrees: readonly Pick<WorktreeInfo, "branch" | "isDetached">[];
  },
  worktree?: Pick<WorktreeInfo, "branch" | "path" | "isDetached">,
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
      !repo.worktrees.some(
        (worktree) => !worktree.isDetached && worktree.branch === entry.branch,
      ),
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
export const WAIT_CANCEL_HINT = " (Esc cancels)";

export function lifecycleProgressContent(
  phase: LifecyclePhase,
  maxWidth: number,
  canCancel = false,
): string {
  const label = lifecyclePhaseLabel(phase);
  const hint = canCancel && phase._tag === "Waiting" ? WAIT_CANCEL_HINT : "";
  const prefix =
    hint && maxWidth <= LIFECYCLE_ROW_PREFIX.length + hint.length
      ? ""
      : LIFECYCLE_ROW_PREFIX;
  const available = maxWidth - prefix.length;
  if (available <= 0) return "";
  if (available <= hint.length) return truncateBranch(label, available);
  return `${prefix}${truncateBranch(label, available - hint.length)}${hint}`;
}
