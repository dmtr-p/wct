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
  branches: Map<string, "hydrated" | "suppressed">;
  openPrs: boolean;
  base?: string;
  cachedChoices?: { baseRepository: string; payload: OpenPrChoice[] };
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
    const branches: HydratedRegistration["branches"] = new Map();
    const requested = new Set<string>();
    for (const { branch } of repo.worktrees) {
      const status = registration.branches.get(branch);
      if (status) {
        // Suppression applies even if another branch's cache read fails.
        branches.set(
          branch,
          branch === repo.defaultBranch ? "suppressed" : status,
        );
        if (branch === repo.defaultBranch || status === "hydrated") continue;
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
      choices: undefined,
    };
    if (!includeOpenPrs && !requested.size) return result;
    const cached = yield* cache
      .getHydration(repo.repoPath, [...requested], includeOpenPrs)
      .pipe(Effect.orElseSucceed(() => null));
    if (!cached) return result;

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

  const hydrate = (repos: readonly PrRefreshRepository[]) =>
    Effect.gen(function* () {
      const restores = new Map<WorkspaceIdentityKey, WorkspacePrEntry>();
      const next = new Map<string, HydratedRegistration>();
      const reads = yield* Effect.forEach(
        repos,
        (repo) => {
          const previous = registrations.get(repo.repoPath);
          const registration: HydratedRegistration =
            previous?.id === repo.id
              ? previous
              : { id: repo.id, branches: new Map(), openPrs: false };
          next.set(repo.repoPath, registration);
          return readRepository(repo, registration, cache);
        },
        { concurrency: 1 },
      );

      // A newer scan can interrupt any read. Commit hydration markers and
      // visible results together, against the latest refresh and picker state.
      const state = current();
      let associations: Map<WorkspaceIdentityKey, WorkspacePrEntry> | undefined;
      let openPrs: Map<string, readonly OpenPrChoice[]> | undefined;
      for (const [path, previous] of registrations) {
        if (previous === next.get(path)) continue;
        associations ??= new Map(state.associations);
        const prefix = workspaceIdentityKey(path, "");
        for (const key of associations.keys())
          if (key.startsWith(prefix)) associations.delete(key);
        (openPrs ??= new Map(state.openPrs)).delete(path);
      }
      registrations = next;

      for (const read of reads) {
        const {
          repo: { repoPath, defaultBranch },
          registration,
          branches,
          entries,
        } = read;
        if (defaultBranch) {
          const key = workspaceIdentityKey(repoPath, defaultBranch);
          const entry = (associations ?? state.associations).get(key);
          if (entry) {
            const choices = defaultBranchCandidates(entry);
            if (choices !== entry) {
              associations ??= new Map(state.associations);
              if (choices.candidates.length) associations.set(key, choices);
              else associations.delete(key);
            }
          }
        }
        for (const [branch, entry] of entries) {
          const key = workspaceIdentityKey(repoPath, branch);
          const existing = (associations ?? state.associations).get(key);
          const formerDefault =
            registration.branches.get(branch) === "suppressed";
          if (
            existing &&
            (!formerDefault ||
              existing.explicit ||
              existing.pr ||
              (!entry.pr && !entry.explicit) ||
              entry.fetchedAt < existing.fetchedAt)
          )
            continue;
          const scoped = associationForBase(entry, registration.base);
          if (!scoped) continue;
          if (formerDefault && !scoped.explicit && scoped.pr)
            restores.set(key, scoped);
          else (associations ??= new Map(state.associations)).set(key, scoped);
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
      if (associations || openPrs)
        publish({
          ...state,
          associations: associations ?? state.associations,
          openPrs: openPrs ?? state.openPrs,
        });
      return restores;
    });

  return { baseResolved, hydrate };
}
