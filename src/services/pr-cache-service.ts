import type { Database } from "bun:sqlite";
import { Context, Effect, Schema } from "effect";
import { commandError, type WctError } from "../errors";
import { withDb, withDbEffect } from "./db";
import {
  type PrIdentity,
  type RegistrationId,
  RegistrationIdSchema,
} from "./identities";
import {
  hydratePrFacts,
  isOpenPrChoice,
  type OpenPrChoice,
  PrFacts,
  prIdentity,
} from "./pr-model";

export interface CachedPrEntry {
  baseRepository: string;
  payload: OpenPrChoice[];
  fetchedAt: number;
  lastError: string | null;
}

export interface PrDiscoverySnapshot {
  baseRepository: string;
  prs: PrFacts[];
  explicitPrs: PrFacts[];
  queriedBranches: string[];
  openOnlyBranches: string[];
  fetchedAt: number;
}

const ExplicitPrAssociation = Schema.Struct({
  baseRepository: Schema.String,
  number: Schema.Finite,
});
export type ExplicitPrAssociation = typeof ExplicitPrAssociation.Type;

export const ClearPrTarget = Schema.Struct({
  registrationId: RegistrationIdSchema,
  link: ExplicitPrAssociation,
});
export type ClearPrTarget = typeof ClearPrTarget.Type;

export const WorkspacePrEntry = Schema.Struct({
  pr: Schema.NullOr(PrFacts),
  candidates: Schema.mutable(Schema.Array(PrFacts)),
  newerOpenPr: Schema.NullOr(Schema.Finite),
  explicit: Schema.optional(Schema.Boolean),
  link: Schema.optional(ExplicitPrAssociation),
  fetchedAt: Schema.Finite,
  lastError: Schema.NullOr(Schema.String),
});
export type WorkspacePrEntry = typeof WorkspacePrEntry.Type;

/** The entry's PR with the latest refresh error for either of them. */
export const associatedPr = ({
  pr,
  lastError,
}: WorkspacePrEntry): PrFacts | null =>
  pr && { ...pr, lastError: lastError ?? pr.lastError };

export interface WorkspacePrInput {
  branch: string;
  explicit: ExplicitPrAssociation | null;
  cached: WorkspacePrEntry | null;
}

export interface PrCacheHydration {
  workspaces: Pick<WorkspacePrInput, "branch" | "cached">[];
  openPrs: CachedPrEntry | null;
}

