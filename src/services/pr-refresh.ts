import { Clock, Effect, type Semaphore } from "effect";
import { GitHubService } from "./github-service";
import type { PrIdentity } from "./identities";
import type {
  ExplicitPrAssociation,
  PrDiscoverySnapshot,
  WorkspacePrEntry,
  WorkspacePrInput,
} from "./pr-cache-service";
import { fetchPrDetails } from "./pr-details";
import {
  defaultBranchCandidates,
  matchesWorkspaceHead,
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

export interface PrRefreshWorkspace extends WorkspacePrInput {
  candidatesOnly?: boolean;
  destination: PushDestination | null;
  destinationError: string | null;
}

interface RefreshOptions {
  force: boolean;
  reuseFresh: boolean;
  scan: boolean;
}

function baseRepositoryOf(pr: { baseRepository: string }) {
  return pr.baseRepository.toLowerCase();
}

function indexPrs(prs: readonly PrFacts[]) {
  return new Map(prs.map((pr) => [prIdentity(pr), pr]));
}

function prepareWorkspace(
  workspace: PrRefreshWorkspace,
  baseRepository: string,
) {
  const { cached, explicit, destination, branch } = workspace;
  const pr = cached?.pr;
  const linked =
    explicit &&
    cached?.explicit &&
    pr &&
    prIdentity(explicit) === prIdentity(pr)
      ? pr
      : null;
  const previous =
    !explicit &&
    !cached?.explicit &&
    destination &&
    pr &&
    baseRepositoryOf(pr) === baseRepository &&
    matchesWorkspaceHead(pr, branch, destination)
      ? pr
      : null;
  return {
    ...workspace,
    head: destination?.branch ?? branch,
    linked,
    previous,
  };
}

function discoverBranches(
  cwd: string,
  snapshot: PrDiscoverySnapshot,
  workspaces: readonly ReturnType<typeof prepareWorkspace>[],
  githubReads: Semaphore.Semaphore,
  { force, scan }: RefreshOptions,
) {
  return GitHubService.use((github) =>
    Effect.gen(function* () {
      const queriedBranches = new Set(snapshot.queriedBranches);
      const openOnlyBranches = new Set(snapshot.openOnlyBranches);
      const branches = new Set<string>();
      const openOnly = new Set<string>();
      for (const {
        head,
        destinationError,
        linked,
        previous,
        cached,
        candidatesOnly,
      } of workspaces) {
        if (destinationError || queriedBranches.has(head)) continue;
        if (
          !force &&
          linked?.state === "OPEN" &&
          !cached?.candidates.some(
            (pr) =>
              pr.state === "OPEN" && prIdentity(pr) !== prIdentity(linked),
          )
        )
          continue;

        // An all-state request wins for a shared head regardless of Workspace order.
        if (
          candidatesOnly ||
          (!force &&
            (linked ||
              previous?.state === "MERGED" ||
              previous?.state === "OPEN"))
        ) {
          if (openOnlyBranches.has(head)) continue;
          if (!branches.has(head)) openOnly.add(head);
        } else openOnly.delete(head);
        branches.add(head);
      }

      const pool = indexPrs(snapshot.prs);
      const branchErrors = new Map<string, string>();
      const truncated = new Set<string>();
      const scanned = scan || branches.size > 0;
      if (scanned) {
        const results = yield* githubReads.withPermit(
          github.listBranchPrs(
            cwd,
            snapshot.baseRepository,
            [...branches],
            openOnly,
          ),
        );
        const now = yield* Clock.currentTimeMillis;
        const priorOpen = Map.groupBy(
          snapshot.prs.filter((pr) => pr.state === "OPEN"),
          (pr) => pr.headRefName,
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
          // A truncated page cannot rule out earlier open candidates.
          if (!result?.truncated)
            for (const old of priorOpen.get(branch) ?? [])
              pool.delete(prIdentity(old));
          for (const pr of prs) if (pr) pool.set(prIdentity(pr), pr);
        }
      }
      return {
        pool,
        branchErrors,
        truncated,
        queriedBranches,
        openOnlyBranches,
        scanned,
      };
    }),
  );
}

export function refreshWorkspacePrs(
  cwd: string,
  snapshot: PrDiscoverySnapshot,
  inputs: readonly PrRefreshWorkspace[],
  githubReads: Semaphore.Semaphore,
  options: RefreshOptions,
) {
  return GitHubService.use((github) =>
    Effect.gen(function* () {
      const { force, reuseFresh } = options;
      const base = baseRepositoryOf(snapshot);
      const workspaces = inputs.map((input) => prepareWorkspace(input, base));
      const {
        pool,
        branchErrors,
        truncated,
        queriedBranches,
        openOnlyBranches,
        scanned,
      } = yield* discoverBranches(
        cwd,
        snapshot,
        workspaces,
        githubReads,
        options,
      );
      const explicitIdentities = new Set(
        workspaces.flatMap((workspace) =>
          workspace.explicit ? [prIdentity(workspace.explicit)] : [],
        ),
      );
      const external = indexPrs(
        snapshot.explicitPrs.filter((pr) =>
          explicitIdentities.has(prIdentity(pr)),
        ),
      );
      const needed = new Map<PrIdentity, ExplicitPrAssociation>();
      const failed = new Map<PrIdentity, string>();
      const retained = new Map<string, PrIdentity>();
      for (const workspace of workspaces) {
        const { cached, explicit, previous, linked } = workspace;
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
          baseRepositoryOf(cached.pr) === base
        ) {
          const identity = prIdentity(cached.pr);
          retained.set(workspace.branch, identity);
          if (!pool.has(identity)) needed.set(identity, cached.pr);
        }
        if (!explicit) continue;
        const identity = prIdentity(explicit);
        const local = baseRepositoryOf(explicit) === base;
        if (
          local &&
          !force &&
          !pool.has(identity) &&
          !needed.has(identity) &&
          !cached?.lastError &&
          linked?.state === "MERGED"
        ) {
          pool.set(identity, linked);
        }
        const known = pool.get(identity) ?? external.get(identity);
        if (
          !known ||
          (!local && (force || (!reuseFresh && known.state !== "MERGED")))
        )
          needed.set(identity, explicit);
      }
      const groups = Map.groupBy(needed.values(), baseRepositoryOf);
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
            const byNumber = new Map(
              results.map((result) => [result.number, result]),
            );
            const fetchedAt = yield* Clock.currentTimeMillis;
            for (const identity of identities) {
              const result = byNumber.get(identity.number);
              const pr = normalizeGhPr(result?.raw, repository, fetchedAt);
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
              const target = repository === base ? pool : external;
              target.set(prIdentity(pr), pr);
            }
          }),
        { concurrency: 4 },
      );
      const currentIndex = Map.groupBy(pool.values(), (pr) => pr.headRefName);
      const entries = new Map<string, WorkspacePrEntry>();
      const staleCandidates = new Set<string>();
      const missingSummaries = new Map<string, WorkspacePrEntry>();
      for (const workspace of workspaces) {
        const identity = retained.get(workspace.branch);
        const { head, previous, linked, cached, explicit } = workspace;
        const branchError = branchErrors.get(head);
        const explicitId = explicit ? prIdentity(explicit) : null;
        const explicitError = explicitId ? failed.get(explicitId) : undefined;
        const staleExplicit = explicitError ? linked : null;
        if (
          staleExplicit &&
          cached &&
          explicitError &&
          !truncated.has(head) &&
          !queriedBranches.has(head) &&
          !openOnlyBranches.has(head)
        ) {
          missingSummaries.set(workspace.branch, {
            ...cached,
            lastError: explicitError,
          });
          continue;
        }
        let resolved: WorkspacePrEntry;
        if (identity && cached) {
          const pr = pool.get(identity);
          if (!pr) {
            missingSummaries.set(workspace.branch, {
              ...cached,
              lastError: workspace.destinationError,
            });
            continue;
          }
          // Git has not reverified the association. Keep its timestamp and candidate identities.
          resolved = {
            ...cached,
            pr,
            candidates: cached.candidates.map(
              (candidate) => pool.get(prIdentity(candidate)) ?? candidate,
            ),
          };
        } else {
          const explicitPr = explicitId
            ? (pool.get(explicitId) ??
              external.get(explicitId) ??
              staleExplicit)
            : null;
          resolved = resolveWorkspacePr(
            currentIndex.get(head) ?? [],
            workspace.branch,
            workspace.destination,
            explicit,
            yield* Clock.currentTimeMillis,
            explicitPr,
          );
          if (branchError && !explicit) {
            // Only a known identity can survive an unsuccessful branch read.
            resolved = {
              ...resolved,
              pr:
                previous && !truncated.has(head)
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
          cached &&
          previous &&
          !truncated.has(head) &&
          !resolved.pr &&
          (lookupError || branchError)
        ) {
          missingSummaries.set(workspace.branch, {
            ...cached,
            lastError: lookupError ?? branchError ?? null,
          });
          continue;
        }
        const lastError =
          (resolved.pr && failed.get(prIdentity(resolved.pr))) ??
          explicitError ??
          workspace.destinationError ??
          resolved.lastError ??
          branchError ??
          (resolved.pr ? null : (lookupError ?? null));
        const choices = indexPrs(resolved.candidates);
        if (cached && (branchError || (!force && !queriedBranches.has(head)))) {
          for (const candidate of cached.candidates) {
            if (
              (!branchError && candidate.state === "OPEN") ||
              choices.has(prIdentity(candidate)) ||
              baseRepositoryOf(candidate) !== base ||
              !matchesWorkspaceHead(
                candidate,
                workspace.branch,
                workspace.destination,
              )
            )
              continue;
            choices.set(prIdentity(candidate), candidate);
          }
        }
        const candidates = [...choices.values()].map((pr) => ({
          ...pr,
          lastError: failed.get(prIdentity(pr)) ?? pr.lastError,
        }));
        const cachedPr = cached?.pr;
        const previousHint = cached?.newerOpenPr ?? null;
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
          // A closed PR can reopen or move to another head between polls.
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
      const byBase = Map.groupBy(detailTargets.values(), baseRepositoryOf);
      const details = indexPrs(
        (yield* Effect.forEach(
          [...byBase],
          ([repository, prs]) =>
            githubReads.withPermit(
              fetchPrDetails(cwd, repository, prs, (pr) =>
                associated.has(prIdentity(pr)),
              ),
            ),
          { concurrency: 4 },
        )).flat(),
      );
      for (const pr of details.values()) {
        if (pr.lastError || !pr.checksComplete) continue;
        const target = baseRepositoryOf(pr) === base ? pool : external;
        target.set(prIdentity(pr), pr);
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
          scanned ||
          pool.size !== snapshot.prs.length ||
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
