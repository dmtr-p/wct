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
  /** Omitted when it would hide menu rows. Escape still works. */
  readonly cancel?: string;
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
const MUTED = new Set(["head", "description", "refreshing", "hint"]);

const isStatus = ({ id }: PrMenuRow) =>
  id === "notice" || id === "blocked" || id === "unavailable";
/** Rows that stay visible while the others scroll. */
const isPinned = (row: PrMenuRow) => isStatus(row) || row.id === "summary";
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

const withEllipsis = (row: PrMenuRow, available: number): PrMenuRow => ({
  ...row,
  cells: row.cells.map((cell) => ({
    ...cell,
    text: truncateBranch(`${cell.text} …`, available),
  })),
});

/** The PR summary, or why a merge cannot proceed, most important first. */
function pinnedRows(rows: PrMenuRow[], room: number, available: number) {
  const status = [
    ...rows.filter((row) => row.id === "notice"),
    ...rows.filter((row) => isPinned(row) && row.id !== "notice"),
  ];
  const groups = [...Map.groupBy(status, (row) => row.id).values()].slice(
    0,
    room,
  );
  // Every message keeps a row before one takes its continuation rows.
  let spare = room - groups.length;
  return groups.flatMap((group) => {
    const kept = group.slice(0, 1 + spare);
    spare -= kept.length - 1;
    const last = kept.at(-1);
    return last && kept.length < group.length
      ? [...kept.slice(0, -1), withEllipsis(last, available)]
      : kept;
  });
}

/**
 * Shorten the explanatory text first, then window the options around `focus`.
 * Status rows cannot be selected, so scrolling would never reveal them.
 */
function fitRows(
  rows: PrMenuRow[],
  room: number,
  focus: string,
  available: number,
): PrMenuRow[] {
  const fitted = [...rows];
  for (const id of ["hint", "description"])
    while (fitted.length > room) {
      const last = fitted.findLastIndex((row) => row.id === id);
      if (last < 0) break;
      fitted.splice(last, 1);
      const previous = fitted[last - 1];
      if (previous?.id === id)
        fitted[last - 1] = withEllipsis(previous, available);
    }
  if (fitted.length <= room) return fitted;
  const status = pinnedRows(fitted, room - 1, available);
  const options = fitted.filter((row) => !isPinned(row));
  const optionRoom = room - status.length;
  const end = Math.max(
    optionRoom,
    options.findLastIndex((row) => row.id === focus) + 1,
  );
  return [
    ...status.filter((row) => row.id !== "notice"),
    ...options.slice(end - optionRoom, end),
    ...status.filter((row) => row.id === "notice"),
  ];
}

export function prMenuLayout(
  state: PrMenuState,
  selected: number,
  terminalWidth: number,
  maxRows: number,
): PrMenuLayout {
  const options = prMenuOptions(state);
  const confirming = state.screen === "confirm";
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
  const isSelected = (option: PrMenuOption, index: number) =>
    confirming
      ? state.route === "direct" && option.id === `method:${state.method}`
      : index === selected && !option.disabled;

  const rows: PrMenuRow[] = [];
  let methodCells: PrMenuCell[] | undefined;
  for (const [index, option] of options.entries()) {
    const { id } = option;
    const chosen = isSelected(option, index);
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
      const method = { ...cell, key: id, text: option.label };
      if (methodCells) methodCells.push({ ...method, prefix: "" });
      else {
        methodCells = [{ ...method, prefix: indent }];
        rows.push({ id: "methods", cells: methodCells });
      }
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
  // Each status needs a row beside an option. Escape works without its hint.
  const statuses = new Set(rows.filter(isStatus).map((row) => row.id)).size;
  const showActions = labels && !(statuses > 0 && maxRows < 4 + statuses);
  const split = confirm !== undefined && !fits(confirm, 1);
  const stacked = split && rows.length + 4 <= maxRows;
  const chrome = showActions ? (stacked ? 4 : 3) : 2;
  const focus =
    state.screen === "confirm" && state.route === "direct"
      ? horizontal
        ? "methods"
        : `method:${state.method}`
      : (options[selected]?.id ?? "");
  const visible = fitRows(
    rows,
    Math.max(1, maxRows - chrome),
    focus,
    available,
  );
  const spaced = Boolean(showActions) && visible.length + chrome < maxRows;
  return {
    width,
    rows: visible,
    actions: showActions
      ? {
          ...(confirm ? { confirm: truncateBranch(confirm, inner) } : {}),
          ...(split && !stacked ? {} : { cancel: labels.cancel }),
          gap: confirm && !fits(confirm, 2) ? 1 : 2,
          stacked,
          spaced,
        }
      : null,
    count: visible.length + chrome + (spaced ? 1 : 0),
  };
}
