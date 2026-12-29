import { Effect } from "effect";
import {
  type RegistrationId,
  type WorkspaceIdentityKey,
  workspaceIdentityKey,
} from "../../services/identities";
import type {
  PrCacheServiceApi,
  WorkspacePrEntry,
} from "../../services/pr-cache-service";
import { defaultBranchEntry } from "../../services/pr-discovery";
import type { OpenPrChoice } from "../../services/pr-model";
import type { PrRefreshRepository } from "../../services/pr-refresh-service";
import type { PrState } from "./services";

interface HydratedRegistration {
  id: RegistrationId;
  supported?: boolean;
  /** Saved entries held until the first GitHub support check. */
  pending: Map<WorkspaceIdentityKey, WorkspacePrEntry>;
  /** Branches whose saved entries were read, including misses. */
  hydrated: Set<string>;
  openPrs: boolean;
  base?: string;
  cachedChoices?: { baseRepository: string; payload: OpenPrChoice[] };
}

// A PR update can already be queued when the tree adopts a new scan.
export function prStateForRepositories(
  state: PrState,
  repos: readonly PrRefreshRepository[],
): PrState {
  let associations: Map<WorkspaceIdentityKey, WorkspacePrEntry> | undefined;
  let openPrs: Map<string, readonly OpenPrChoice[]> | undefined;
  const ids = state.registrationIds;
  if (
    ids &&
    (ids.size !== repos.length ||
      repos.some((repo) => ids.get(repo.repoPath) !== repo.id))
  ) {
    const current = new Map(repos.map((repo) => [repo.repoPath, repo.id]));
    for (const [path, id] of ids) {
      if (current.get(path) === id) continue;
      associations ??= new Map(state.associations);
      const prefix = workspaceIdentityKey(path, "");
      for (const key of associations.keys())
        if (key.startsWith(prefix)) associations.delete(key);
      (openPrs ??= new Map(state.openPrs)).delete(path);
    }
  }
  for (const { repoPath, defaultBranch } of repos) {
    if (!defaultBranch) continue;
    const key = workspaceIdentityKey(repoPath, defaultBranch);
    const entry = (associations ?? state.associations).get(key);
    if (!entry) continue;
    const linked = defaultBranchEntry(entry);
    if (linked === entry) continue;
    associations ??= new Map(state.associations);
    if (linked) associations.set(key, linked);
    else associations.delete(key);
  }
  return associations || openPrs
    ? {
        ...state,
        associations: associations ?? state.associations,
        openPrs: openPrs ?? state.openPrs,
      }
    : state;
}

function associationForBase(entry: WorkspacePrEntry, base: string | undefined) {
  if (!base) return entry;
  if (
    !entry.explicit &&
    entry.pr &&
    entry.pr.baseRepository.toLowerCase() !== base
  )
    return null;
  const candidates = entry.candidates.filter(
    (pr) => pr.baseRepository.toLowerCase() === base,
  );
  if (candidates.length === entry.candidates.length) return entry;
  return {
    ...entry,
    candidates,
    newerOpenPr: candidates.some(
      (pr) => pr.number === entry.newerOpenPr && pr.state === "OPEN",
    )
      ? entry.newerOpenPr
      : null,
  };
}

function readRepository(
  repo: PrRefreshRepository,
  registration: HydratedRegistration,
  cache: PrCacheServiceApi,
) {
  return Effect.gen(function* () {
    const requested = repo.worktrees
      .map(({ branch }) => branch)
      .filter((branch) => !registration.hydrated.has(branch));
    const includeOpenPrs = !registration.openPrs;
    if (
      registration.supported === false ||
      (!includeOpenPrs && !requested.length)
    )
      return null;
    const cached = yield* cache
      .getHydration(repo.repoPath, requested, includeOpenPrs)
      .pipe(Effect.orElseSucceed(() => null));
    if (!cached) return null;
    const entries = new Map<string, WorkspacePrEntry>();
    for (const { branch, cached: saved } of cached.workspaces) {
      const entry =
        saved && branch === repo.defaultBranch
          ? defaultBranchEntry(saved)
          : saved;
      if (entry) entries.set(branch, entry);
    }
    return {
      repoPath: repo.repoPath,
      registration,
      requested,
      entries,
      choices: includeOpenPrs ? cached.openPrs : undefined,
    };
  });
}

