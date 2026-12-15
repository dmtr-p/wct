import { mergeBlocker } from "../services/pr-merge-service";
import { countChecks, type PrFacts } from "../services/pr-model";
import { displayWidth, graphemeWidths } from "./utils/display-width";
import { replaceTerminalControls, terminalSingleLine } from "./utils/truncate";

export const PR_COLORS = {
  green: "#40a02b",
  red: "#d20f39",
  yellow: "#df8e1d",
  mauve: "#8839ef",
  muted: "#6c6f85",
} as const;

export type PrTone = keyof typeof PR_COLORS;

export type PrPrimaryStatus =
  | "merged"
  | "closed"
  | "draft"
  | "conflicts"
  | "queued"
  | "behind"
  | "waiting"
  | "blocked"
  | "ready"
  | "checking…"
  | "unknown"
  | "stale";

interface PrDetail {
  key: string;
  text: string;
  tone?: PrTone;
  url?: string;
}

interface Signal {
  text: string;
  tone: PrTone;
  compact?: string;
}

export interface PrPresentation {
  primary: PrPrimaryStatus;
  tone: PrTone;
  review: (Signal & { short: string; mini: string }) | null;
  checks: Signal[];
  details: PrDetail[];
  stale: boolean;
}

export function candidatePrLabel(pr: PrFacts): string {
  return `#${pr.number} ${pr.title} · ${pr.headRepository ?? "unknown head"} · ${pr.state.toLowerCase()}`;
}

function mergeStatus(pr: PrFacts, stale: boolean): [PrPrimaryStatus, PrTone] {
  if (pr.state === "MERGED") return ["merged", "mauve"];
  if (pr.state === "CLOSED") return ["closed", "muted"];
  if (stale) return ["stale", "muted"];
  if (pr.isDraft) return ["draft", "muted"];
  if (pr.isQueued) return ["queued", "yellow"];
  if (pr.mergeable === "CONFLICTING" || pr.mergeStateStatus === "DIRTY")
    return ["conflicts", "red"];
  if (pr.mergeStateStatus === "BEHIND") return ["behind", "yellow"];
  if (
    pr.reviewDecision === "CHANGES_REQUESTED" ||
    pr.checks?.some(
      (c) => c.required && c.outcome !== "passed" && c.outcome !== "pending",
    )
  )
    return ["blocked", "red"];
  if (
    pr.reviewDecision === "REVIEW_REQUIRED" ||
    pr.checks?.some((c) => c.required && c.outcome === "pending")
  )
    return ["waiting", "yellow"];
  if (pr.mergeStateStatus === "BLOCKED") return ["blocked", "red"];
  if (pr.mergeable === "UNKNOWN") return ["checking…", "yellow"];
  if (mergeBlocker(pr)) return ["unknown", "muted"];
  return ["ready", "green"];
}

function reviewSignal(pr: PrFacts): PrPresentation["review"] {
  if (pr.state !== "OPEN") return null;
  const count = pr.reviews?.requests.length;
  if (pr.reviewDecision === "CHANGES_REQUESTED" || count) {
    const suffix = count ? ` (${count}${pr.reviews?.more ? "+" : ""})` : "";
    return {
      text: "changes requested" + suffix,
      short: "changes req." + suffix,
      mini: "changes!",
      tone: pr.reviewDecision === "CHANGES_REQUESTED" ? "red" : "yellow",
    };
  }
  if (pr.reviewDecision === "REVIEW_REQUIRED")
    return {
      text: "review required",
      short: "needs review",
      mini: "review?",
      tone: "yellow",
    };
  if (pr.reviewDecision === "APPROVED")
    return { text: "approved", short: "approved", mini: "ok", tone: "green" };
  return { text: "review —", short: "review —", mini: "—", tone: "muted" };
}

