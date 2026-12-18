import { Effect } from "effect";
import { parseRemoteOwnerRepo } from "./github-service";
import type {
  ExplicitPrAssociation,
  WorkspacePrEntry,
} from "./pr-cache-service";
import {
  checkOutcome,
  normalizeMergeable,
  normalizeReviewDecision,
  type PrFacts,
  prIdentity,
} from "./pr-model";
import { execProcess } from "./process";

export interface PushDestination {
  repository: string;
  branch: string;
}

function gitValue(cwd: string, args: string[]) {
  return Effect.orElseSucceed(
    // A Git process ignoring SIGTERM would hold a refresh permit during cleanup.
    execProcess("git", args, { cwd, forceKillAfter: "1 second" }).pipe(
      Effect.map((result) => result.stdout.trim()),
    ),
    () => "",
  );
}

function gitConfigValues(cwd: string, keys: readonly string[]) {
  const pattern = keys
    .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("|");
  return Effect.map(
    gitValue(cwd, ["config", "--null", "--get-regexp", `^(${pattern})$`]),
    (raw) => {
      const config = new Map<string, string[]>();
      // Git separates keys from values with a newline and records with NUL.
      for (const entry of raw.split("\0")) {
        if (!entry) continue;
        const separator = entry.indexOf("\n");
        const key = separator < 0 ? entry : entry.slice(0, separator);
        const values = config.get(key) ?? [];
        values.push(separator < 0 ? "" : entry.slice(separator + 1));
        config.set(key, values);
      }
      return config;
    },
  );
}

/** Conservative prediction for the branch/ref written by a plain git push. */
export function predictPushRef(options: {
  branch: string;
  remote: string;
  upstreamRemote: string;
  upstreamMerge: string;
  pushDefault: string;
  refspecs: string[];
  pushRemoteRef: string;
}): string | null {
  const {
    branch,
    remote,
    upstreamRemote,
    upstreamMerge,
    pushDefault,
    refspecs,
    pushRemoteRef,
  } = options;
  if (refspecs.length) {
    const source = `refs/heads/${branch}`;
    const matching = refspecs.filter((spec) => {
      const [from] = spec.replace(/^\+/, "").split(":");
      if (from === branch || from === source) return true;
      if (!from?.includes("*")) return false;
      const [prefix, suffix] = from.split("*");
      return source.startsWith(prefix ?? "") && source.endsWith(suffix ?? "");
    });
    return matching.length === 1 && pushRemoteRef.startsWith("refs/heads/")
      ? pushRemoteRef.slice("refs/heads/".length)
      : null;
  }
  if (pushDefault === "current") return branch;
  if (pushDefault === "simple") {
    if (remote !== upstreamRemote) return branch;
    return upstreamMerge === `refs/heads/${branch}` ? branch : null;
  }
  if (pushDefault === "upstream") {
    return remote === upstreamRemote && upstreamMerge.startsWith("refs/heads/")
      ? upstreamMerge.slice("refs/heads/".length)
      : null;
  }
  return null;
}

export function resolvePushDestination(cwd: string, branch: string) {
  return Effect.gen(function* () {
    const ref = yield* gitValue(cwd, [
      "for-each-ref",
      "--format=%(push:remotename)%09%(push:remoteref)",
      `refs/heads/${branch}`,
    ]);
    const [remote = "", pushRemoteRef = ""] = ref.split("\t");
    if (!remote) return null;
    const config = yield* gitConfigValues(cwd, [
      `branch.${branch}.remote`,
      `branch.${branch}.merge`,
      "push.default",
      `remote.${remote}.push`,
    ]);
    const lastValue = (key: string) => config.get(key)?.at(-1)?.trim() ?? "";
    const rawRefspecs = (config.get(`remote.${remote}.push`) ?? [])
      .join("\n")
      .trim();
    const destination = predictPushRef({
      branch,
      remote,
      upstreamRemote: lastValue(`branch.${branch}.remote`) || "origin",
      upstreamMerge: lastValue(`branch.${branch}.merge`),
      pushDefault: lastValue("push.default") || "simple",
      refspecs: rawRefspecs ? rawRefspecs.split("\n") : [],
      pushRemoteRef,
    });
    if (!destination) return null;
    const rawUrls = yield* gitValue(cwd, [
      "remote",
      "get-url",
      "--push",
      "--all",
      remote,
    ]);
    if (!rawUrls) return null;
    const repositories = rawUrls.split("\n").map(parseRemoteOwnerRepo);
    if (repositories.some((repo) => repo === null)) return null;
    const names = repositories.map((repo) => `${repo?.owner}/${repo?.repo}`);
    if (new Set(names.map((name) => name.toLowerCase())).size !== 1)
      return null;
    return {
      repository: names[0] ?? "",
      branch: destination,
    } satisfies PushDestination;
  });
}

