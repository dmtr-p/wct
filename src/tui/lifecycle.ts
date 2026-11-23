import { Effect } from "effect";
import type { Dispatch, SetStateAction } from "react";
import { toWctError } from "../errors";
import {
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
  worktreeIdentityKey,
} from "../services/identities";
import type {
  WorkspaceOperation,
  WorkspacePhase,
  WorkspaceReporter,
} from "../services/workspace-service";
import type { RepoInfo } from "./hooks/useRegistry";
import type { TuiLifetime } from "./lifetime";
import { toSingleLine, truncateBranch } from "./utils/truncate";

export { workspaceIdentityKey } from "../services/identities";

export type LifecyclePhase = WorkspacePhase | { _tag: "Validating" };

export interface LifecycleEntry {
  operation: WorkspaceOperation;
  repoPath: string;
  /** Display name only — not part of the Workspace Identity. */
  project: string;
  branch: string;
  /** An open can start before the checkout path is known. */
  worktreePath?: string;
  phase: LifecyclePhase;
}

export type LifecycleState = ReadonlyMap<WorkspaceIdentityKey, LifecycleEntry>;

export function lifecycleIdentityKey(
  repoPath: string,
  branch: string,
  worktreePath?: string,
): WorkspaceIdentityKey {
  return worktreePath === undefined
    ? workspaceIdentityKey(repoPath, branch)
    : worktreeIdentityKey(repoPath, worktreePath);
}

export function lifecycleEntryFor(
  lifecycle: LifecycleState,
  mainRepoPath: string,
  branch: string,
  worktreePath?: string,
): LifecycleEntry | undefined {
  return (
    lifecycle.get(lifecycleIdentityKey(mainRepoPath, branch, worktreePath)) ??
    lifecycle.get(lifecycleIdentityKey(mainRepoPath, branch))
  );
}

/**
 * Claim synchronously: React state updates apply on a later render, allowing
 * two starts in the same tick to observe the same Workspace as available.
 */
export interface LifecycleClaims {
  lifetime?: TuiLifetime;
  setWaitCancellation?: (entry: LifecycleEntry, cancel: () => void) => void;
  cancelWait?: (
    mainRepoPath: string,
    branch: string,
    worktreePath?: string,
  ) => boolean;
  cancelAllWaits?: () => void;
  claim: (entry: LifecycleEntry) => boolean;
  record: (entry: LifecycleEntry) => void;
  /**
   * Require the original entry object so late teardown cannot unlock a successor.
   */
  release: (entry: LifecycleEntry) => void;
  active: (
    mainRepoPath: string,
    branch: string,
    worktreePath?: string,
  ) => LifecycleEntry | undefined;
}

export function createLifecycleClaims(lifetime?: TuiLifetime): LifecycleClaims {
  // `owner` is the object identity the claim was taken with, so `release` can
  // scope to the operation that actually claimed it; `current` tracks phase
  // updates independently.
  const held = new Map<
    WorkspaceIdentityKey,
    { owner: LifecycleEntry; current: LifecycleEntry }
  >();
  const cancellations = new Map<WorkspaceIdentityKey, () => void>();
  const cancelWait: NonNullable<LifecycleClaims["cancelWait"]> = (
    repo,
    branch,
    worktreePath,
  ) => {
    const key = lifecycleIdentityKey(repo, branch, worktreePath);
    if (held.get(key)?.current.phase._tag !== "Waiting") return false;
    cancellations.get(key)?.();
    return true;
  };
  lifetime?.waitSignal.addEventListener(
    "abort",
    () => {
      for (const cancel of cancellations.values()) cancel();
    },
    { once: true },
  );
  return {
    lifetime,
    setWaitCancellation: (entry, cancel) => {
      cancellations.set(
        lifecycleIdentityKey(entry.repoPath, entry.branch, entry.worktreePath),
        cancel,
      );
      if (lifetime?.closing) cancel();
    },
    cancelWait,
    cancelAllWaits: () => {
      // Signals only guard acquisition. Abort preflight actions too, so quit
      // cannot miss an action which reaches a conflicting owner afterward.
      for (const cancel of cancellations.values()) cancel();
    },
    claim: (entry) => {
      const key = lifecycleIdentityKey(
        entry.repoPath,
        entry.branch,
        entry.worktreePath,
      );
      if (
        held.has(key) ||
        held.has(lifecycleIdentityKey(entry.repoPath, entry.branch))
      )
        return false;
      if (
        entry.worktreePath === undefined &&
        [...held.values()].some(
          ({ current }) =>
            current.repoPath === entry.repoPath &&
            current.branch === entry.branch,
        )
      )
        return false;
      held.set(key, { owner: entry, current: entry });
      return true;
    },
    record: (entry) => {
      const key = lifecycleIdentityKey(
        entry.repoPath,
        entry.branch,
        entry.worktreePath,
      );
      const holder = held.get(key);
      if (!holder) return;
      held.set(key, { owner: holder.owner, current: entry });
    },
    release: (entry) => {
      const key = lifecycleIdentityKey(
        entry.repoPath,
        entry.branch,
        entry.worktreePath,
      );
      if (held.get(key)?.owner !== entry) return;
      held.delete(key);
      cancellations.delete(key);
    },
    active: (mainRepoPath, branch, worktreePath) =>
      held.get(lifecycleIdentityKey(mainRepoPath, branch, worktreePath))
        ?.current,
  };
}

