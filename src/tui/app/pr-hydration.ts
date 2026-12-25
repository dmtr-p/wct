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
import { defaultBranchCandidates } from "../../services/pr-discovery";
import type { OpenPrChoice } from "../../services/pr-model";
import type { PrRefreshRepository } from "../../services/pr-refresh-service";
import type { PrState } from "./services";

interface HydratedRegistration {
  id: RegistrationId;
  supported?: boolean;
  pending: Map<WorkspaceIdentityKey, WorkspacePrEntry>;
  defaultBranches: Set<string>;
  branches: Map<string, "hydrated" | "suppressed" | "unreadDefault">;
  openPrs: boolean;
  base?: string;
  lastVerifiedBase?: string;
  retryRecovery?: boolean;
  /** Displayed links predate a failed inspection and can be out of date. */
  inspectionFailed?: boolean;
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
    const choices = defaultBranchCandidates(entry);
    if (choices === entry) continue;
    associations ??= new Map(state.associations);
    if (choices.candidates.length) associations.set(key, choices);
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

const sameLink = (a: WorkspacePrEntry, b: WorkspacePrEntry) =>
  a.link?.number === b.link?.number &&
  a.link?.baseRepository.toLowerCase() === b.link?.baseRepository.toLowerCase();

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
  recovering = false,
) {
  return Effect.gen(function* () {
    const branches: HydratedRegistration["branches"] = new Map();
    const requested = new Set<string>();
    for (const { branch } of repo.worktrees) {
      const status = registration.branches.get(branch);
      if (branch === repo.defaultBranch) {
        // Remember the default even when its first cache read needs a retry.
        const unread = !status || status === "unreadDefault";
        branches.set(branch, unread ? "unreadDefault" : "suppressed");
        if (!unread) continue;
      } else if (status) {
        branches.set(branch, status);
        if (status === "hydrated") continue;
      }
      requested.add(branch);
    }

    const entries = new Map<string, WorkspacePrEntry>();
    const includeOpenPrs = !registration.openPrs;
    const result = {
      repo,
      registration,
      branches,
      entries,
      failed: false,
      choices: undefined,
    };
    if (
      (!recovering && registration.supported === false) ||
      (!includeOpenPrs && !requested.size)
    )
      return result;
    const cached = yield* cache
      .getHydration(repo.repoPath, [...requested], includeOpenPrs)
      .pipe(Effect.orElseSucceed(() => null));
    if (!cached) return { ...result, failed: true };

    for (const { branch, cached: saved } of cached.workspaces) {
      if (!saved) continue;
      if (branch === repo.defaultBranch) {
        const entry = defaultBranchCandidates(saved);
        if (entry.explicit || entry.candidates.length)
          entries.set(branch, entry);
        continue;
      }
      entries.set(branch, saved);
    }
    for (const branch of requested)
      branches.set(
        branch,
        branch === repo.defaultBranch ? "suppressed" : "hydrated",
      );
    return { ...result, choices: includeOpenPrs ? cached.openPrs : undefined };
  });
}

