import { basename, dirname, join, resolve } from "node:path";
import {
  Effect,
  Equivalence,
  FileSystem,
  type PlatformError,
  Schema,
} from "effect";
import { commandError } from "../errors";
import { worktreeIdentityKey } from "./identities";

export const WorkspaceSessionTarget = Schema.Struct({
  mainRepoPath: Schema.String,
  branch: Schema.String,
  worktreePath: Schema.String,
});
export type WorkspaceSessionTarget = typeof WorkspaceSessionTarget.Type;
export const sameSessionTarget = Equivalence.Struct({
  mainRepoPath: Equivalence.String,
  branch: Equivalence.String,
  worktreePath: Equivalence.String,
});

export const SessionOwnership = Schema.Struct({
  identity: Schema.optional(Schema.String),
  mainRepoPath: Schema.optional(Schema.String),
  branch: Schema.optional(Schema.String),
  worktreePath: Schema.optional(Schema.String),
});
export type SessionOwnership = typeof SessionOwnership.Type;

export const WorkspaceSession = Schema.Struct({
  name: Schema.String,
  id: Schema.optional(Schema.String),
  server: Schema.optional(Schema.String),
  ownership: Schema.optional(SessionOwnership),
});
export type WorkspaceSession = typeof WorkspaceSession.Type;

export function formatSessionName(dirName: string): string {
  return dirName.replace(/[^a-zA-Z0-9_-]/g, "-");
}

function sessionIdentityKey(target: WorkspaceSessionTarget) {
  return worktreeIdentityKey(target.mainRepoPath, target.worktreePath);
}

export function sessionIdentity(target: WorkspaceSessionTarget): string {
  return Buffer.from(sessionIdentityKey(target)).toString("base64");
}

export function workspaceSessionName(target: WorkspaceSessionTarget): string {
  const hash = new Bun.CryptoHasher("sha256")
    .update(sessionIdentityKey(target))
    .digest("hex")
    .slice(0, 10);
  return `${formatSessionName(basename(target.worktreePath))}-${hash}`;
}

// Deleted checkouts still have a Git registration. Resolve existing ancestors
// so their identity agrees with an earlier scan through a symlink alias.
export function canonicalSessionPath(
  path: string,
): Effect.Effect<string, PlatformError.PlatformError, FileSystem.FileSystem> {
  const absolute = resolve(path);
  return FileSystem.FileSystem.use((fs) => fs.realPath(absolute)).pipe(
    Effect.catchIf(
      (error) =>
        error.reason._tag === "NotFound" && dirname(absolute) !== absolute,
      () =>
        canonicalSessionPath(dirname(absolute)).pipe(
          Effect.map((parent) => join(parent, basename(absolute))),
        ),
    ),
  );
}

export function canonicalSessionTarget(target: WorkspaceSessionTarget) {
  return Effect.all(
    {
      mainRepoPath: canonicalSessionPath(target.mainRepoPath),
      worktreePath: canonicalSessionPath(target.worktreePath),
      branch: Effect.succeed(target.branch),
    },
    { concurrency: 1 },
  ).pipe(
    Effect.mapError((error) =>
      commandError(
        "tmux_error",
        "Cannot resolve Workspace session paths",
        error,
      ),
    ),
  );
}

type WorktreeSessionRef = {
  path: string;
  branch: string;
  isDetached?: boolean;
};

export function workspaceSessionTarget(
  mainRepoPath: string,
  worktree: WorktreeSessionRef,
): WorkspaceSessionTarget {
  return {
    mainRepoPath,
    worktreePath: worktree.path,
    branch: worktree.isDetached ? "" : worktree.branch,
  };
}

export function worktreeSessionName(
  mainRepoPath: string,
  worktree: WorktreeSessionRef,
): string {
  return workspaceSessionName(workspaceSessionTarget(mainRepoPath, worktree));
}

export function ownsWorkspaceSession(
  session: WorkspaceSession,
  target: WorkspaceSessionTarget,
): boolean {
  const owner = session.ownership;
  if (!owner?.identity || !session.id || !session.server) return false;
  return (
    owner.identity === sessionIdentity(target) &&
    (owner.mainRepoPath === undefined ||
      owner.mainRepoPath === target.mainRepoPath) &&
    (owner.worktreePath === undefined ||
      owner.worktreePath === target.worktreePath)
  );
}

export function selectWorkspaceSession<S extends WorkspaceSession>(
  sessions: readonly S[],
  target: WorkspaceSessionTarget,
):
  | { type: "owned"; session: S }
  | { type: "absent" }
  | { type: "conflict"; message: string } {
  const name = workspaceSessionName(target);
  const identity = sessionIdentity(target);
  const candidates = sessions.filter(
    (session) =>
      session.name === name || session.ownership?.identity === identity,
  );
  const [session] = candidates;
  if (
    candidates.length === 1 &&
    session &&
    ownsWorkspaceSession(session, target)
  )
    return { type: "owned", session };
  if (candidates.length)
    return {
      type: "conflict",
      message: `Cannot establish unique Workspace ownership for tmux session '${name}'. Inspect the conflicting sessions and stop or rename them manually before retrying.`,
    };
  return { type: "absent" };
}

export function findWorkspaceSession<S extends WorkspaceSession>(
  sessions: readonly S[],
  target: WorkspaceSessionTarget,
): S | undefined {
  const result = selectWorkspaceSession(sessions, target);
  return result.type === "owned" ? result.session : undefined;
}