export function isLifecycleActive(
  lifecycle: LifecycleState,
  mainRepoPath: string,
  branch: string,
  worktreePath?: string,
): boolean {
  return (
    lifecycleEntryFor(lifecycle, mainRepoPath, branch, worktreePath) !==
    undefined
  );
}

export function lifecycleBusyMessage(
  branch: string,
  phase?: LifecyclePhase,
): string {
  const suffix = phase ? ` (${lifecyclePhaseLabel(phase)})` : "";
  return `'${branch}' is busy${suffix}`;
}

export interface RejectIfLifecycleActiveOptions {
  lifecycle: LifecycleState;
  mainRepoPath: string;
  branch: string;
  worktreePath?: string;
  showActionError: (message: string) => void;
}

/**
 * Shared action guard: a Workspace under an active lifecycle stays selectable
 * and arrow-key reachable, but its actions are refused. Returns true when the
 * caller must stop.
 */
export function rejectIfLifecycleActive({
  lifecycle,
  mainRepoPath,
  branch,
  worktreePath,
  showActionError,
}: RejectIfLifecycleActiveOptions): boolean {
  const entry = lifecycleEntryFor(
    lifecycle,
    mainRepoPath,
    branch,
    worktreePath,
  );
  if (!entry) return false;
  showActionError(lifecycleBusyMessage(branch, entry.phase));
  return true;
}