export interface PrCacheServiceApi {
  /** Each write keeps an independent registration-fenced transaction. */
  withWriteBatch: <A, E, R>(
    writes: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E | WctError, R>;
  getHydration: (
    repoPath: string,
    branches: readonly string[],
    includeOpenPrs: boolean,
  ) => Effect.Effect<PrCacheHydration, WctError>;
  getWorkspaceInputs: (
    repoPath: string,
    branches: readonly string[],
  ) => Effect.Effect<WorkspacePrInput[], WctError>;
  getDiscovery: (
    repoPath: string,
  ) => Effect.Effect<PrDiscoverySnapshot | null, WctError>;
  setDiscovery: (
    repoPath: string,
    snapshot: PrDiscoverySnapshot,
    previous?: PrDiscoverySnapshot | null,
    registrationId?: RegistrationId,
  ) => Effect.Effect<boolean, WctError>;
  setWorkspace: (
    repoPath: string,
    branch: string,
    entry: WorkspacePrEntry,
    registrationId?: RegistrationId,
  ) => Effect.Effect<void, WctError>;
  setWorkspaceError: (
    repoPath: string,
    branch: string,
    error: string,
    registrationId?: RegistrationId,
  ) => Effect.Effect<void, WctError>;
  pruneWorkspaces: (
    repoPath: string,
    presentBranches: string[],
    registrationId?: RegistrationId,
  ) => Effect.Effect<void, WctError>;
  setExplicit: (
    repoPath: string,
    branch: string,
    association: ExplicitPrAssociation,
    registrationId?: RegistrationId,
  ) => Effect.Effect<void, WctError>;
  clearExplicit: (
    repoPath: string,
    branch: string,
    target: ClearPrTarget,
  ) => Effect.Effect<void, WctError>;
  setOpenPrs: (
    repoPath: string,
    prs: OpenPrChoice[],
    baseRepository: string,
    registrationId?: RegistrationId,
  ) => Effect.Effect<void, WctError>;
}

export const PrCacheService =
  Context.Service<PrCacheServiceApi>("wct/PrCacheService");

const WriteConnection = Context.Reference<Database | undefined>(
  "wct/PrCacheWriteConnection",
  {
    defaultValue: () => undefined,
  },
);

const discoveryVersions = new WeakMap<PrDiscoverySnapshot, string>();

export function sqlInvalidate(db: Database, repoPath: string): void {
  db.transaction(() => {
    db.run("DELETE FROM workspace_pr_cache WHERE repo_path = ?", [repoPath]);
    db.run("DELETE FROM open_pr_cache WHERE repo_path = ?", [repoPath]);
    db.run("DELETE FROM pr_discovery_cache WHERE repo_path = ?", [repoPath]);
    db.run("DELETE FROM pr_discovery_facts WHERE repo_path = ?", [repoPath]);
  }).immediate();
}

/** Fence writes against removal/re-registration in the same database transaction. */
export function sqlOwnedWrite(
  db: Database,
  repoPath: string,
  registrationId: RegistrationId | undefined,
  write: () => void,
): boolean {
  return db
    .transaction(() => {
      if (
        registrationId !== undefined &&
        !db
          .query("SELECT 1 FROM registry WHERE repo_path = ? AND id = ?")
          .get(repoPath, registrationId)
      )
        return false;
      write();
      return true;
    })
    .immediate();
}

export function sqlGetDiscovery(
  db: Database,
  repoPath: string,
): PrDiscoverySnapshot | null {
  return db
    .transaction(() => {
      const reader = readDiscovery(db, repoPath);
      let next = reader.next();
      while (!next.done) next = reader.next();
      return next.value;
    })
    .deferred();
}

function* readDiscovery(
  db: Database,
  repoPath: string,
): Generator<void, PrDiscoverySnapshot | null> {
  const row = db
    .query("SELECT payload FROM pr_discovery_cache WHERE repo_path = ?")
    .get(repoPath) as { payload: string } | null;
  if (!row) return null;
  try {
    const metadata = JSON.parse(row.payload) as {
      format?: number;
      queriedBranches?: string[];
      openOnlyBranches?: string[];
      baseRepository?: string;
      fetchedAt?: number;
    } | null;
    if (
      metadata?.format !== 5 ||
      !Array.isArray(metadata.openOnlyBranches) ||
      !metadata.openOnlyBranches.every(
        (branch) => typeof branch === "string",
      ) ||
      !Array.isArray(metadata.queriedBranches) ||
      !metadata.queriedBranches.every((branch) => typeof branch === "string") ||
      typeof metadata.baseRepository !== "string" ||
      typeof metadata.fetchedAt !== "number"
    )
      return null;
    const rows = db
      .query(
        "SELECT payload FROM pr_discovery_facts WHERE repo_path = ? ORDER BY pr_identity",
      )
      .iterate(repoPath) as IterableIterator<{ payload: string }>;
    const baseRepository = metadata.baseRepository.toLowerCase();
    const prs: PrFacts[] = [];
    const explicitPrs: PrFacts[] = [];
    let count = 0;
    for (const row of rows) {
      const hydrated = hydratePrFacts(JSON.parse(row.payload));
      if (!hydrated) return null;
      const pr = {
        ...hydrated,
        baseRepository: hydrated.baseRepository.toLowerCase(),
      };
      if (pr.baseRepository === baseRepository) prs.push(pr);
      else explicitPrs.push(pr);
      if (++count % 128 === 0) yield;
    }
    const snapshot: PrDiscoverySnapshot = {
      baseRepository,
      prs,
      explicitPrs,
      fetchedAt: metadata.fetchedAt,
      queriedBranches: metadata.queriedBranches,
      openOnlyBranches: metadata.openOnlyBranches,
    };
    discoveryVersions.set(snapshot, row.payload);
    return snapshot;
  } catch {
    return null;
  }
}

/** A single read transaction keeps metadata and streamed facts at one revision. */
export function sqlGetDiscoveryEffect(db: Database, repoPath: string) {
  return Effect.acquireUseRelease(
    Effect.sync(() => {
      db.run("BEGIN DEFERRED");
      return readDiscovery(db, repoPath);
    }),
    (reader) =>
      Effect.gen(function* () {
        let next = reader.next();
        while (!next.done) {
          yield* Effect.sleep("1 millis");
          next = reader.next();
        }
        return next.value;
      }),
    (reader) =>
      Effect.sync(() => {
        reader.return(null);
        db.run("ROLLBACK");
      }),
  );
}

export function sqlSetDiscovery(
  db: Database,
  repoPath: string,
  snapshot: PrDiscoverySnapshot,
  previous: PrDiscoverySnapshot | null = null,
  registrationId?: RegistrationId,
): boolean {
  return sqlOwnedWrite(db, repoPath, registrationId, () => {
    const stored = db
      .query("SELECT payload FROM pr_discovery_cache WHERE repo_path = ?")
      .get(repoPath) as { payload: string } | null;
    const old =
      previous &&
      stored &&
      discoveryVersions.get(previous) === stored.payload &&
      previous.baseRepository.toLowerCase() ===
        snapshot.baseRepository.toLowerCase()
        ? new Map(
            [...previous.prs, ...previous.explicitPrs].map((pr) => [
              prIdentity(pr),
              pr,
            ]),
          )
        : new Map<PrIdentity, PrFacts>();
    let factsChanged = false;
    if (!old.size)
      factsChanged =
        db.run("DELETE FROM pr_discovery_facts WHERE repo_path = ?", [repoPath])
          .changes > 0;
    const present = new Set<PrIdentity>();
    for (const pr of [...snapshot.prs, ...snapshot.explicitPrs]) {
      const identity = prIdentity(pr);
      present.add(identity);
      if (old.get(identity) === pr) continue;
      const payload = JSON.stringify(pr);
      const written = db.run(
        `INSERT INTO pr_discovery_facts (repo_path, pr_identity, payload) VALUES (?, ?, ?)
        ON CONFLICT(repo_path, pr_identity) DO UPDATE SET payload = excluded.payload WHERE payload <> excluded.payload`,
        [repoPath, identity, payload],
      );
      factsChanged ||= written.changes > 0;
    }
    for (const identity of old.keys())
      if (!present.has(identity))
        factsChanged =
          db.run(
            "DELETE FROM pr_discovery_facts WHERE repo_path = ? AND pr_identity = ?",
            [repoPath, identity],
          ).changes > 0 || factsChanged;
    const metadata = {
      format: 5,
      queriedBranches: snapshot.queriedBranches.toSorted(),
      openOnlyBranches: snapshot.openOnlyBranches.toSorted(),
      baseRepository: snapshot.baseRepository.toLowerCase(),
      fetchedAt: snapshot.fetchedAt,
    };
    let revision: string | undefined;
    try {
      const current = JSON.parse(stored?.payload ?? "null");
      if (
        !factsChanged &&
        current &&
        JSON.stringify({ ...metadata, revision: current.revision }) ===
          stored?.payload
      )
        revision = current.revision;
    } catch {
      /* Invalid metadata is replaced with a complete snapshot. */
    }
    const payload = JSON.stringify({
      ...metadata,
      revision: revision ?? crypto.randomUUID(),
    });
    if (stored?.payload !== payload)
      db.run(
        `INSERT INTO pr_discovery_cache (repo_path, payload) VALUES (?, ?)
      ON CONFLICT(repo_path) DO UPDATE SET payload = excluded.payload`,
        [repoPath, payload],
      );
    discoveryVersions.set(snapshot, payload);
  });
}

export function sqlGetWorkspace(
  db: Database,
  repoPath: string,
  branch: string,
): WorkspacePrEntry | null {
  const row = db
    .query(
      "SELECT payload, fetched_at, last_error FROM workspace_pr_cache WHERE repo_path = ? AND branch = ?",
    )
    .get(repoPath, branch) as {
    payload: string;
    fetched_at: number;
    last_error: string | null;
  } | null;
  if (!row) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return null;
  const entry = payload as Record<string, unknown>;
  return {
    pr: hydratePrFacts(entry.pr),
    candidates: Array.isArray(entry.candidates)
      ? entry.candidates
          .map((candidate) => hydratePrFacts(candidate))
          .filter((p): p is PrFacts => p !== null)
      : [],
    newerOpenPr:
      typeof entry.newerOpenPr === "number" ? entry.newerOpenPr : null,
    explicit: entry.explicit === true,
    fetchedAt: row.fetched_at,
    lastError: row.last_error,
  };
}

export function sqlSetWorkspace(
  db: Database,
  repoPath: string,
  branch: string,
  entry: WorkspacePrEntry,
): void {
  db.run(
    `INSERT INTO workspace_pr_cache (repo_path, branch, payload, fetched_at, last_error)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(repo_path, branch) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at, last_error = excluded.last_error`,
    [
      repoPath,
      branch,
      JSON.stringify({
        pr: entry.pr,
        candidates: entry.candidates,
        newerOpenPr: entry.newerOpenPr,
        explicit: entry.explicit,
      }),
      entry.fetchedAt,
      entry.lastError,
    ],
  );
}

export function sqlSetWorkspaceError(
  db: Database,
  repoPath: string,
  branch: string,
  error: string,
): void {
  db.run(
    `INSERT INTO workspace_pr_cache (repo_path, branch, payload, fetched_at, last_error)
    VALUES (?, ?, '{}', 0, ?)
    ON CONFLICT(repo_path, branch) DO UPDATE SET last_error = excluded.last_error`,
    [repoPath, branch, error],
  );
}

/** A failed local inspection can omit live branches and their explicit links. */
export function sqlPruneWorkspaces(
  db: Database,
  repoPath: string,
  presentBranches: readonly string[],
): void {
  db.transaction(() => {
    const present = new Set(presentBranches);
    const rows = db
      .query("SELECT branch FROM workspace_pr_cache WHERE repo_path = ?")
      .all(repoPath) as { branch: string }[];
    for (const row of rows) {
      if (!present.has(row.branch))
        db.run(
          "DELETE FROM workspace_pr_cache WHERE repo_path = ? AND branch = ?",
          [repoPath, row.branch],
        );
    }
    const associations = db
      .query("SELECT branch FROM workspace_pr_association WHERE repo_path = ?")
      .all(repoPath) as { branch: string }[];
    for (const row of associations) {
      if (!present.has(row.branch))
        db.run(
          "DELETE FROM workspace_pr_association WHERE repo_path = ? AND branch = ?",
          [repoPath, row.branch],
        );
    }
  }).immediate();
}

export function sqlGetExplicit(
  db: Database,
  repoPath: string,
  branch: string,
): ExplicitPrAssociation | null {
  const row = db
    .query(
      "SELECT base_repository, pr_number FROM workspace_pr_association WHERE repo_path = ? AND branch = ?",
    )
    .get(repoPath, branch) as {
    base_repository: string;
    pr_number: number;
  } | null;
  return row
    ? { baseRepository: row.base_repository, number: row.pr_number }
    : null;
}

export function sqlSetExplicit(
  db: Database,
  repoPath: string,
  branch: string,
  association: ExplicitPrAssociation,
): void {
  db.run(
    `INSERT INTO workspace_pr_association (repo_path, branch, base_repository, pr_number) VALUES (?, ?, ?, ?)
    ON CONFLICT(repo_path, branch) DO UPDATE SET base_repository = excluded.base_repository, pr_number = excluded.pr_number`,
    [repoPath, branch, association.baseRepository, association.number],
  );
}

export function sqlClearExplicit(
  db: Database,
  repoPath: string,
  branch: string,
  target: ClearPrTarget,
): boolean {
  let cleared = false;
  sqlOwnedWrite(db, repoPath, target.registrationId, () => {
    const current = sqlGetExplicit(db, repoPath, branch);
    if (!current || prIdentity(current) !== prIdentity(target.link)) return;
    db.run(
      "DELETE FROM workspace_pr_association WHERE repo_path = ? AND branch = ?",
      [repoPath, branch],
    );
    cleared = true;
  });
  return cleared;
}

export function workspaceWithLink(
  cached: WorkspacePrEntry | null,
  link: ExplicitPrAssociation | null,
): WorkspacePrEntry | null {
  if (!link && !cached?.explicit) return cached;
  if (link && cached?.pr && prIdentity(cached.pr) === prIdentity(link))
    return { ...cached, explicit: true, link };
  // The saved link can change while GitHub is offline. Only the branch
  // candidates survive a mismatch with the cached selection.
  if (!link && !cached?.candidates.length) return null;
  return {
    pr: null,
    candidates: cached?.candidates ?? [],
    newerOpenPr: null,
    explicit: !!link,
    ...(link ? { link } : {}),
    fetchedAt: cached?.fetchedAt ?? 0,
    lastError: cached?.lastError ?? null,
  };
}

export function sqlGetOpenPrs(
  db: Database,
  repoPath: string,
): CachedPrEntry | null {
  const row = db
    .query(
      "SELECT payload, fetched_at, last_error FROM open_pr_cache WHERE repo_path = ?",
    )
    .get(repoPath) as {
    payload: string;
    fetched_at: number;
    last_error: string | null;
  } | null;
  if (!row) return null;
  try {
    const parsed = JSON.parse(row.payload) as {
      baseRepository?: unknown;
      choices?: unknown;
    } | null;
    if (
      typeof parsed?.baseRepository !== "string" ||
      !Array.isArray(parsed.choices)
    )
      return null;
    return {
      baseRepository: parsed.baseRepository.toLowerCase(),
      payload: parsed.choices.filter(isOpenPrChoice),
      fetchedAt: row.fetched_at,
      lastError: row.last_error,
    };
  } catch {
    return null;
  }
}

export function sqlSetOpenPrs(
  db: Database,
  repoPath: string,
  baseRepository: string,
  prs: OpenPrChoice[],
): void {
  db.run(
    `INSERT INTO open_pr_cache (repo_path, payload, fetched_at, last_error) VALUES (?, ?, ?, NULL)
    ON CONFLICT(repo_path) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at, last_error = NULL`,
    [
      repoPath,
      JSON.stringify({
        baseRepository: baseRepository.toLowerCase(),
        choices: prs.filter((pr) => pr.state === "OPEN"),
      }),
      Date.now(),
    ],
  );
}

function prCacheDb<A>(
  operation: string,
  f: (db: Database) => A,
): Effect.Effect<A, WctError> {
  return Effect.flatMap(WriteConnection, (db) =>
    db
      ? Effect.try({
          try: () => f(db),
          catch: (error) =>
            commandError(
              "pr_cache_error",
              "Database operation failed during " + operation,
              error,
            ),
        })
      : withDb("pr_cache_error", operation, f),
  );
}

export const livePrCacheService: PrCacheServiceApi = PrCacheService.of({
  withWriteBatch: (writes) =>
    withDbEffect("pr_cache_error", "write batch", (db) =>
      Effect.provideService(writes, WriteConnection, db),
    ),
  getHydration: (repoPath, branches, includeOpenPrs) =>
    prCacheDb("getHydration", (db) =>
      db
        .transaction(() => ({
          workspaces: branches.map((branch) => ({
            branch,
            cached: workspaceWithLink(
              sqlGetWorkspace(db, repoPath, branch),
              sqlGetExplicit(db, repoPath, branch),
            ),
          })),
          openPrs: includeOpenPrs ? sqlGetOpenPrs(db, repoPath) : null,
        }))
        .deferred(),
    ),
  getWorkspaceInputs: (repoPath, branches) =>
    prCacheDb("getWorkspaceInputs", (db) =>
      db
        .transaction(() =>
          branches.map((branch) => ({
            branch,
            explicit: sqlGetExplicit(db, repoPath, branch),
            cached: sqlGetWorkspace(db, repoPath, branch),
          })),
        )
        .deferred(),
    ),
  getDiscovery: (repoPath) =>
    withDbEffect("pr_cache_error", "getDiscovery", (db) =>
      sqlGetDiscoveryEffect(db, repoPath),
    ),
  setDiscovery: (repoPath, snapshot, previous, registrationId) =>
    prCacheDb("setDiscovery", (db) =>
      sqlSetDiscovery(db, repoPath, snapshot, previous, registrationId),
    ),
  setWorkspace: (repoPath, branch, entry, registrationId) =>
    prCacheDb("setWorkspace", (db) => {
      sqlOwnedWrite(db, repoPath, registrationId, () =>
        sqlSetWorkspace(db, repoPath, branch, entry),
      );
    }),
  setWorkspaceError: (repoPath, branch, error, registrationId) =>
    prCacheDb("setWorkspaceError", (db) => {
      sqlOwnedWrite(db, repoPath, registrationId, () =>
        sqlSetWorkspaceError(db, repoPath, branch, error),
      );
    }),
  pruneWorkspaces: (repoPath, branches, registrationId) =>
    prCacheDb("pruneWorkspaces", (db) => {
      sqlOwnedWrite(db, repoPath, registrationId, () =>
        sqlPruneWorkspaces(db, repoPath, branches),
      );
    }),
  setExplicit: (repoPath, branch, association, registrationId) =>
    prCacheDb("setExplicit", (db) =>
      sqlOwnedWrite(db, repoPath, registrationId, () =>
        sqlSetExplicit(db, repoPath, branch, association),
      ),
    ).pipe(
      Effect.flatMap((written) =>
        written
          ? Effect.void
          : Effect.fail(
              commandError(
                "pr_error",
                "The repository registration changed. Choose the PR again.",
              ),
            ),
      ),
    ),
  clearExplicit: (repoPath, branch, target) =>
    prCacheDb("clearExplicit", (db) =>
      sqlClearExplicit(db, repoPath, branch, target),
    ).pipe(
      Effect.flatMap((cleared) =>
        cleared
          ? Effect.void
          : Effect.fail(
              commandError(
                "pr_error",
                "The repository or PR link changed. Refresh before clearing the association.",
              ),
            ),
      ),
    ),
  setOpenPrs: (repoPath, prs, baseRepository, registrationId) =>
    prCacheDb("setOpenPrs", (db) => {
      sqlOwnedWrite(db, repoPath, registrationId, () =>
        sqlSetOpenPrs(db, repoPath, baseRepository, prs),
      );
    }),
});
