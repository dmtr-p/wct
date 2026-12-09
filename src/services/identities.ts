import { Brand, Schema } from "effect";

export type WorkspaceIdentityKey = string & Brand.Brand<"WorkspaceIdentityKey">;
export type PrIdentity = string & Brand.Brand<"PrIdentity">;
export type RegistrationId = string & Brand.Brand<"RegistrationId">;

const WorkspaceIdentityKey = Brand.nominal<WorkspaceIdentityKey>();
const PrIdentity = Brand.nominal<PrIdentity>();

/** Brand an existing ID only at trusted registration creation/hydration boundaries. */
export const RegistrationId = Brand.nominal<RegistrationId>();

export const WorkspaceIdentityKeySchema = Schema.String.pipe(
  Schema.brand("WorkspaceIdentityKey"),
);
export const RegistrationIdSchema = Schema.String.pipe(
  Schema.brand("RegistrationId"),
);

// NUL cannot appear in a filesystem path or a git ref, unlike `#` or `/`, so
// the two halves of the identity can never be confused with each other.
export function workspaceIdentityKey(
  mainRepoPath: string,
  branch: string,
): WorkspaceIdentityKey {
  return WorkspaceIdentityKey(`${mainRepoPath}\0${branch}`);
}

export function worktreeIdentityKey(
  mainRepoPath: string,
  worktreePath: string,
): WorkspaceIdentityKey {
  // Absolute repository paths cannot start with this prefix.
  return workspaceIdentityKey(`worktree:${mainRepoPath}`, worktreePath);
}

export function prIdentity(pr: {
  baseRepository: string;
  number: number;
}): PrIdentity {
  return PrIdentity(`${pr.baseRepository.toLowerCase()}#${pr.number}`);
}
