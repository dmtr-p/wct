import type { AgentWorkspace } from "./agent-view";
import {
  prMenuActions,
  type PrMenuOption,
  prMenuOptions,
  type PrMenuState,
} from "./pr-actions";
import { displayWidth } from "./utils/display-width";
import { terminalSingleLine, truncateBranch } from "./utils/truncate";
import { wrapText } from "./utils/wrap-text";

/** The row a PR menu opens below. Captured when the menu opens. */
export interface PrMenuAnchor {
  readonly workspace: AgentWorkspace;
  /** The tree item the menu was opened from. Absent in the Agents view. */
  readonly itemId?: string;
}

interface PrMenuCell {
  /** Position in `prMenuOptions`. */
  readonly index: number;
  readonly key: string;
  /** Whether an animated spinner replaces the prefix. */
  readonly progress: boolean;
  /** Selection marker or indent. */
  readonly prefix: string;
  readonly text: string;
  readonly tone?: "accent" | "yellow" | "muted";
  readonly bold: boolean;
  readonly disabled: boolean;
}

/** One terminal row. Merge methods share a row when they fit. */
interface PrMenuRow {
  readonly id: string;
  readonly cells: readonly PrMenuCell[];
}

interface PrMenuActionRow {
  readonly confirm?: string;
  readonly cancel: string;
  readonly gap: number;
  /** Whether each action takes its own row. */
  readonly stacked: boolean;
  /** Whether a blank row separates the actions from the options. */
  readonly spaced: boolean;
}

export interface PrMenuLayout {
  readonly width: number;
  readonly rows: readonly PrMenuRow[];
  /** The row below the options, laid out like a confirmation dialog's. */
  readonly actions: PrMenuActionRow | null;
  /** Terminal rows the menu occupies, borders included. */
  readonly count: number;
}

const MAX_WIDTH = 70;
const WARNINGS = new Set(["notice", "blocked", "requests", "unavailable"]);
const MUTED = new Set(["head", "description", "checking", "hint"]);

const isMethod = (option: PrMenuOption) => option.id.startsWith("method:");

function optionTexts(option: PrMenuOption, available: number): string[] {
  const label = terminalSingleLine(
    option.compactLabel && displayWidth(option.label) > available
      ? option.compactLabel
      : option.label,
  );
  if (option.stackedLabels && displayWidth(label) > available)
    return option.stackedLabels.map((text) =>
      truncateBranch(terminalSingleLine(text), available),
    );
  return WARNINGS.has(option.id) ||
    option.id === "description" ||
    option.id === "submitting"
    ? wrapText(label, available)
    : [truncateBranch(label, available)];
}

export function prMenuLayout(
  state: PrMenuState,
  selected: number,
  terminalWidth: number,
  maxRows: number,
): PrMenuLayout {
  const options = prMenuOptions(state);
  const width = Math.min(terminalWidth, MAX_WIDTH);
  // Lists reserve two cells for the selection marker.
  const list = state.screen === "actions" || state.screen === "choose";
  const indent = list ? "  " : "";
  // Borders and padding take four cells.
  const inner = Math.max(1, width - 4);
  const available = Math.max(1, inner - indent.length);
  const methods = options.filter(isMethod);
  const horizontal =
    displayWidth(methods.map((method) => method.label).join("  ")) <= available;
  const chosenId =
    state.screen !== "confirm"
      ? options[selected]?.id
      : state.route === "direct"
        ? `method:${state.method}`
        : undefined;

  const rows: PrMenuRow[] = [];
  let methodCells: PrMenuCell[] | undefined;
  for (const [index, option] of options.entries()) {
    const { id } = option;
    const chosen = id === chosenId && !option.disabled;
    const cell = {
      index,
      progress: option.progress === true,
      tone:
        chosen || option.progress
          ? ("accent" as const)
          : WARNINGS.has(id)
            ? ("yellow" as const)
            : MUTED.has(id)
              ? ("muted" as const)
              : undefined,
      bold: chosen || id === "summary",
      disabled: option.disabled === true,
    };
    if (horizontal && isMethod(option)) {
      if (!methodCells) {
        methodCells = [];
        rows.push({ id: "methods", cells: methodCells });
      }
      methodCells.push({ ...cell, key: id, prefix: "", text: option.label });
      continue;
    }
    const prefix = chosen && list ? "▸ " : indent;
    for (const [i, text] of optionTexts(option, available).entries())
      rows.push({
        id,
        cells: [{ ...cell, key: `${id}:${i}`, prefix, text }],
      });
  }
  if (options.length === 0)
    rows.push({
      id: "empty",
      cells: [
        {
          index: -1,
          key: "empty",
          progress: false,
          prefix: "",
          text: "No matching PRs",
          tone: "muted",
          bold: false,
          disabled: true,
        },
      ],
    });

  const labels = prMenuActions(state);
  const fits = (label: string, gap: number) =>
    label.length + gap + (labels?.cancel.length ?? 0) <= inner;
  const confirm =
    labels?.confirm?.find((label) => fits(label, 1)) ??
    labels?.confirm?.find((label) => label.length <= inner) ??
    labels?.confirm?.at(-1);
  const stacked = confirm !== undefined && !fits(confirm, 1);
  const chrome = labels ? (stacked ? 4 : 3) : 2;
  // Scroll to the selection when the rows do not fit.
  const room = Math.max(1, maxRows - chrome);
  const focus = methodCells ? "methods" : chosenId;
  const end = Math.max(room, rows.findLastIndex(({ id }) => id === focus) + 1);
  const visible = rows.slice(end - room, end);
  const spaced = labels !== null && visible.length + chrome < maxRows;
  return {
    width,
    rows: visible,
    actions: labels
      ? {
          ...(confirm ? { confirm: truncateBranch(confirm, inner) } : {}),
          cancel: labels.cancel,
          gap: confirm && !fits(confirm, 2) ? 1 : 2,
          stacked,
          spaced,
        }
      : null,
    count: visible.length + chrome + (spaced ? 1 : 0),
  };
}