function checkSignals(pr: PrFacts): Signal[] {
  if (pr.state !== "OPEN") return [];
  if (!pr.checksComplete || !pr.checks)
    return [{ text: "checks ?", compact: "?", tone: "muted" }];
  if (!pr.checks.length) return [{ text: "none", tone: "muted" }];
  const counts = countChecks(pr.checks);
  const result: Signal[] = [];
  if (counts.passed) result.push({ text: `✓${counts.passed}`, tone: "green" });
  if (counts.failed) {
    const optional = pr.checks.every(
      (c) => c.outcome !== "failed" || c.required === false,
    );
    result.push({
      text: `✗${counts.failed}${optional ? " opt" : ""}`,
      tone: optional ? "yellow" : "red",
      compact: optional ? `✗${counts.failed}*` : undefined,
    });
  }
  if (counts.pending)
    result.push({ text: `◌${counts.pending}`, tone: "yellow" });
  if (counts.cancelled)
    result.push({ text: `⊘${counts.cancelled}`, tone: "muted" });
  if (counts.unknown)
    result.push({ text: `?${counts.unknown}`, tone: "muted" });
  return result;
}

export function derivePrPresentation(pr: PrFacts): PrPresentation {
  const stale = pr.lastError !== null || !pr.checksComplete;
  const [primary, tone] = mergeStatus(pr, stale);
  const details: PrDetail[] = [
    { key: "title", text: replaceTerminalControls(pr.title) },
  ];
  if (stale) {
    const updated = pr.fetchedAt
      ? new Date(pr.fetchedAt).toLocaleString()
      : "unknown";
    details.push({
      key: "updated",
      text: `Updated: ${updated} — ${terminalSingleLine(pr.lastError ?? "incomplete data")}`,
    });
  }
  if (pr.state === "OPEN") {
    const { reviews, threads } = pr;
    if (pr.reviewDetailsUnavailable)
      details.push({
        key: "review-status",
        text:
          reviews || threads
            ? "Review details may be outdated"
            : "Review details unavailable",
        tone: "yellow",
      });
    for (const [i, { login, excerpt, url }] of (
      reviews?.requests ?? []
    ).entries()) {
      const link = url.startsWith(pr.url + "#pullrequestreview-")
        ? url
        : undefined;
      details.push({
        key: `request:${link || i}`,
        text: terminalSingleLine(
          `@${login} · ${excerpt || "View review on GitHub"}`,
        ),
        tone: pr.reviewDecision === "CHANGES_REQUESTED" ? "red" : "yellow",
        url: link,
      });
    }
    const summary: string[] = [];
    if (
      reviews?.approvals &&
      (reviews.approvals > 1 ||
        reviews.requests.length ||
        pr.reviewDecision !== "APPROVED")
    )
      summary.push(
        `${reviews.approvals}${reviews.more ? "+" : ""} approval${reviews.approvals === 1 && !reviews.more ? "" : "s"}`,
      );
    if (reviews?.more) summary.push("more reviews on GitHub");
    if (threads?.unresolved)
      summary.push(
        `${threads.unresolved}${threads.more ? "+" : ""} unresolved thread${threads.unresolved === 1 && !threads.more ? "" : "s"}`,
      );
    else if (threads?.more) summary.push("more threads on GitHub");
    if (summary.length)
      details.push({ key: "discussion", text: summary.join(" · ") });
    if (pr.checksComplete)
      for (const [i, check] of (pr.checks ?? []).entries()) {
        if (check.outcome === "passed") continue;
        const required =
          check.required === true
            ? "required"
            : check.required === false
              ? "optional"
              : "requirement unknown";
        details.push({
          key: `check:${check.id ?? `index:${i}`}`,
          text: terminalSingleLine(
            `${check.outcome} · ${required} · ${check.name}`,
          ),
          tone:
            check.outcome === "failed" && check.required !== false
              ? "red"
              : "yellow",
        });
      }
    if (details.length === 1)
      details.push({
        key: "target",
        text: terminalSingleLine(
          `${pr.headRefName} → ${pr.baseRefName ?? "?"} · ${pr.headOid?.slice(0, 7) ?? "?"}`,
        ),
      });
  }
  return {
    primary,
    tone,
    review: reviewSignal(pr),
    checks: checkSignals(pr),
    details,
    stale,
  };
}

