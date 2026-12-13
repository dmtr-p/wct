import { Clock, Effect, type Semaphore } from "effect";
import { commandError } from "../errors";
import { GitHubService } from "./github-service";
import type { PrIdentity } from "./identities";
import type {
  ExplicitPrAssociation,
  PrDiscoverySnapshot,
  WorkspacePrEntry,
} from "./pr-cache-service";
import { fetchPrDetails } from "./pr-details";
import {
  normalizeGhPr,
  type PushDestination,
  resolveWorkspacePr,
} from "./pr-discovery";
import { type PrFacts, prIdentity } from "./pr-model";

export interface PrRefreshWorkspace {
  branch: string;
  destination: PushDestination | null;
  destinationError: string | null;
  explicit: ExplicitPrAssociation | null;
  cached: WorkspacePrEntry | null;
}

/** Only a complete list replaces discovery; association failures are independent. */
export function refreshPrDiscovery(
  cwd: string,
  baseRepository: string,
  previous: PrDiscoverySnapshot | null,
) {
  return GitHubService.use((github) =>
    Effect.gen(function* () {
      const cached =
        previous?.baseRepository.toLowerCase() === baseRepository.toLowerCase()
          ? previous
          : null;
      const raw = yield* github.listRawPrs(
        cwd,
        cached ? "updated" : "all",
        baseRepository,
        cached ? cached.discoveredThrough - 1000 : undefined,
      );
      const now = yield* Clock.currentTimeMillis;
      const fresh: PrFacts[] = [];
      for (const value of raw) {
        const pr = normalizeGhPr(value, baseRepository.toLowerCase(), now);
        if (!pr)
          return yield* commandError(
            "pr_error",
            "Incomplete PR discovery data",
          );
        fresh.push(pr);
      }
      const pool = new Map(
        (cached?.prs ?? []).map((pr) => [prIdentity(pr), pr]),
      );
      for (const pr of fresh) {
        const existing = pool.get(prIdentity(pr));
        // Inclusive checkpoint reads repeat terminal rows without changing facts.
        const unchanged =
          pr.state !== "OPEN" &&
          existing?.state === pr.state &&
          existing.updatedAt === pr.updatedAt &&
          pr.headOid !== null &&
          existing.headOid === pr.headOid;
        pool.set(prIdentity(pr), unchanged ? existing : pr);
      }
      const newestUpdate = fresh.length
        ? Date.parse(fresh[0]?.updatedAt ?? "")
        : (cached?.discoveredThrough ?? 0);
      if (!Number.isFinite(newestUpdate))
        return yield* commandError("pr_error", "Missing discovery checkpoint");
      return {
        baseRepository: baseRepository.toLowerCase(),
        prs: [...pool.values()],
        explicitPrs: cached?.explicitPrs ?? [],
        openNumbers: [...pool.values()]
          .filter((pr) => pr.state === "OPEN")
          .map((pr) => pr.number),
        fetchedAt: now,
        // The first page's newest server timestamp predates later-page updates.
        discoveredThrough: Math.max(
          cached?.discoveredThrough ?? 0,
          newestUpdate,
        ),
      } satisfies PrDiscoverySnapshot;
    }),
  );
}

function branchIndex(prs: Iterable<PrFacts>) {
  const index = new Map<string, PrFacts[]>();
  for (const pr of prs) {
    const group = index.get(pr.headRefName) ?? [];
    group.push(pr);
    index.set(pr.headRefName, group);
  }
  return index;
}
function matching(
  index: Map<string, PrFacts[]>,
  workspace: PrRefreshWorkspace,
) {
  const destination = workspace.destination;
  const branch = index.get(destination?.branch ?? workspace.branch) ?? [];
  return destination
    ? branch.filter(
        (pr) =>
          pr.headRepository?.toLowerCase() ===
          destination.repository.toLowerCase(),
      )
    : branch;
}

