import type { ClearPrTarget } from "../services/pr-cache-service";
import {
  MERGE_METHODS,
  mergeBlocker,
  mergeEligibility,
  type MergeMethod,
  type MergeSnapshot,
} from "../services/pr-merge-service";
import type { PrFacts } from "../services/pr-model";
import { candidatePrLabel } from "./pr-status";

interface WorkspaceTarget {
  repoPath: string;
  branch: string;
  candidates: PrFacts[];
  explicit: boolean;
  clearTarget?: ClearPrTarget;
}

export type PrActionTarget = WorkspaceTarget &
  (
    | { kind: "pr"; pr: PrFacts }
    | { kind: "candidate"; pr: PrFacts }
    | { kind: "group" }
  );
export type AssociatedTarget = Extract<PrActionTarget, { kind: "pr" }>;

type MergeCheck =
  | { status: "refreshing" }
  | { status: "blocked"; reason: string }
  | { status: "ready"; snapshot: MergeSnapshot }
  | { status: "error"; reason: string };

export interface PrMenuOption {
  id: string;
  label: string;
  compactLabel?: string;
  stackedLabels?: string[];
  disabled?: boolean;
}

type MergeChoice =
  | { route: "direct"; snapshot: MergeSnapshot; method: MergeMethod }
  | { route: "queue"; snapshot: MergeSnapshot };

export type PrMenuState =
  | ({ screen: "actions"; notice?: string } & (
      | { target: AssociatedTarget; mergeCheck: MergeCheck }
      | { target: Exclude<PrActionTarget, AssociatedTarget> }
    ))
  | { screen: "choose"; target: PrActionTarget }
  | ({ screen: "confirm"; target: AssociatedTarget } & MergeChoice)
  | {
      screen: "submitting";
      target: AssociatedTarget;
      route: "direct" | "queue";
      phase: "verifying" | "merging" | "queueing";
    };

export function prMenuTitle(menu: PrMenuState | null): string {
  switch (menu?.screen) {
    case "choose":
      return "Choose PR";
    case "confirm":
      return menu.route === "queue"
        ? "Review queue submission"
        : "Review merge";
    case undefined:
    case "actions":
    case "submitting":
      return "PR actions";
  }
}

export function prMenuOptions(menu: PrMenuState | null): PrMenuOption[] {
  if (!menu) return [];
  const { target } = menu;
  switch (menu.screen) {
    case "choose":
      return target.candidates.map((candidate) => ({
        id: `use:${candidate.number}`,
        label: candidatePrLabel(candidate),
      }));
    case "submitting": {
      const label =
        menu.phase === "verifying"
          ? "Verifying PR and branch rules…"
          : menu.phase === "queueing"
            ? "Adding to merge queue…"
            : "Merging…";
      return [
        {
          id: "submitting",
          label: `#${menu.target.pr.number} · ${label}`,
          disabled: true,
        },
      ];
    }
    case "confirm": {
      const { pr, methods } = menu.snapshot;
      const queue = menu.route === "queue";
      const requested = pr.reviews?.requests.length;
      return [
        { id: "summary", label: `#${pr.number} ${pr.title}`, disabled: true },
        {
          id: "target",
          label: `${pr.headRefName} → ${pr.baseRefName ?? "?"}`,
          stackedLabels: [pr.headRefName, `→ ${pr.baseRefName ?? "?"}`],
          disabled: true,
        },
        {
          id: "head",
          label: `Commit ${pr.headOid?.slice(0, 7)}`,
          disabled: true,
        },
        ...(requested
          ? [
              {
                id: "requests",
                label: pr.reviewDetailsUnavailable
                  ? "Reviewers requested changes (cached)"
                  : "Reviewers requested changes",
                disabled: true,
              },
            ]
          : []),
        ...(!queue && methods && methods.length > 1
          ? methods.map((method) => ({
              id: `method:${method}`,
              label: `${method === menu.method ? "●" : "○"} ${MERGE_METHODS[method].short}`,
            }))
          : []),
        {
          id: "description",
          label: queue
            ? "GitHub controls the merge method and timing."
            : MERGE_METHODS[menu.method].explanation,
          disabled: true,
        },
        ...(!queue && methods && methods.length > 1
          ? [{ id: "hint", label: "← →  Change method", disabled: true }]
          : []),
        { id: "cancel", label: "esc: Back" },
        {
          id: "confirm",
          label: `y: ${queue ? "Add to merge queue" : MERGE_METHODS[menu.method].label}`,
          compactLabel: `y: ${queue ? "Queue" : MERGE_METHODS[menu.method].short}`,
        },
      ];
    }
    case "actions": {
      const options: PrMenuOption[] = [
        ...((target.kind === "group" && target.candidates.length > 0) ||
        (target.kind !== "group" && target.explicit)
          ? [
              {
                id: "choose",
                label: target.explicit ? "Change PR…" : "Choose PR…",
              },
            ]
          : []),
        ...(target.kind === "candidate"
          ? [
              {
                id: "use",
                label: `Use #${target.pr.number} for this Workspace`,
              },
            ]
          : []),
        ...(target.kind !== "group"
          ? [{ id: "open", label: "Open in GitHub" }]
          : []),
        { id: "refresh", label: "Refresh" },
        ...(target.explicit
          ? [{ id: "clear", label: "Clear association" }]
          : []),
      ];
      if ("mergeCheck" in menu) {
        const check = menu.mergeCheck;
        switch (check.status) {
          case "refreshing":
            options.push({
              id: "refreshing",
              label: "Checking merge rules…",
              disabled: true,
            });
            break;
          case "blocked":
            options.push({
              id: "blocked",
              label: `Merge: ${check.reason}`,
              disabled: true,
            });
            break;
          case "error":
            options.push({
              id: "unavailable",
              label: `Merge unavailable: ${check.reason}`,
              disabled: true,
            });
            break;
          case "ready": {
            const eligibility = mergeEligibility(check.snapshot);
            if (eligibility.route === "direct")
              options.push({ id: "merge", label: "Review merge…" });
            else if (eligibility.route === "queue")
              options.push({ id: "queue", label: "Review queue submission…" });
            else if (eligibility.route === "ineligible")
              options.push({
                id: "blocked",
                label: `Merge: ${mergeBlocker(check.snapshot.pr)}`,
                disabled: true,
              });
            else if (eligibility.route === "unavailable")
              options.push({
                id: "unavailable",
                label: `Merge unavailable: ${eligibility.reason}`,
                disabled: true,
              });
            break;
          }
        }
      }
      if (menu.notice)
        options.push({ id: "notice", label: menu.notice, disabled: true });
      return options;
    }
  }
}
