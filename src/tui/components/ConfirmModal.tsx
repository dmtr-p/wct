import { Box, Text } from "ink";
import { worktreeLabel } from "../tree-helpers";
import type { Mode } from "../types";
import { toSingleLine, truncateBranch } from "../utils/truncate";
import { wrapText } from "../utils/wrap-text";
import { Modal } from "./Modal";
import { MouseClickable } from "./MouseClickable";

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

interface Props {
  mode: ConfirmMode;
  width?: number;
  maxQuestionRows?: number;
  onConfirm: () => void;
  onCancel: () => void;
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
        question: `Stop session for ${worktreeLabel(mode.branch, mode.worktreePath, true)}?`,
        confirmLabel: "enter:confirm",
      };
    case "ConfirmClose":
      return {
        title: "Close Worktree",
        question: `Close worktree ${worktreeLabel(mode.branch, mode.worktreePath, true)}?`,
        confirmLabel: "enter:confirm",
      };
    case "ConfirmCloseForce":
      return {
        title: "Force Close Worktree",
        question: `${worktreeLabel(mode.branch, mode.worktreePath, true)} has uncommitted changes`,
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
): number {
  return confirmationQuestionLines(mode, width, maxQuestionRows).length + 4;
}

function Action({
  label,
  onClick,
  destructive = false,
}: {
  label: string;
  onClick: () => void;
  destructive?: boolean;
}) {
  return (
    <MouseClickable onClick={onClick}>
      {(isHovered) => (
        <Text
          wrap="truncate"
          color={destructive ? (isHovered ? "redBright" : "red") : undefined}
          bold={isHovered}
          dimColor={!destructive && !isHovered}
        >
          {label}
        </Text>
      )}
    </MouseClickable>
  );
}

export function ConfirmModal({
  mode,
  width,
  maxQuestionRows,
  onConfirm,
  onCancel,
}: Props) {
  const modalWidth = width ?? 40;
  const { title, confirmLabel } = copyFor(mode);
  const questionLines = confirmationQuestionLines(
    mode,
    modalWidth,
    maxQuestionRows,
  );

  return (
    <Modal title={title} visible width={width} accentColor="red" dimAccent>
      <Box flexDirection="column" paddingX={1}>
        <Text wrap="truncate">
          {questionLines.map(toSingleLine).join("\n")}
        </Text>
        <Box gap={2} marginTop={1}>
          <Action label={confirmLabel} onClick={onConfirm} destructive />
          <Action label="esc:cancel" onClick={onCancel} />
        </Box>
      </Box>
    </Modal>
  );
}
