import {
  MERGE_METHODS,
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
}

export type PrActionTarget = WorkspaceTarget &
  (
    | { kind: "pr"; pr: PrFacts }
    | { kind: "candidate"; pr: PrFacts }
    | { kind: "group" }
  );
export type AssociatedTarget = Extract<PrActionTarget, { kind: "pr" }>;

export type MergeCheck =
  | { status: "refreshing" }
  | { status: "ready"; snapshot: MergeSnapshot }
  | { status: "error"; reason: string };

export interface PrMenuOption {
  id: string;
  label: string;
  disabled?: boolean;
}

export interface DirectMerge {
  route: "direct";
  snapshot: MergeSnapshot;
  methods: MergeMethod[];
}
export type MergeChoice =
  | { route: "direct"; snapshot: MergeSnapshot; method: MergeMethod }
  | { route: "queue"; snapshot: MergeSnapshot };

export type PrMenuState =
  | ({ screen: "actions"; notice?: string } & (
      | { target: AssociatedTarget; mergeCheck: MergeCheck }
      | { target: Exclude<PrActionTarget, AssociatedTarget> }
    ))
  | { screen: "choose"; target: PrActionTarget }
  | { screen: "methods"; target: AssociatedTarget; merge: DirectMerge }
  | ({ screen: "confirm"; target: AssociatedTarget } & MergeChoice)
  | { screen: "submitting"; target: AssociatedTarget };

export function prMenuTitle(menu: PrMenuState | null): string {
  switch (menu?.screen) {
    case "choose":
      return "Choose PR";
    case "methods":
      return "Merge method";
    case "confirm":
      return menu.route === "queue"
        ? "Confirm queue submission"
        : "Confirm merge";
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
    case "submitting":
      return [{ id: "submitting", label: "Submitting…", disabled: true }];
    case "methods":
      return menu.merge.methods.map((method) => ({
        id: `method:${method}`,
        label: `${MERGE_METHODS[method].label} — ${MERGE_METHODS[method].explanation}`,
      }));
    case "confirm": {
      const { pr } = menu.snapshot;
      return [
        { id: "summary", label: `#${pr.number} ${pr.title}`, disabled: true },
        {
          id: "target",
          label: `${pr.headRefName} → ${pr.baseRefName ?? "unknown target"}`,
          disabled: true,
        },
        {
          id: "method",
          label:
            menu.route === "queue"
              ? "Repository merge queue controls the method"
              : `Method: ${MERGE_METHODS[menu.method].label}`,
          disabled: true,
        },
        {
          id: "confirm",
          label:
            menu.route === "queue"
              ? "Confirm: Add to merge queue"
              : "Confirm: Merge now",
        },
        { id: "cancel", label: "Cancel" },
      ];
    }
    case "actions": {
      const options: PrMenuOption[] = [
        ...(target.kind === "group" || target.explicit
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
              label: "refreshing…",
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
              options.push({ id: "merge", label: "Merge…" });
            else if (eligibility.route === "queue")
              options.push({ id: "queue", label: "Add to merge queue…" });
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
