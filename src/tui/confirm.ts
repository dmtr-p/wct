import { worktreeLabel } from "./tree-helpers";
import type { AgentCloseAnchor, Mode } from "./types";
import { truncateBranch } from "./utils/truncate";
import { wrapText } from "./utils/wrap-text";

export type ConfirmMode = Extract<
  Mode,
  {
    type:
      | "ConfirmKill"
      | "ConfirmAgentKill"
      | "ConfirmDown"
      | "ConfirmClose"
      | "ConfirmCloseForce"
      | "ConfirmRemoveProject";
  }
>;

export function isConfirmMode(mode: Mode): mode is ConfirmMode {
  return (
    mode.type === "ConfirmKill" ||
    mode.type === "ConfirmAgentKill" ||
    mode.type === "ConfirmDown" ||
    mode.type === "ConfirmClose" ||
    mode.type === "ConfirmCloseForce" ||
    mode.type === "ConfirmRemoveProject"
  );
}

export type AgentCloseMode = Extract<
  Mode,
  { type: "ConfirmClose" | "ConfirmCloseForce" }
> & { agentAnchor: AgentCloseAnchor };

export type AgentConfirmMode =
  Extract<Mode, { type: "ConfirmAgentKill" }> | AgentCloseMode;

export function isAgentClose(
  mode: Mode | null | undefined,
): mode is AgentCloseMode {
  return (
    (mode?.type === "ConfirmClose" || mode?.type === "ConfirmCloseForce") &&
    mode.agentAnchor !== undefined
  );
}

export function isAgentConfirmation(mode: Mode): mode is AgentConfirmMode {
  return mode.type === "ConfirmAgentKill" || isAgentClose(mode);
}

export function copyFor(mode: ConfirmMode): {
  title: string;
  question: string;
  confirmLabel: string;
} {
  switch (mode.type) {
    case "ConfirmKill":
    case "ConfirmAgentKill":
      return {
        title: "Kill Pane",
        question: `Kill pane ${mode.label}?`,
        confirmLabel: "enter:confirm",
      };
    case "ConfirmDown":
      return {
        title: "Stop Session",
        question: `Stop session for ${worktreeLabel(mode, true)}?`,
        confirmLabel: "enter:confirm",
      };
    case "ConfirmClose":
      return {
        title: "Close Worktree",
        question: `Close worktree ${worktreeLabel(mode, true)}?`,
        confirmLabel: "enter:confirm",
      };
    case "ConfirmCloseForce":
      return {
        title: "Force Close Worktree",
        question: `${worktreeLabel(mode, true)} has uncommitted changes`,
        confirmLabel: "enter:force close",
      };
    case "ConfirmRemoveProject":
      return {
        title: "Remove Project",
        question: `Remove project ${mode.project}? Its sessions will be stopped; worktrees will be kept.`,
        confirmLabel: "enter:remove",
      };
  }
}

export function confirmationQuestionLines(
  mode: ConfirmMode,
  width: number,
  maxQuestionRows?: number,
): string[] {
  const contentWidth = Math.max(1, width - 4);
  const lines = wrapText(copyFor(mode).question, contentWidth);
  if (maxQuestionRows === undefined || lines.length <= maxQuestionRows)
    return lines;
  const visible = lines.slice(0, Math.max(1, maxQuestionRows));
  const last = visible.length - 1;
  visible[last] = truncateBranch(`${visible[last] ?? ""} …`, contentWidth);
  return visible;
}

export function confirmModalRowCount(
  mode: ConfirmMode,
  width: number,
  maxQuestionRows?: number,
  compact = false,
): number {
  return (
    confirmationQuestionLines(mode, width, maxQuestionRows).length +
    (compact ? 3 : 4)
  );
}