export type PrTextSegment = {
  text: string;
  kind: "plain" | "number" | "status" | "review" | "checks" | "stale";
  tone?: PrTone;
};

function truncateSegments(
  segments: PrTextSegment[],
  width: number,
): PrTextSegment[] {
  if (width <= 0) return [];
  const result: PrTextSegment[] = [];
  let remaining = width - 1;
  for (const segment of segments) {
    let text = "";
    for (const [grapheme, graphemeWidth] of graphemeWidths(segment.text)) {
      if (graphemeWidth > remaining) break;
      text += grapheme;
      remaining -= graphemeWidth;
    }
    if (text) result.push({ ...segment, text });
    if (text !== segment.text || remaining === 0) break;
  }
  result.push({ text: "…", kind: "plain" });
  return result;
}

export function prColumns(width: number) {
  return width >= 65
    ? { merge: 15, review: 27, checks: 52 }
    : width >= 46
      ? { merge: 12, review: 22, checks: 39 }
      : null;
}

export function compactPrSegments(
  number: number,
  presentation: PrPresentation,
  width: number,
  expanded = false,
): PrTextSegment[] {
  const columns = prColumns(width);
  let row = layoutPrSegments(number, presentation, width, expanded, columns);
  if (columns && row.used > width)
    row = layoutPrSegments(number, presentation, width, expanded, null);
  return row.used <= width ? row.parts : truncateSegments(row.parts, width);
}

function layoutPrSegments(
  number: number,
  presentation: PrPresentation,
  width: number,
  expanded: boolean,
  columns: ReturnType<typeof prColumns>,
) {
  const { primary, stale, review, checks } = presentation;
  const num = number > 0 ? `#${number}` : "#?";
  const arrow = expanded ? "▾ " : "▸ ";
  const parts: PrTextSegment[] = [];
  let used = 0;
  const push = (part: PrTextSegment) => {
    parts.push(part);
    used += displayWidth(part.text);
  };
  const space = (start?: number) =>
    push({ kind: "plain", text: " ".repeat(Math.max(1, (start ?? 0) - used)) });
  if (width >= 34)
    push({ kind: "plain", text: (columns ? "     " : "  ") + arrow });
  push({ kind: "number", text: num });
  space(columns?.merge);
  const status = stale && primary !== "stale" ? primary + " · stale" : primary;
  push({
    kind: stale ? "stale" : "status",
    text: stale && used + displayWidth(status) > width ? "stale" : status,
    tone: presentation.tone,
  });
  if (review) {
    space(columns?.review);
    const compactChecks = checks.map((c) => c.compact ?? c.text).join(" ");
    const room = Math.min(
      columns ? columns.checks - used - 1 : width,
      width - used - 1 - displayWidth(compactChecks),
    );
    const label =
      room >= displayWidth(review.text)
        ? review.text
        : room >= displayWidth(review.short)
          ? review.short
          : room >= displayWidth(review.mini) || review.tone !== "red"
            ? review.mini
            : "chg!";
    push({ kind: "review", text: label, tone: review.tone });
    const full = checks.map((c) => c.text).join(" ");
    const start = Math.max(used + 1, columns?.checks ?? 0);
    const compact = start + displayWidth(full) > width;
    space(start + displayWidth(compactChecks) <= width ? start : undefined);
    for (const [index, c] of checks.entries()) {
      if (index) space();
      push({
        kind: "checks",
        text: compact ? (c.compact ?? c.text) : c.text,
        tone: c.tone,
      });
    }
  }
  return { parts, used };
}