export function makePrHydration(
  cache: PrCacheServiceApi,
  current: () => PrState,
  publish: (state: PrState) => void,
) {
  let registrations = new Map<string, HydratedRegistration>();

  function supportResolved(
    path: string,
    id: RegistrationId,
    supported: boolean,
  ) {
    const registration = registrations.get(path);
    if (
      !registration ||
      registration.id !== id ||
      registration.supported === supported
    )
      return;
    registration.supported = supported;
    if (!supported) {
      registration.pending.clear();
      registration.hydrated.clear();
      registration.openPrs = false;
      registration.cachedChoices = undefined;
      return;
    }
    if (!registration.pending.size) return;
    const state = current();
    const associations = new Map(state.associations);
    for (const [key, entry] of registration.pending)
      if (!associations.has(key)) associations.set(key, entry);
    registration.pending.clear();
    publish({ ...state, associations });
  }

  function baseResolved(path: string, id: RegistrationId, base: string) {
    const registration = registrations.get(path);
    if (!registration || registration.id !== id || registration.base === base)
      return;
    registration.base = base;
    const choices = registration.cachedChoices;
    registration.cachedChoices = undefined;
    const state = current();
    const openPrs = new Map(state.openPrs);
    if (choices?.baseRepository === base) openPrs.set(path, choices.payload);
    else openPrs.delete(path);
    const associations = new Map(state.associations);
    const prefix = workspaceIdentityKey(path, "");
    for (const [key, entry] of state.associations) {
      if (!key.startsWith(prefix)) continue;
      const scoped = associationForBase(entry, base);
      if (scoped) associations.set(key, scoped);
      else associations.delete(key);
    }
    publish({ ...state, openPrs, associations });
  }

  const prepareHydration = (repos: readonly PrRefreshRepository[]) =>
    Effect.gen(function* () {
      const next = new Map<string, HydratedRegistration>();
      const reads = yield* Effect.forEach(
        repos,
        (repo) => {
          const previous = registrations.get(repo.repoPath);
          const registration: HydratedRegistration =
            previous?.id === repo.id
              ? previous
              : {
                  id: repo.id,
                  hydrated: new Set(),
                  pending: new Map(),
                  openPrs: false,
                };
          next.set(repo.repoPath, registration);
          return readRepository(repo, registration, cache);
        },
        { concurrency: 1 },
      );

      return () => {
        const previous = current();
        const state = prStateForRepositories(previous, repos);
        let associations:
          Map<WorkspaceIdentityKey, WorkspacePrEntry> | undefined;
        let openPrs: Map<string, readonly OpenPrChoice[]> | undefined;
        const changed =
          registrations.size !== next.size ||
          repos.some(
            (repo) => registrations.get(repo.repoPath)?.id !== repo.id,
          );
        registrations = next;

        for (const read of reads) {
          // GitHub support can be lost while SQLite is reading.
          if (!read || read.registration.supported === false) continue;
          const { repoPath, registration } = read;
          for (const branch of read.requested)
            registration.hydrated.add(branch);
          for (const [branch, entry] of read.entries) {
            const key = workspaceIdentityKey(repoPath, branch);
            if ((associations ?? state.associations).has(key)) continue;
            const scoped = associationForBase(entry, registration.base);
            if (!scoped) continue;
            if (registration.supported)
              (associations ??= new Map(state.associations)).set(key, scoped);
            else registration.pending.set(key, scoped);
          }
          if (read.choices === undefined) continue;
          registration.openPrs = true;
          if (!read.choices) continue;
          const { baseRepository, payload } = read.choices;
          const choices = payload.map((pr) => ({ ...pr, baseRepository }));
          if (!registration.base)
            registration.cachedChoices = { baseRepository, payload: choices };
          else if (
            registration.base === baseRepository &&
            !(openPrs ?? state.openPrs).has(repoPath)
          )
            (openPrs ??= new Map(state.openPrs)).set(repoPath, choices);
        }
        if (changed || state !== previous || associations || openPrs)
          publish({
            ...state,
            registrationIds: changed
              ? new Map(repos.map((repo) => [repo.repoPath, repo.id]))
              : state.registrationIds,
            associations: associations ?? state.associations,
            openPrs: openPrs ?? state.openPrs,
          });
      };
    });

  return { baseResolved, supportResolved, prepareHydration };
}
