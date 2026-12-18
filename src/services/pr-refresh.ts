import { Clock, Effect, type Semaphore } from "effect";
import { GitHubService } from "./github-service";
import type { PrIdentity } from "./identities";
import type {
  ExplicitPrAssociation,
  PrDiscoverySnapshot,
  WorkspacePrEntry,
} from "./pr-cache-service";
import { fetchPrDetails } from "./pr-details";
import {
  defaultBranchCandidates,
  normalizeGhPr,
  type PushDestination,
  resolveWorkspacePr,
} from "./pr-discovery";
import {
  type PrFacts,
  prIdentity,
  retainReviewDetails,
  samePrRevision,
} from "./pr-model";

export interface PrRefreshWorkspace {
  candidatesOnly?: boolean;
  branch: string;
  destination: PushDestination | null;
  destinationError: string | null;
  explicit: ExplicitPrAssociation | null;
  cached: WorkspacePrEntry | null;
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
  const branch = index.get(headBranch(workspace)) ?? [];
  return destination
    ? branch.filter(
        (pr) =>
          pr.headRepository?.toLowerCase() ===
          destination.repository.toLowerCase(),
      )
    : branch;
}

function headBranch(workspace: PrRefreshWorkspace) {
  return workspace.destination?.branch ?? workspace.branch;
}

function previousAutomatic(
  workspace: PrRefreshWorkspace,
  baseRepository: string,
) {
  const { cached, explicit, destination } = workspace;
  const pr = cached?.pr;
  if (explicit || cached?.explicit || !destination || !pr) return null;
  return pr.baseRepository.toLowerCase() === baseRepository &&
    pr.headRefName === destination.branch &&
    pr.headRepository?.toLowerCase() === destination.repository.toLowerCase()
    ? pr
    : null;
}