export function normalizeGhPr(
  raw: unknown,
  baseRepository: string,
  fetchedAt: number,
): PrFacts | null {
  if (!raw || typeof raw !== "object") return null;
  const p = raw as Record<string, unknown>;
  if (
    typeof p.number !== "number" ||
    typeof p.title !== "string" ||
    typeof p.headRefName !== "string"
  )
    return null;
  if (p.state !== "OPEN" && p.state !== "CLOSED" && p.state !== "MERGED")
    return null;
  const owner = p.headRepositoryOwner as { login?: string } | null;
  const repository = p.headRepository as {
    name?: string;
    nameWithOwner?: string;
  } | null;
  const headRepository =
    typeof repository?.nameWithOwner === "string"
      ? repository.nameWithOwner
      : owner?.login && repository?.name
        ? `${owner.login}/${repository.name}`
        : null;
  const checks = Array.isArray(p.statusCheckRollup)
    ? p.statusCheckRollup.map((check: unknown) => {
        const c =
          check && typeof check === "object"
            ? (check as Record<string, unknown>)
            : {};
        return {
          name:
            typeof c.name === "string"
              ? c.name
              : typeof c.context === "string"
                ? c.context
                : "unknown",
          outcome: checkOutcome(check),
          required: null,
        };
      })
    : null;
  return {
    baseRepository,
    number: p.number,
    id: typeof p.id === "string" ? p.id : "",
    url: typeof p.url === "string" ? p.url : "",
    title: p.title,
    state: p.state,
    isDraft: typeof p.isDraft === "boolean" ? p.isDraft : null,
    headRepository,
    headRefName: p.headRefName,
    headOid: typeof p.headRefOid === "string" ? p.headRefOid : null,
    baseRefName: typeof p.baseRefName === "string" ? p.baseRefName : null,
    reviewDecision: normalizeReviewDecision(p.reviewDecision),
    mergeable: normalizeMergeable(p.mergeable),
    mergeStateStatus:
      typeof p.mergeStateStatus === "string" ? p.mergeStateStatus : null,
    isMergeQueueEnabled: null,
    isQueued: null,
    updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : null,
    checks,
    checksComplete: false,
    fetchedAt,
    lastError: null,
  };
}

/** Keep open choices for deliberate linking without surfacing historical PRs. */
export function defaultBranchCandidates(
  entry: WorkspacePrEntry,
): WorkspacePrEntry {
  if (entry.explicit) return entry;
  const candidates = entry.candidates.filter((pr) => pr.state === "OPEN");
  if (
    !entry.pr &&
    !entry.newerOpenPr &&
    candidates.length === entry.candidates.length
  )
    return entry;
  return { ...entry, pr: null, newerOpenPr: null, candidates };
}

/** An Explicit PR Association wins; uncertain heads never associate automatically. */
export function resolveWorkspacePr(
  pool: readonly PrFacts[],
  branch: string,
  destination: PushDestination | null,
  explicit: ExplicitPrAssociation | null,
  fetchedAt: number,
  explicitCandidate: PrFacts | null = null,
): WorkspacePrEntry {
  const sameBranch = pool.filter((pr) => pr.headRefName === branch);
  const matching = destination
    ? pool.filter(
        (pr) =>
          pr.headRefName === destination.branch &&
          pr.headRepository?.toLowerCase() ===
            destination.repository.toLowerCase(),
      )
    : sameBranch;
  const sorted = [...matching].sort((a, b) => {
    const open = Number(b.state === "OPEN") - Number(a.state === "OPEN");
    return open || (b.updatedAt ?? "").localeCompare(a.updatedAt ?? "");
  });
  const selected = explicit
    ? ([...pool, ...(explicitCandidate ? [explicitCandidate] : [])].find(
        (pr) => prIdentity(pr) === prIdentity(explicit),
      ) ?? null)
    : null;
  const newerOpenPr =
    selected?.state !== "OPEN"
      ? (sorted.find(
          (pr) =>
            pr.state === "OPEN" &&
            (!selected || prIdentity(pr) !== prIdentity(selected)),
        )?.number ?? null)
      : null;
  if (explicit)
    return {
      pr: selected,
      candidates: sorted,
      newerOpenPr,
      explicit: true,
      fetchedAt,
      lastError: null,
    };
  if (!destination || sorted.filter((pr) => pr.state === "OPEN").length > 1)
    return {
      pr: null,
      candidates: sorted,
      newerOpenPr: null,
      explicit: false,
      fetchedAt,
      lastError: null,
    };
  return {
    pr: sorted[0] ?? null,
    candidates: sorted,
    newerOpenPr: null,
    explicit: false,
    fetchedAt,
    lastError: null,
  };
}
