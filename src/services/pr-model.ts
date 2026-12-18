import { Schema } from "effect";
import { prIdentity } from "./identities";

export { prIdentity };

export const PrLifecycle = Schema.Literals(["OPEN", "MERGED", "CLOSED"]);
export type PrLifecycle = typeof PrLifecycle.Type;
export const CheckOutcome = Schema.Literals([
  "passed",
  "failed",
  "pending",
  "cancelled",
  "unknown",
]);
export type CheckOutcome = typeof CheckOutcome.Type;

export const PrCheck = Schema.Struct({
  id: Schema.optional(Schema.String),
  name: Schema.String,
  outcome: CheckOutcome,
  required: Schema.NullOr(Schema.Boolean),
});
export type PrCheck = typeof PrCheck.Type;

const ReviewSummary = Schema.Struct({
  requests: Schema.Array(
    Schema.Struct({
      login: Schema.String,
      excerpt: Schema.String,
      url: Schema.String,
    }),
  ),
  approvals: Schema.Int,
  more: Schema.Boolean,
});
const ThreadSummary = Schema.Struct({
  unresolved: Schema.Int,
  more: Schema.Boolean,
});
const isReviewSummary = Schema.is(ReviewSummary);
const isThreadSummary = Schema.is(ThreadSummary);