export function refreshWorkspacePrs(
  cwd: string,
  snapshot: PrDiscoverySnapshot,
  workspaces: readonly PrRefreshWorkspace[],
  githubReads: Semaphore.Semaphore,
  force: boolean,
  reuseFresh: boolean,
  scan: boolean,
) {
  return GitHubService.use((github) =>
    Effect.gen(function* () {
      const pool = new Map(snapshot.prs.map((pr) => [prIdentity(pr), pr]));
      const queriedBranches = new Set(snapshot.queriedBranches);
      const openOnlyBranches = new Set(snapshot.openOnlyBranches);
      const branchErrors = new Map<string, string>();
      const truncated = new Set<string>();
      const branches = new Set<string>();
      const openOnly = new Set<string>();
      for (const workspace of workspaces) {
        const branch = headBranch(workspace);
        if (workspace.destinationError || queriedBranches.has(branch)) continue;
        const previous = previousAutomatic(workspace, snapshot.baseRepository);
        const linked =
          workspace.explicit &&
          workspace.cached?.explicit &&
          workspace.cached.pr &&
          prIdentity(workspace.explicit) === prIdentity(workspace.cached.pr)
            ? workspace.cached.pr
            : null;
        if (
          !force &&
          linked?.state === "OPEN" &&
          !workspace.cached?.candidates.some(
            (pr) =>
              pr.state === "OPEN" && prIdentity(pr) !== prIdentity(linked),
          )
        )
          continue;
        // A shared head needs history if any Workspace still lacks a match.
        if (
          workspace.candidatesOnly ||
          (!force &&
            (linked ||
              previous?.state === "MERGED" ||
              previous?.state === "OPEN"))
        ) {
          if (openOnlyBranches.has(branch)) continue;
          if (!branches.has(branch)) openOnly.add(branch);
        } else openOnly.delete(branch);
        branches.add(branch);
      }
      if (scan || branches.size) {
        const results = yield* githubReads.withPermit(
          github.listBranchPrs(
            cwd,
            snapshot.baseRepository,
            [...branches],
            openOnly,
          ),
        );
        const now = yield* Clock.currentTimeMillis;
        const priorOpen = branchIndex(
          snapshot.prs.filter((pr) => pr.state === "OPEN"),
        );
        for (const branch of branches) {
          const result = results.get(branch);
          const prs = result?.nodes.map((value) =>
            normalizeGhPr(value, snapshot.baseRepository, now),
          );
          if (
            !prs ||
            result?.error ||
            prs.some((pr) => !pr || pr.headRefName !== branch)
          ) {
            branchErrors.set(
              branch,
              result?.error ?? "Incomplete branch PR data",
            );
            continue;
          }
          if (result?.truncated) {
            truncated.add(branch);
            branchErrors.set(
              branch,
              "More than 20 open PRs share this branch. Select a PR explicitly.",
            );
          } else if (openOnly.has(branch)) openOnlyBranches.add(branch);
          else {
            queriedBranches.add(branch);
            openOnlyBranches.delete(branch);
          }
          // Reconciliation can repeat within one refresh when Workspaces change.
          if (!result?.truncated)
            for (const old of priorOpen.get(branch) ?? [])
              pool.delete(prIdentity(old));
          for (const pr of prs) if (pr) pool.set(prIdentity(pr), pr);
        }
      }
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
        const previous = previousAutomatic(workspace, snapshot.baseRepository);
        if (
          previous?.state === "MERGED" &&
          !force &&
          !pool.has(prIdentity(previous))
        )
          pool.set(prIdentity(previous), previous);
        if (previous?.state === "OPEN" && !pool.has(prIdentity(previous)))
          needed.set(prIdentity(previous), previous);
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
        const local =
          explicit.baseRepository.toLowerCase() ===
          snapshot.baseRepository.toLowerCase();
        if (
          local &&
          !force &&
          !pool.has(identity) &&
          !needed.has(identity) &&
          cached?.explicit &&
          !cached.lastError &&
          cached.pr &&
          cached.pr.state === "MERGED" &&
          prIdentity(cached.pr) === identity
        ) {
          pool.set(identity, cached.pr);
        }
        const known = pool.get(identity) ?? external.get(identity);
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
      const staleCandidates = new Set<string>();
      const missingSummaries = new Map<string, WorkspacePrEntry>();
      for (const workspace of workspaces) {
        const identity = retained.get(workspace.branch);
        const branch = headBranch(workspace);
        const branchError = branchErrors.get(branch);
        const previous = previousAutomatic(workspace, snapshot.baseRepository);
        const cached = workspace.cached;
        const explicitError = workspace.explicit
          ? failed.get(prIdentity(workspace.explicit))
          : undefined;
        const staleExplicit =
          explicitError &&
          workspace.explicit &&
          cached?.explicit &&
          cached.pr &&
          prIdentity(cached.pr) === prIdentity(workspace.explicit)
            ? cached.pr
            : null;
        if (
          staleExplicit &&
          cached &&
          explicitError &&
          !truncated.has(branch) &&
          !queriedBranches.has(branch) &&
          !openOnlyBranches.has(branch)
        ) {
          missingSummaries.set(workspace.branch, {
            ...cached,
            lastError: explicitError,
          });
          continue;
        }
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
              staleExplicit)
            : null;
          resolved = resolveWorkspacePr(
            matching(currentIndex, workspace),
            workspace.branch,
            workspace.destination,
            workspace.explicit,
            yield* Clock.currentTimeMillis,
            explicitPr,
          );
          if (branchError && !workspace.explicit) {
            // Only a known identity can survive an unsuccessful branch read.
            resolved = {
              ...resolved,
              pr:
                previous && !truncated.has(branch)
                  ? (pool.get(prIdentity(previous)) ?? null)
                  : null,
            };
          }
        }
        if (branchError) staleCandidates.add(workspace.branch);
        const lookupError = previous
          ? failed.get(prIdentity(previous))
          : undefined;
        if (
          workspace.cached &&
          previous &&
          !truncated.has(branch) &&
          !resolved.pr &&
          (lookupError || branchError)
        ) {
          missingSummaries.set(workspace.branch, {
            ...workspace.cached,
            lastError: lookupError ?? branchError ?? null,
          });
          continue;
        }
        let lastError =
          workspace.destinationError ??
          resolved.lastError ??
          branchError ??
          (resolved.pr ? null : (lookupError ?? null));
        if (explicitError) lastError = explicitError;
        if (resolved.pr && failed.has(prIdentity(resolved.pr)))
          lastError = failed.get(prIdentity(resolved.pr)) ?? null;
        const choices = new Map(
          resolved.candidates.map((pr) => [prIdentity(pr), pr]),
        );
        if (
          workspace.cached &&
          (branchError ||
            (!force && (openOnly.has(branch) || !queriedBranches.has(branch))))
        ) {
          for (const candidate of workspace.cached.candidates) {
            if (
              (!branchError && candidate.state === "OPEN") ||
              choices.has(prIdentity(candidate)) ||
              candidate.baseRepository.toLowerCase() !==
                snapshot.baseRepository ||
              candidate.headRefName !== branch ||
              (workspace.destination &&
                candidate.headRepository?.toLowerCase() !==
                  workspace.destination.repository.toLowerCase())
            )
              continue;
            choices.set(prIdentity(candidate), candidate);
          }
        }
        const candidates = [...choices.values()].map((pr) => ({
          ...pr,
          lastError: failed.get(prIdentity(pr)) ?? pr.lastError,
        }));
        const cachedPr = workspace.cached?.pr;
        const previousHint = workspace.cached?.newerOpenPr ?? null;
        const entry: WorkspacePrEntry = {
          ...resolved,
          newerOpenPr:
            branchError &&
            resolved.newerOpenPr === null &&
            previousHint !== null &&
            resolved.explicit &&
            resolved.pr &&
            resolved.pr.state !== "OPEN" &&
            cachedPr &&
            prIdentity(cachedPr) === prIdentity(resolved.pr) &&
            candidates.some(
              (pr) => pr.number === previousHint && pr.state === "OPEN",
            )
              ? previousHint
              : resolved.newerOpenPr,
          lastError,
          candidates,
          // Terminal check facts are reused only for the same PR and head.
          pr:
            !force &&
            resolved.pr &&
            resolved.pr.state !== "OPEN" &&
            cachedPr &&
            samePrRevision(resolved.pr, cachedPr) &&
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
        entries.set(
          workspace.branch,
          workspace.candidatesOnly ? defaultBranchCandidates(entry) : entry,
        );
      }
      const detailTargets = new Map<PrIdentity, PrFacts>();
      const associated = new Set<PrIdentity>();
      for (const [branch, entry] of entries) {
        if (entry.pr) associated.add(prIdentity(entry.pr));
        // A cached candidate list alone cannot establish new detail targets.
        const targets =
          retained.has(branch) || staleCandidates.has(branch)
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
            githubReads.withPermit(
              fetchPrDetails(cwd, repository, prs, (pr) =>
                associated.has(prIdentity(pr)),
              ),
            ),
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
          const cachedPr = workspace.cached?.pr;
          pr = cachedPr ? retainReviewDetails(fresh, cachedPr) : fresh;
          if (fresh.lastError || failed.has(prIdentity(fresh))) {
            lastError ??=
              fresh.lastError ?? failed.get(prIdentity(fresh)) ?? null;
            if (cachedPr?.checksComplete && samePrRevision(fresh, cachedPr))
              pr = { ...pr, checks: cachedPr.checks, checksComplete: true };
          }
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
          scan ||
          pool.size !== snapshot.prs.length ||
          branches.size ||
          needed.size ||
          details.size ||
          external.size !== snapshot.explicitPrs.length
            ? {
                ...snapshot,
                queriedBranches: [...queriedBranches],
                openOnlyBranches: [...openOnlyBranches],
                prs: [...pool.values()],
                explicitPrs: [...external.values()],
              }
            : snapshot,
      };
    }),
  );
}
