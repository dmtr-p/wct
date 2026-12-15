import { Cache, Clock, Effect, Exit, Order, Schema } from "effect";
import { commandError } from "../errors";
import { GITHUB_PR_JSON_FIELDS } from "./github-service";
import { fetchPrDetails } from "./pr-details";
import { normalizeGhPr } from "./pr-discovery";
import { PrFacts } from "./pr-model";
import { execProcess } from "./process";

export const MergeMethod = Schema.Literals(["SQUASH", "REBASE", "MERGE"]);
export type MergeMethod = typeof MergeMethod.Type;
export const MERGE_METHODS: Record<
  MergeMethod,
  { label: string; short: string; explanation: string }
> = {
  SQUASH: {
    label: "Squash and merge",
    short: "Squash",
    explanation: "Combine the changes into one commit.",
  },
  REBASE: {
    label: "Rebase and merge",
    short: "Rebase",
    explanation: "Replay each commit on the target branch.",
  },
  MERGE: {
    label: "Create a merge commit",
    short: "Merge commit",
    explanation: "Keep all commits and join the histories.",
  },
};

export const MergeSnapshot = Schema.Struct({
  pr: PrFacts,
  queueRequired: Schema.NullOr(Schema.Boolean),
  methods: Schema.NullOr(Schema.mutable(Schema.Array(MergeMethod))),
  configurationError: Schema.NullOr(Schema.String),
});
export type MergeSnapshot = typeof MergeSnapshot.Type;

export type MergeEligibility =
  | { route: "direct"; methods: MergeMethod[] }
  | { route: "queue" }
  | { route: "ineligible" }
  | { route: "unavailable"; reason: string };

interface MergeSettings {
  mergeCommitAllowed?: boolean;
  squashMergeAllowed?: boolean;
  rebaseMergeAllowed?: boolean;
  mergeQueue?: { id?: string } | null;
}

function decodeJson(text: string): unknown {
  const response = JSON.parse(text) as { errors?: { message?: string }[] };
  if (response.errors?.length)
    throw new Error(response.errors.map((error) => error.message).join("; "));
  return response;
}

export function fetchMergeSnapshot(
  cwd: string,
  baseRepository: string,
  number: number,
) {
  return Effect.gen(function* () {
    const viewed = yield* execProcess(
      "gh",
      [
        "pr",
        "view",
        String(number),
        "--repo",
        baseRepository,
        "--json",
        GITHUB_PR_JSON_FIELDS,
      ],
      { cwd },
    ).pipe(Effect.timeout("2 minutes"));
    const raw: unknown = yield* Effect.try({
      try: () => decodeJson(viewed.stdout),
      catch: (error) =>
        commandError(
          "pr_error",
          `Unable to read PR #${number}: ${String(error)}`,
          error,
        ),
    });
    const normalized = normalizeGhPr(
      raw,
      baseRepository,
      yield* Clock.currentTimeMillis,
    );
    if (!normalized)
      return yield* commandError(
        "pr_error",
        `PR #${number} is missing required fields`,
      );
    const [detailed] = yield* fetchPrDetails(
      cwd,
      baseRepository,
      [normalized],
      () => false,
    );
    if (!detailed?.checksComplete || !detailed.checks || detailed.lastError)
      return yield* commandError(
        "pr_error",
        detailed?.lastError ?? "Incomplete check data",
      );
    const settings = yield* readMergeConfiguration(mergeTarget(cwd, detailed));
    if (settings.configurationError)
      return yield* commandError("pr_error", settings.configurationError);
    return { pr: detailed, ...settings };
  }).pipe(
    Effect.timeout("10 minutes"),
    Effect.mapError((error) =>
      commandError(
        "pr_error",
        `Couldn't verify PR #${number} or branch rules. Nothing submitted. ${error.message}`,
        error,
      ),
    ),
  );
}

type MergeTarget = Pick<
  PrFacts,
  "baseRepository" | "baseRefName" | "isMergeQueueEnabled"
> & { cwd: string };

function mergeTarget(
  cwd: string,
  { baseRepository, baseRefName, isMergeQueueEnabled }: PrFacts,
): MergeTarget {
  return { cwd, baseRepository, baseRefName, isMergeQueueEnabled };
}

// Menu reads share branch settings, never PR facts. Submission always bypasses this cache.
export const makeMergeMenuLookup = Effect.map(
  Cache.makeWith(readMergeConfiguration, {
    capacity: 64,
    timeToLive: (exit) =>
      Exit.isSuccess(exit) && !exit.value.configurationError ? "1 minute" : 0,
  }),
  (cache) => (cwd: string, pr: PrFacts) =>
    Effect.map(Cache.get(cache, mergeTarget(cwd, pr)), (settings) => ({
      pr,
      ...settings,
    })),
);