export const PrFacts = Schema.Struct({
  baseRepository: Schema.String,
  number: Schema.Finite,
  id: Schema.String,
  url: Schema.String,
  title: Schema.String,
  state: PrLifecycle,
  isDraft: Schema.NullOr(Schema.Boolean),
  headRepository: Schema.NullOr(Schema.String),
  headRefName: Schema.String,
  headOid: Schema.NullOr(Schema.String),
  baseRefName: Schema.NullOr(Schema.String),
  reviews: Schema.optional(ReviewSummary),
  threads: Schema.optional(ThreadSummary),
  reviewDetailsUnavailable: Schema.optional(Schema.Boolean),
  reviewDecision: Schema.NullOr(
    Schema.Literals(["APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]),
  ),
  mergeable: Schema.NullOr(
    Schema.Literals(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  ),
  mergeStateStatus: Schema.NullOr(Schema.String),
  isMergeQueueEnabled: Schema.NullOr(Schema.Boolean),
  isQueued: Schema.NullOr(Schema.Boolean),
  updatedAt: Schema.NullOr(Schema.String),
  checks: Schema.NullOr(Schema.mutable(Schema.Array(PrCheck))),
  checksComplete: Schema.Boolean,
  fetchedAt: Schema.Finite,
  lastError: Schema.NullOr(Schema.String),
});
export type PrFacts = typeof PrFacts.Type;

export function samePrRevision(a: PrFacts, b: PrFacts): boolean {
  return (
    prIdentity(a) === prIdentity(b) &&
    a.state === b.state &&
    a.headOid !== null &&
    a.headOid === b.headOid
  );
}

export function retainReviewDetails(
  fresh: PrFacts,
  previous: PrFacts,
): PrFacts {
  if (
    !samePrRevision(fresh, previous) ||
    fresh.reviewDecision !== previous.reviewDecision
  )
    return fresh;
  return {
    ...fresh,
    reviews: fresh.reviews ?? previous.reviews,
    threads: fresh.threads ?? previous.threads,
    reviewDetailsUnavailable:
      fresh.reviewDetailsUnavailable ??
      (!fresh.reviews && !fresh.threads
        ? previous.reviewDetailsUnavailable
        : undefined),
  };
}

export function normalizeReviewDecision(
  value: unknown,
): PrFacts["reviewDecision"] {
  return value === "APPROVED" ||
    value === "CHANGES_REQUESTED" ||
    value === "REVIEW_REQUIRED"
    ? value
    : null;
}

export function normalizeMergeable(value: unknown): PrFacts["mergeable"] {
  return value === "MERGEABLE" || value === "CONFLICTING" || value === "UNKNOWN"
    ? value
    : null;
}

export const OpenPrChoice = Schema.Struct({
  baseRepository: Schema.optional(Schema.String),
  number: PrFacts.fields.number,
  title: PrFacts.fields.title,
  state: PrFacts.fields.state,
  headRefName: PrFacts.fields.headRefName,
});
export type OpenPrChoice = typeof OpenPrChoice.Type;
const isPrChoice = Schema.is(OpenPrChoice);

export function isOpenPrChoice(
  value: unknown,
): value is OpenPrChoice & { state: "OPEN" } {
  return isPrChoice(value) && value.state === "OPEN";
}

export interface CheckCounts {
  passed: number;
  failed: number;
  pending: number;
  cancelled: number;
  unknown: number;
}

export function checkOutcome(raw: unknown): CheckOutcome {
  if (!raw || typeof raw !== "object") return "unknown";
  const check = raw as Record<string, unknown>;
  const state =
    typeof check.state === "string"
      ? check.state
      : check.status === "COMPLETED"
        ? check.conclusion
        : check.status;
  if (
    state === "FAILURE" ||
    state === "TIMED_OUT" ||
    state === "STARTUP_FAILURE"
  )
    return "failed";
  if (
    state === "IN_PROGRESS" ||
    state === "QUEUED" ||
    state === "PENDING" ||
    state === "ACTION_REQUIRED" ||
    state === "WAITING" ||
    state === "REQUESTED"
  )
    return "pending";
  if (state === "CANCELLED") return "cancelled";
  if (
    state === "SUCCESS" ||
    state === "SKIPPED" ||
    state === "NEUTRAL" ||
    state === "EXPECTED"
  )
    return "passed";
  return "unknown";
}

export function countChecks(checks: readonly PrCheck[]): CheckCounts {
  const counts: CheckCounts = {
    passed: 0,
    failed: 0,
    pending: 0,
    cancelled: 0,
    unknown: 0,
  };
  for (const check of checks) counts[check.outcome]++;
  return counts;
}

export function checkSummary(
  checks: readonly PrCheck[] | null,
  complete: boolean,
): "success" | "failure" | "pending" | "unknown" | null {
  if (!checks || !complete) return "unknown";
  if (checks.length === 0) return null;
  const counts = countChecks(checks);
  if (counts.failed) return "failure";
  if (counts.pending) return "pending";
  if (counts.cancelled || counts.unknown) return "unknown";
  return "success";
}

/** Cache hydration never turns omitted fields into success or readiness. */
export function hydratePrFacts(value: unknown): PrFacts | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const p = value as Record<string, unknown>;
  if (
    typeof p.baseRepository !== "string" ||
    typeof p.number !== "number" ||
    typeof p.title !== "string" ||
    typeof p.headRefName !== "string"
  )
    return null;
  if (p.state !== "OPEN" && p.state !== "MERGED" && p.state !== "CLOSED")
    return null;
  let checksComplete = p.checksComplete === true && Array.isArray(p.checks);
  const checks: PrCheck[] | null = Array.isArray(p.checks)
    ? p.checks.map((value: unknown): PrCheck => {
        const check =
          value && typeof value === "object" && !Array.isArray(value)
            ? (value as Record<string, unknown>)
            : {};
        const outcome =
          check.outcome === "passed" ||
          check.outcome === "failed" ||
          check.outcome === "pending" ||
          check.outcome === "cancelled" ||
          check.outcome === "unknown"
            ? check.outcome
            : "unknown";
        if (
          typeof check.name !== "string" ||
          check.outcome !== outcome ||
          (check.required !== null && typeof check.required !== "boolean")
        )
          checksComplete = false;
        return {
          ...(typeof check.id === "string" && check.id ? { id: check.id } : {}),
          name: typeof check.name === "string" ? check.name : "unknown",
          outcome,
          required: typeof check.required === "boolean" ? check.required : null,
        };
      })
    : null;
  return {
    baseRepository: p.baseRepository,
    number: p.number,
    id: typeof p.id === "string" ? p.id : "",
    url: typeof p.url === "string" ? p.url : "",
    title: p.title,
    state: p.state,
    isDraft: typeof p.isDraft === "boolean" ? p.isDraft : null,
    headRepository:
      typeof p.headRepository === "string" ? p.headRepository : null,
    headRefName: p.headRefName,
    headOid: typeof p.headOid === "string" ? p.headOid : null,
    baseRefName: typeof p.baseRefName === "string" ? p.baseRefName : null,
    reviewDecision: normalizeReviewDecision(p.reviewDecision),
    ...(isReviewSummary(p.reviews) ? { reviews: p.reviews } : {}),
    ...(isThreadSummary(p.threads) ? { threads: p.threads } : {}),
    ...(p.reviewDetailsUnavailable === true
      ? { reviewDetailsUnavailable: true }
      : {}),
    mergeable: normalizeMergeable(p.mergeable),
    mergeStateStatus:
      typeof p.mergeStateStatus === "string" ? p.mergeStateStatus : null,
    isMergeQueueEnabled:
      typeof p.isMergeQueueEnabled === "boolean" ? p.isMergeQueueEnabled : null,
    isQueued: typeof p.isQueued === "boolean" ? p.isQueued : null,
    updatedAt: typeof p.updatedAt === "string" ? p.updatedAt : null,
    checks,
    checksComplete,
    fetchedAt: typeof p.fetchedAt === "number" ? p.fetchedAt : 0,
    lastError: typeof p.lastError === "string" ? p.lastError : null,
  };
}