/** Refresh live identities in batches; terminal candidates retain cached facts. */
export function refreshWorkspacePrs(
  cwd: string,
  snapshot: PrDiscoverySnapshot,
  workspaces: readonly PrRefreshWorkspace[],
  githubReads: Semaphore.Semaphore,
  force: boolean,
  reuseFresh = false,
) {
  return GitHubService.use((github) =>
    Effect.gen(function* () {
      const pool = new Map(snapshot.prs.map((pr) => [prIdentity(pr), pr]));
      const explicitIdentities = new Set(
        workspaces.flatMap((workspace) =>
          workspace.explicit ? [prIdentity(workspace.explicit)] : [],
        ),
      );
      const external = new Map(
        snapshot.explicitPrs
          .filter((pr) => explicitIdentities.has(prIdentity(pr)))
          .map((pr) => [prIdentity(pr), pr]),
      );
      const needed = new Map<PrIdentity, ExplicitPrAssociation>();
      const failed = new Map<PrIdentity, string>();
      const retained = new Map<string, PrIdentity>();
      for (const workspace of workspaces) {
        const { cached, explicit } = workspace;
        // A timeout can retain an automatic choice, never a cleared explicit one.
        if (
          workspace.destinationError &&
          !explicit &&
          cached?.pr &&
          !cached.explicit &&
          cached.pr.baseRepository.toLowerCase() ===
            snapshot.baseRepository.toLowerCase()
        ) {
          const identity = prIdentity(cached.pr);
          retained.set(workspace.branch, identity);
          if (!pool.has(identity)) needed.set(identity, cached.pr);
        }
        if (!explicit) continue;
        const identity = prIdentity(explicit);
        const known = pool.get(identity) ?? external.get(identity);
        const local =
          explicit.baseRepository.toLowerCase() ===
          snapshot.baseRepository.toLowerCase();
        if (
          !known ||
          (!local && (force || (!reuseFresh && known.state !== "MERGED")))
        )
          needed.set(identity, explicit);
      }
      const groups = new Map<string, ExplicitPrAssociation[]>();
      for (const identity of needed.values()) {
        const repository = identity.baseRepository.toLowerCase();
        const group = groups.get(repository) ?? [];
        group.push(identity);
        groups.set(repository, group);
      }
      yield* Effect.forEach(
        [...groups],
        ([repository, identities]) =>
          Effect.gen(function* () {
            const results = yield* github
              .getRawPrs(
                cwd,
                repository,
                identities.map((pr) => pr.number),
              )
              .pipe(
                (read) => githubReads.withPermit(read),
                Effect.catch((error) =>
                  Effect.succeed(
                    identities.map((pr) => ({
                      number: pr.number,
                      raw: null,
                      error: error.message,
                    })),
                  ),
                ),
              );
            for (const identity of identities) {
              const result = results.find(
                (result) => result.number === identity.number,
              );
              const pr = normalizeGhPr(
                result?.raw,
                repository,
                yield* Clock.currentTimeMillis,
              );
              if (
                result?.error ||
                !pr ||
                prIdentity(pr) !== prIdentity(identity)
              ) {
                failed.set(
                  prIdentity(identity),
                  result?.error ?? "Incomplete associated PR data",
                );
                continue;
              }
              if (repository === snapshot.baseRepository.toLowerCase())
                pool.set(prIdentity(pr), pr);
              else external.set(prIdentity(pr), pr);
            }
          }),
        { concurrency: 4 },
      );
      const currentIndex = branchIndex(pool.values());
      const entries = new Map<string, WorkspacePrEntry>();
      const missingSummaries = new Map<string, WorkspacePrEntry>();
      for (const workspace of workspaces) {
        const identity = retained.get(workspace.branch);
        let resolved: WorkspacePrEntry;
        if (identity && workspace.cached) {
          const pr = pool.get(identity);
          if (!pr) {
            missingSummaries.set(workspace.branch, {
              ...workspace.cached,
              lastError: workspace.destinationError,
            });
            continue;
          }
          // Git has not reverified the association. Keep its timestamp and candidate identities.
          resolved = {
            ...workspace.cached,
            pr,
            candidates: workspace.cached.candidates.map(
              (candidate) => pool.get(prIdentity(candidate)) ?? candidate,
            ),
          };
        } else {
          const explicitPr = workspace.explicit
            ? (pool.get(prIdentity(workspace.explicit)) ??
              external.get(prIdentity(workspace.explicit)) ??
              null)
            : null;
          resolved = resolveWorkspacePr(
            matching(currentIndex, workspace),
            workspace.branch,
            workspace.destination,
            workspace.explicit,
            yield* Clock.currentTimeMillis,
            explicitPr,
          );
        }
        let lastError = workspace.destinationError ?? resolved.lastError;
        if (workspace.explicit && failed.has(prIdentity(workspace.explicit)))
          lastError = failed.get(prIdentity(workspace.explicit)) ?? null;
        if (resolved.pr && failed.has(prIdentity(resolved.pr)))
          lastError = failed.get(prIdentity(resolved.pr)) ?? null;
        const candidates = resolved.candidates.map((pr) => ({
          ...pr,
          lastError: failed.get(prIdentity(pr)) ?? pr.lastError,
        }));
        // Terminal check facts are reused only for the same PR and head.
        const cachedPr = workspace.cached?.pr;
        const entry: WorkspacePrEntry = {
          ...resolved,
          lastError,
          candidates,
          pr:
            !force &&
            resolved.pr &&
            resolved.pr.state !== "OPEN" &&
            cachedPr &&
            prIdentity(resolved.pr) === prIdentity(cachedPr) &&
            resolved.pr.state === cachedPr.state &&
            resolved.pr.headOid !== null &&
            resolved.pr.headOid === cachedPr.headOid &&
            cachedPr.checksComplete
              ? {
                  ...resolved.pr,
                  checks: cachedPr.checks,
                  checksComplete: true,
                  isQueued: cachedPr.isQueued,
                  isMergeQueueEnabled: cachedPr.isMergeQueueEnabled,
                }
              : resolved.pr,
        };
        entries.set(workspace.branch, entry);
      }
      const detailTargets = new Map<PrIdentity, PrFacts>();
      for (const [branch, entry] of entries) {
        // A cached candidate list alone cannot establish new detail targets.
        const targets = retained.has(branch)
          ? [entry.pr]
          : [entry.pr, ...entry.candidates];
        for (const pr of targets)
          if (
            pr &&
            !failed.has(prIdentity(pr)) &&
            ((pr.state === "OPEN" && (!reuseFresh || !pr.checksComplete)) ||
              (pr === entry.pr &&
                (force || !pr.checksComplete || pr.headOid === null)))
          )
            detailTargets.set(prIdentity(pr), pr);
      }
      const byBase = new Map<string, PrFacts[]>();
      for (const pr of detailTargets.values()) {
        const repository = pr.baseRepository.toLowerCase();
        const group = byBase.get(repository) ?? [];
        group.push(pr);
        byBase.set(repository, group);
      }
      const details = new Map(
        (yield* Effect.forEach(
          [...byBase],
          ([repository, prs]) =>
            githubReads.withPermit(fetchPrDetails(cwd, repository, prs)),
          { concurrency: 4 },
        ))
          .flat()
          .map((pr) => [prIdentity(pr), pr]),
      );
      for (const pr of details.values()) {
        if (pr.lastError || !pr.checksComplete) continue;
        if (
          pr.baseRepository.toLowerCase() ===
          snapshot.baseRepository.toLowerCase()
        )
          pool.set(prIdentity(pr), pr);
        else external.set(prIdentity(pr), pr);
      }
      for (const workspace of workspaces) {
        const entry = entries.get(workspace.branch);
        if (!entry) continue;
        let pr = entry.pr;
        let lastError = entry.lastError;
        if (entry.pr) {
          const fresh = details.get(prIdentity(entry.pr)) ?? entry.pr;
          if (fresh.lastError || failed.has(prIdentity(fresh))) {
            lastError ??=
              fresh.lastError ?? failed.get(prIdentity(fresh)) ?? null;
            const cachedPr = workspace.cached?.pr;
            pr =
              cachedPr &&
              prIdentity(cachedPr) === prIdentity(fresh) &&
              cachedPr.state === fresh.state &&
              fresh.headOid !== null &&
              cachedPr.headOid === fresh.headOid &&
              cachedPr.checksComplete
                ? { ...fresh, checks: cachedPr.checks, checksComplete: true }
                : fresh;
          } else pr = fresh;
        }
        const candidates = entry.candidates.map(
          (candidate) => details.get(prIdentity(candidate)) ?? candidate,
        );
        if (!pr && !entry.explicit)
          lastError ??=
            candidates.find((c) => c.state === "OPEN" && c.lastError)
              ?.lastError ?? null;
        entries.set(workspace.branch, { ...entry, pr, lastError, candidates });
      }
      for (const [branch, entry] of missingSummaries)
        entries.set(branch, entry);
      return {
        entries,
        missingSummaries,
        snapshot:
          needed.size ||
          details.size ||
          external.size !== snapshot.explicitPrs.length
            ? {
                ...snapshot,
                prs: [...pool.values()],
                explicitPrs: [...external.values()],
                openNumbers: [...pool.values()]
                  .filter((pr) => pr.state === "OPEN")
                  .map((pr) => pr.number),
              }
            : snapshot,
      };
    }),
  );
}