export function worktreeWaitCancellationTarget(
  lifecycle: LifecycleState,
  repo: { repoPath: string; worktrees: readonly { branch: string }[] },
  selectedBranch?: string,
  selectedWorktreePath?: string,
): LifecycleEntry | undefined {
  const selected =
    selectedBranch === undefined
      ? undefined
      : lifecycleEntryFor(
          lifecycle,
          repo.repoPath,
          selectedBranch,
          selectedWorktreePath,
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

/**
 * Ignore updates after teardown so late events cannot resurrect progress or
 * modify a successor's entry for the same Workspace.
 */
export interface LifecycleController {
  setPhase: (phase: LifecyclePhase) => void;
  end: () => void;
  reporter: WorkspaceReporter;
}

export interface BeginLifecycleOptions {
  claims: LifecycleClaims;
  setLifecycle: Dispatch<SetStateAction<LifecycleState>>;
  entry: LifecycleEntry;
  showActionError: (message: string) => void;
}

/**
 * Return null on a refused claim; callers must stop before running the service
 * or tearing down the operation that already owns this Workspace.
 */
export function beginLifecycle(
  options: BeginLifecycleOptions,
): LifecycleController | null {
  const { claims, setLifecycle, entry } = options;
  const key = lifecycleIdentityKey(
    entry.repoPath,
    entry.branch,
    entry.worktreePath,
  );

  if (!claims.claim(entry)) {
    options.showActionError(
      lifecycleBusyMessage(
        entry.branch,
        claims.active(entry.repoPath, entry.branch, entry.worktreePath)?.phase,
      ),
    );
    return null;
  }

  setLifecycle((previous) => {
    // The ledger already refused a double claim, so an existing entry here
    // means the two have drifted — keep it rather than overwrite.
    if (previous.has(key)) return previous;
    return new Map(previous).set(key, entry);
  });

  const wait = new AbortController();
  claims.setWaitCancellation?.(entry, () => wait.abort());

  // Inline cleanup and finally can straddle a successor's claim. Latch teardown
  // so the second call cannot remove that successor's entry.
  let ended = false;

  const setPhase = (phase: LifecyclePhase) => {
    if (ended) return;
    // The ledger is the synchronous source of truth for ownership, so a late
    // reporter event after teardown is a no-op here.
    const current = claims.active(
      entry.repoPath,
      entry.branch,
      entry.worktreePath,
    );
    if (!current) return;
    claims.record({ ...current, phase });
    setLifecycle((previous) => {
      const held = previous.get(key);
      if (!held) return previous;
      const next = new Map(previous);
      next.set(key, { ...held, phase });
      return next;
    });
  };

  const end = () => {
    if (ended) return;
    ended = true;
    claims.release(entry);
    setLifecycle((previous) => {
      if (!previous.has(key)) return previous;
      const next = new Map(previous);
      next.delete(key);
      return next;
    });
  };

  return {
    setPhase,
    end,
    reporter: {
      waitSignal: wait.signal,
      event: (event) =>
        Effect.sync(() => {
          if (event._tag !== "PhaseStarted") return;
          setPhase(event.phase);
        }),
    },
  };
}

export interface LifecycleRunOptions<T> {
  claims: LifecycleClaims;
  setLifecycle: Dispatch<SetStateAction<LifecycleState>>;
  /**
   * Return the observed snapshot, or null to keep the previous tree and warn.
   */
  refreshAll: () => Promise<readonly RepoInfo[] | null>;
  showActionError: (message: string) => void;
  entry: LifecycleEntry;
  run: (reporter: WorkspaceReporter) => Promise<T>;
  resultWarnings?: (result: T) => readonly string[];
  /**
   * Reconcile the observed snapshot before teardown; skip failed validation.
   */
  onValidated?: (snapshot: readonly RepoInfo[]) => void;
  /**
   * Run follow-up actions after validation and teardown; report failures
   * without restoring progress.
   */
  afterCleanup?: (result: T) => Promise<string | undefined>;
}

/**
 * Validate both outcomes: failed operations may still change Git or tmux state.
 * Teardown precedes terminal handoffs and restores the user's expansion
 * preference by removing the temporary lifecycle entry.
 */
export async function runLifecycleOperation<T>(
  options: LifecycleRunOptions<T>,
): Promise<void> {
  if (options.claims.lifetime) {
    const { lifetime, ...claims } = options.claims;
    if (lifetime.closing) return;
    return lifetime.track(() => runLifecycleOperation({ ...options, claims }));
  }
  const { entry } = options;
  const operation = entry.operation;
  const lifecycle = beginLifecycle({
    claims: options.claims,
    setLifecycle: options.setLifecycle,
    entry,
    showActionError: options.showActionError,
  });
  if (!lifecycle) return;

  const messages: string[] = [];
  const append = (message: string) => {
    if (message) messages.push(message);
  };

  try {
    let result: T | undefined;
    try {
      result = await options.run(lifecycle.reporter);
    } catch (error) {
      append(toWctError(error).message);
    }

    if (result !== undefined && options.resultWarnings) {
      for (const warning of options.resultWarnings(result)) append(warning);
    }

    lifecycle.setPhase({ _tag: "Validating" });
    try {
      const snapshot = await options.refreshAll();
      if (snapshot === null) {
        append(lifecycleValidationWarning(operation));
      } else {
        // Use this operation's snapshot; a shared ref could be overwritten by
        // another operation while this one awaits validation.
        options.onValidated?.(snapshot);
      }
    } catch (error) {
      append(`Refresh failed after ${operation}: ${toWctError(error).message}`);
    }
    lifecycle.end();

    if (result !== undefined && options.afterCleanup) {
      // A handoff failure must not discard messages collected during the operation.
      try {
        append((await options.afterCleanup(result)) ?? "");
      } catch (error) {
        append(toWctError(error).message);
      }
    }

    if (messages.length > 0) {
      options.showActionError(messages.join("\n"));
    }
  } finally {
    lifecycle.end();
  }
}
