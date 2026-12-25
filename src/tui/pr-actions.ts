import type { RegistrationId } from "../services/identities";
import type { ClearPrTarget } from "../services/pr-cache-service";
import {
  MERGE_METHODS,
  mergeBlocker,
  mergeEligibility,
  type MergeMethod,
  type MergeSnapshot,
} from "../services/pr-merge-service";
import { type PrFacts, prIdentity } from "../services/pr-model";
import { candidatePrLabel } from "./pr-status";

interface WorkspaceTarget {
  registrationId: RegistrationId;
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
  | { status: "checking" }
  | { status: "blocked"; reason: string }
  | { status: "ready"; snapshot: MergeSnapshot }
  | { status: "error"; reason: string };

export interface PrMenuOption {
  id: string;
  label: string;
  compactLabel?: string;
  stackedLabels?: string[];
  disabled?: boolean;
  /** Show a spinner in place of the selection marker. */
  progress?: boolean;
}

type MergeChoice =
  | { route: "direct"; snapshot: MergeSnapshot; method: MergeMethod }
  | { route: "queue"; snapshot: MergeSnapshot };

export type PrMenuState =
  | ({ screen: "actions"; notice?: string; refreshing?: undefined } & (
      | { target: AssociatedTarget; mergeCheck: MergeCheck }
      | {
          target: Exclude<PrActionTarget, AssociatedTarget>;
          mergeCheck?: undefined;
        }
    ))
  | {
      screen: "actions";
      target: PrActionTarget;
      refreshing: true;
      mergeCheck?: undefined;
      notice?: undefined;
    }
  | { screen: "choose"; target: PrActionTarget }
  | ({ screen: "confirm"; target: AssociatedTarget } & MergeChoice)
  | {
      screen: "submitting";
      target: AssociatedTarget;
      route: "direct" | "queue";
      phase: "verifying" | "submitting";
    };

export function prMenuTitle(menu: PrMenuState): string {
  switch (menu.screen) {
    case "choose":
      return "Choose PR";
    case "confirm":
      return menu.route === "queue" ? "Add to merge queue" : "Merge PR";
    case "actions":
    case "submitting":
      return "PR actions";
  }
}

/** Labels for the action row. Confirm labels run from longest to shortest. */
export function prMenuActions(
  menu: PrMenuState,
): { confirm?: string[]; cancel: string } | null {
  switch (menu.screen) {
    case "submitting":
      return null;
    case "actions":
    case "choose":
      return { cancel: "esc:close" };
    case "confirm": {
      const labels =
        menu.route === "queue"
          ? ["add to merge queue", "queue"]
          : [
              MERGE_METHODS[menu.method].label,
              MERGE_METHODS[menu.method].short,
            ];
      return {
        confirm: labels.map((label) => `enter:${label.toLowerCase()}`),
        cancel: "esc:back",
      };
    }
  }
}

/** The option id for linking `pr`. PR numbers repeat across repositories. */
export const usePrOptionId = (pr: PrFacts) => `use:${prIdentity(pr)}`;

/** The merge action, or why it is not available. */
function mergeOption(
  menu: Extract<PrMenuState, { screen: "actions" }>,
): PrMenuOption | null {
  const checking = (progress: boolean) => ({
    id: "checking",
    label: "Checking merge rules…",
    disabled: true,
    progress,
  });
  // The refresh shows its own progress first.
  if (menu.refreshing)
    return menu.target.kind === "pr" ? checking(false) : null;
  if (!menu.mergeCheck) return null;
  const unavailable = (reason: string) => ({
    id: "unavailable",
    label: `Merge unavailable: ${reason}`,
    disabled: true,
  });
  const blocked = (reason: string | null) => ({
    id: "blocked",
    label: `Merge: ${reason}`,
    disabled: true,
  });
  const check = menu.mergeCheck;
  switch (check.status) {
    case "checking":
      return checking(true);
    case "blocked":
      return blocked(check.reason);
    case "error":
      return unavailable(check.reason);
    case "ready": {
      const eligibility = mergeEligibility(check.snapshot);
      switch (eligibility.route) {
        case "direct":
          return { id: "merge", label: "Merge…" };
        case "queue":
          return {
            id: "queue",
            label: "Add to merge queue…",
            compactLabel: "Add to queue…",
          };
        case "ineligible":
          return blocked(mergeBlocker(check.snapshot.pr));
        case "unavailable":
          return unavailable(eligibility.reason);
      }
    }
  }
}

export function prMenuOptions(menu: PrMenuState): PrMenuOption[] {
  const { target } = menu;
  switch (menu.screen) {
    case "choose":
      return target.candidates.map((candidate) => ({
        id: usePrOptionId(candidate),
        label: candidatePrLabel(candidate),
      }));
    case "submitting": {
      const label =
        menu.phase === "verifying"
          ? "Verifying PR and branch rules…"
          : menu.route === "queue"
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
        ...(queue
          ? [
              {
                id: "description",
                label: "GitHub controls the merge method and timing.",
                disabled: true,
              },
            ]
          : []),
        ...(!queue && methods && methods.length > 1
          ? [{ id: "hint", label: "← →  Change method", disabled: true }]
          : []),
      ];
    }
    case "actions": {
      const merge = mergeOption(menu);
      const options: PrMenuOption[] = [
        ...(merge ? [merge] : []),
        ...(target.candidates.length > 0 &&
        (target.kind === "group" || target.explicit)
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
        menu.refreshing
          ? {
              id: "refresh",
              label: "Refreshing…",
              disabled: true,
              progress: true,
            }
          : { id: "refresh", label: "Refresh" },
        ...(target.explicit
          ? [{ id: "clear", label: "Clear association" }]
          : []),
      ];
      if (menu.notice)
        options.push({ id: "notice", label: menu.notice, disabled: true });
      return options;
    }
  }
}