export function makePrHydration(
  cache: PrCacheServiceApi,
  current: () => PrState,
  publish: (state: PrState) => void,
) {
  let registrations = new Map<string, HydratedRegistration>();

  function publishSupport(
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
      registration.branches.clear();
      registration.openPrs = false;
      registration.cachedChoices = undefined;
      registration.base = undefined;
      registration.retryRecovery = false;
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

  function linkWritten(path: string, key: WorkspaceIdentityKey) {
    registrations.get(path)?.pending.delete(key);
  }

  function baseResolved(path: string, id: RegistrationId, base: string) {
    const registration = registrations.get(path);
    if (!registration || registration.id !== id || registration.base === base)
      return;
    registration.base = base;
    registration.lastVerifiedBase = base;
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

  const prepareHydration = (
    repos: readonly PrRefreshRepository[],
    recovering?: string,
  ) =>
    Effect.gen(function* () {
      const next = new Map<string, HydratedRegistration>(
        recovering ? registrations : undefined,
      );
      const reads = yield* Effect.forEach(
        recovering
          ? repos.filter((repo) => repo.repoPath === recovering)
          : repos,
        (repo) => {
          const previous = registrations.get(repo.repoPath);
          const registration: HydratedRegistration =
            previous?.id === repo.id
              ? previous
              : {
                  id: repo.id,
                  branches: new Map(),
                  defaultBranches: new Set(),
                  pending: new Map(),
                  openPrs: false,
                };
          next.set(repo.repoPath, registration);
          return readRepository(
            repo,
            registration,
            cache,
            recovering !== undefined,
          );
        },
        { concurrency: 1 },
      );

      return (linkWrites: ReadonlySet<WorkspaceIdentityKey>) => {
        const restores = new Map<WorkspaceIdentityKey, WorkspacePrEntry>();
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
          const {
            repo: { repoPath, defaultBranch, error },
            registration,
            branches,
            entries,
          } = read;
          // Losing remote support resets cache reads, but a former default
          // still needs a verified Push Destination when support returns.
          if (defaultBranch) registration.defaultBranches.add(defaultBranch);
          const recovered = registration.inspectionFailed && !error;
          if (error || !read.failed)
            registration.inspectionFailed = error !== undefined;
          if (registration.supported === false) continue;
          if (recovered && !read.failed)
            for (const branch of branches.keys()) {
              const key = workspaceIdentityKey(repoPath, branch);
              const cleared =
                (associations ?? state.associations).get(key)?.link &&
                !entries.has(branch) &&
                !linkWrites.has(key);
              if (cleared)
                (associations ??= new Map(state.associations)).delete(key);
            }
          if (recovering || !read.failed)
            registration.retryRecovery = read.failed;
          if (registration.pending.size) {
            const present = new Set(
              read.repo.worktrees.map(({ branch }) =>
                workspaceIdentityKey(repoPath, branch),
              ),
            );
            for (const key of registration.pending.keys())
              if (!present.has(key)) registration.pending.delete(key);
            if (defaultBranch) {
              const key = workspaceIdentityKey(repoPath, defaultBranch);
              const saved = registration.pending.get(key);
              if (saved) {
                const choices = defaultBranchCandidates(saved);
                if (choices.explicit || choices.candidates.length)
                  registration.pending.set(key, choices);
                else registration.pending.delete(key);
              }
            }
          }
          for (const [branch, entry] of entries) {
            const key = workspaceIdentityKey(repoPath, branch);
            if (linkWrites.has(key)) continue;
            const existing = (associations ?? state.associations).get(key);
            const formerDefault =
              branch !== defaultBranch &&
              registration.defaultBranches.has(branch);
            const outdated =
              existing &&
              recovered &&
              (!sameLink(existing, entry) ||
                entry.fetchedAt > existing.fetchedAt);
            if (
              existing &&
              !outdated &&
              (!formerDefault ||
                existing.explicit ||
                existing.pr ||
                (!entry.pr && !entry.explicit) ||
                entry.fetchedAt < existing.fetchedAt)
            )
              continue;
            const scoped = associationForBase(
              entry,
              registration.lastVerifiedBase,
            );
            if (!scoped) continue;
            if (formerDefault && !scoped.explicit && scoped.pr) {
              // A cleared link would block the restore and stay visible.
              if (outdated && existing.explicit)
                (associations ??= new Map(state.associations)).delete(key);
              if (registration.supported) restores.set(key, scoped);
              else branches.set(branch, "suppressed");
            } else if (!registration.supported)
              registration.pending.set(key, scoped);
            else
              (associations ??= new Map(state.associations)).set(key, scoped);
          }
          registration.branches = branches;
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
        return restores;
      };
    });

  function supportResolved(
    path: string,
    id: RegistrationId,
    supported: boolean,
  ) {
    const known = registrations.get(path);
    if (known?.supported === supported && !known.retryRecovery)
      return undefined;
    // Recheck after any concurrent registration change has committed or been interrupted.
    return (repos: readonly PrRefreshRepository[]) =>
      Effect.gen(function* () {
        const registration = registrations.get(path);
        const repo = repos.find((repo) => repo.repoPath === path);
        if (
          !repo ||
          registration?.id !== id ||
          (registration.supported === supported && !registration.retryRecovery)
        )
          return undefined;
        const needsRestore = repo.worktrees.some(
          ({ branch }) =>
            branch !== repo.defaultBranch &&
            registration.branches.get(branch) === "suppressed",
        );
        const commit =
          supported &&
          (registration.supported === false ||
            needsRestore ||
            registration.retryRecovery)
            ? yield* prepareHydration(repos, path)
            : undefined;
        return (writes: ReadonlySet<WorkspaceIdentityKey>) => {
          publishSupport(path, id, supported);
          return (
            commit?.(writes) ??
            new Map<WorkspaceIdentityKey, WorkspacePrEntry>()
          );
        };
      });
  }

  return { baseResolved, supportResolved, linkWritten, prepareHydration };
}