function readMergeConfiguration({
  cwd,
  baseRepository,
  baseRefName,
  isMergeQueueEnabled,
}: MergeTarget) {
  return Effect.gen(function* () {
    if (!baseRefName)
      return {
        queueRequired: null,
        methods: null,
        configurationError: "target branch unreadable",
      } satisfies Omit<MergeSnapshot, "pr">;
    const [owner, repo] = baseRepository.split("/");
    if (!owner || !repo)
      return {
        queueRequired: null,
        methods: null,
        configurationError: "base repository unreadable",
      } satisfies Omit<MergeSnapshot, "pr">;
    if (isMergeQueueEnabled)
      return resolveMergeConfiguration(true, undefined, null);
    const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed mergeQueue(branch: ${JSON.stringify(baseRefName)}) { id } } }`;
    const configuration = yield* Effect.catch(
      execProcess("gh", ["api", "graphql", "-f", `query=${query}`], {
        cwd,
      }).pipe(
        Effect.timeout("2 minutes"),
        Effect.flatMap((result) =>
          Effect.try({
            try: () =>
              decodeJson(result.stdout) as {
                data?: {
                  repository?: MergeSettings;
                };
              },
            catch: (error) => commandError("pr_error", String(error), error),
          }),
        ),
      ),
      (error) =>
        error._tag === "TimeoutError"
          ? Effect.fail(
              commandError(
                "pr_error",
                "Merge configuration read timed out",
                error,
              ),
            )
          : Effect.succeed(null),
    );
    const settings = configuration?.data?.repository;
    if (settings?.mergeQueue)
      return resolveMergeConfiguration(null, settings, null);
    const path = `repos/${owner}/${repo}/rules/branches/${encodeURIComponent(baseRefName)}`;
    const rules = yield* Effect.catch(
      execProcess("gh", ["api", path, "--paginate", "--jq", ".[].type"], {
        cwd,
      }).pipe(
        Effect.timeout("2 minutes"),
        Effect.map((result) =>
          result.stdout.trim().split("\n").filter(Boolean),
        ),
      ),
      (error) =>
        error._tag === "TimeoutError"
          ? Effect.fail(
              commandError(
                "pr_error",
                "Merge configuration read timed out",
                error,
              ),
            )
          : Effect.succeed(null),
    );
    return resolveMergeConfiguration(isMergeQueueEnabled, settings, rules);
  });
}

export function resolveMergeConfiguration(
  queueEnabled: boolean | null,
  settings: MergeSettings | undefined,
  rules: string[] | null,
): Omit<MergeSnapshot, "pr"> {
  // Any positive read-access signal establishes the queue route. A queue
  // submission does not need direct-merge methods or the other two reads.
  if (
    queueEnabled === true ||
    settings?.mergeQueue != null ||
    rules?.includes("merge_queue")
  )
    return { queueRequired: true, methods: null, configurationError: null };
  if (
    !settings ||
    settings.mergeQueue === undefined ||
    rules === null ||
    queueEnabled === null
  )
    return {
      queueRequired: null,
      methods: null,
      configurationError: "queue settings unreadable",
    };
  if (
    typeof settings.mergeCommitAllowed !== "boolean" ||
    typeof settings.squashMergeAllowed !== "boolean" ||
    typeof settings.rebaseMergeAllowed !== "boolean"
  )
    return {
      queueRequired: false,
      methods: null,
      configurationError: "merge methods unreadable",
    };
  const methods: MergeMethod[] = [];
  if (settings.squashMergeAllowed) methods.push("SQUASH");
  if (settings.rebaseMergeAllowed) methods.push("REBASE");
  if (settings.mergeCommitAllowed) methods.push("MERGE");
  return { queueRequired: false, methods, configurationError: null };
}

export function mergeBlocker(pr: PrFacts): string | null {
  if (pr.state !== "OPEN") return pr.state.toLowerCase();
  if (pr.isDraft) return "draft";
  if (pr.isQueued) return "already queued";
  if (pr.lastError !== null || !pr.checksComplete || pr.checks === null)
    return "stale or incomplete data";
  if (pr.reviewDecision === "CHANGES_REQUESTED") return "changes requested";
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY")
    return "conflicts";
  if (pr.reviewDecision === "REVIEW_REQUIRED") return "review required";
  if (pr.mergeStateStatus === "BEHIND") return "behind base";
  const check = pr.checks.find((c) => c.required && c.outcome !== "passed");
  if (check) return `required check ${check.outcome} · ${check.name}`;
  if (
    pr.isDraft !== false ||
    !pr.id ||
    !pr.headOid ||
    pr.mergeable !== "MERGEABLE"
  )
    return "mergeability unknown";
  if (
    pr.mergeStateStatus !== "CLEAN" &&
    pr.mergeStateStatus !== "UNSTABLE" &&
    pr.mergeStateStatus !== "HAS_HOOKS"
  )
    return pr.mergeStateStatus === "BLOCKED"
      ? "blocked by GitHub"
      : "merge status unknown";
  return null;
}

export function mergeEligibility(snapshot: MergeSnapshot): MergeEligibility {
  if (snapshot.configurationError || snapshot.queueRequired === null)
    return {
      route: "unavailable",
      reason: snapshot.configurationError ?? "queue settings unreadable",
    };
  if (mergeBlocker(snapshot.pr)) return { route: "ineligible" };
  if (snapshot.queueRequired) return { route: "queue" };
  if (!snapshot.methods?.length)
    return { route: "unavailable", reason: "merge methods unavailable" };
  return { route: "direct", methods: snapshot.methods };
}

// Independent jobs can share a name and arrive in either order across reads.
const checkOrder = Order.Tuple([
  Order.String,
  Order.mapInput(Order.Number, (required: boolean | null) =>
    required === null ? -1 : Number(required),
  ),
  Order.String,
]);

export function mergeSnapshotFingerprint(snapshot: MergeSnapshot): string {
  const p = snapshot.pr;
  return JSON.stringify({
    baseRepository: p.baseRepository,
    number: p.number,
    id: p.id,
    state: p.state,
    draft: p.isDraft,
    headOid: p.headOid,
    baseRefName: p.baseRefName,
    reviewDecision: p.reviewDecision,
    mergeable: p.mergeable,
    mergeStateStatus:
      mergeBlocker(p) === null ? "eligible" : p.mergeStateStatus,
    queued: p.isQueued,
    checksComplete: p.checksComplete,
    checks: p.checks
      // Optional jobs can finish while the menu is open. Keep failures and
      // unknown requirements visible to the confirmation comparison.
      ?.map(
        (check) =>
          [
            check.name,
            check.required,
            check.required === false &&
            (check.outcome === "pending" || check.outcome === "passed")
              ? "optional"
              : check.outcome,
          ] as const,
      )
      .sort(checkOrder),
    queueRequired: snapshot.queueRequired,
    methods: snapshot.methods?.slice().sort(),
  });
}

export function validateSubmission(
  confirmed: MergeSnapshot,
  current: MergeSnapshot,
  method?: MergeMethod,
): "direct" | "queue" {
  if (mergeSnapshotFingerprint(current) !== mergeSnapshotFingerprint(confirmed))
    throw new Error(
      "PR eligibility or routing changed; refresh and confirm again",
    );
  const eligible = mergeEligibility(current);
  if (eligible.route !== (confirmed.queueRequired ? "queue" : "direct"))
    throw new Error("PR is no longer eligible; refresh and confirm again");
  if (
    eligible.route === "direct" &&
    (!method || !eligible.methods.includes(method))
  )
    throw new Error("Selected merge method is no longer available");
  return eligible.route;
}

export function buildPrMutation(
  pr: PrFacts,
  route: "direct" | "queue",
  method?: MergeMethod,
): string {
  if (!pr.id || !pr.headOid)
    throw new Error("PR identity or head SHA is missing");
  const input = `pullRequestId: ${JSON.stringify(pr.id)}, expectedHeadOid: ${JSON.stringify(pr.headOid)}`;
  if (route === "queue")
    return `mutation { enqueuePullRequest(input: { ${input} }) { mergeQueueEntry { id state } } }`;
  if (!method || !MERGE_METHODS[method])
    throw new Error("Select an enabled merge method");
  return `mutation { mergePullRequest(input: { ${input}, mergeMethod: ${method} }) { pullRequest { merged state } } }`;
}

export function submitPrMerge(
  cwd: string,
  confirmed: MergeSnapshot,
  method?: MergeMethod,
  report?: (phase: "changed" | "verified", current: MergeSnapshot) => void,
) {
  return Effect.gen(function* () {
    const current = yield* fetchMergeSnapshot(
      cwd,
      confirmed.pr.baseRepository,
      confirmed.pr.number,
    );
    const route = yield* Effect.try({
      try: () => validateSubmission(confirmed, current, method),
      catch: (error) =>
        commandError(
          "pr_error",
          error instanceof Error ? error.message : String(error),
          error,
        ),
    }).pipe(
      Effect.tapError(() => Effect.sync(() => report?.("changed", current))),
    );
    report?.("verified", current);
    const pr = current.pr;
    const query = buildPrMutation(pr, route, method);
    const response = yield* execProcess(
      "gh",
      ["api", "graphql", "-f", `query=${query}`],
      { cwd },
    );
    const data = yield* Effect.try({
      try: () =>
        decodeJson(response.stdout) as {
          data?: {
            enqueuePullRequest?: { mergeQueueEntry?: { id?: string } };
            mergePullRequest?: { pullRequest?: { merged?: boolean } };
          };
        },
      catch: (error) => commandError("pr_error", String(error), error),
    });
    if (route === "queue" && data.data?.enqueuePullRequest?.mergeQueueEntry?.id)
      return "queued" as const;
    if (
      route === "direct" &&
      data.data?.mergePullRequest?.pullRequest?.merged === true
    )
      return "merged" as const;
    return yield* commandError(
      "pr_error",
      "GitHub did not report a merged or queued result",
    );
  });
}
