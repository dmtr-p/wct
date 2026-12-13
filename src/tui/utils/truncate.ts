import { displayWidth, graphemeWidths } from "./display-width";

const ELLIPSIS = "…";

export function truncateBranch(text: string, available: number): string {
  if (displayWidth(text) <= available) return text;
  if (available <= 0) return "";
  const budget = available - 1; // reserve the ellipsis column
  let out = "";
  let width = 0;
  for (const [grapheme, graphemeW] of graphemeWidths(text)) {
    if (width + graphemeW > budget) break;
    out += grapheme;
    width += graphemeW;
  }
  return `${out}${ELLIPSIS}`;
}

// Embedded newlines in process errors would exceed the footer's row budget.
export function toSingleLine(text: string): string {
  return text.replace(/[ \t]*(?:\r\n|[\r\n])[\s]*/g, " ").trim();
}

export function replaceTerminalControls(text: string): string {
  // eslint-disable-next-line no-control-regex -- C0, DEL, and C1 must be matched
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "\uFFFD");
}

export function terminalSingleLine(text: string): string {
  return replaceTerminalControls(toSingleLine(text));
}

export function truncateWithPrefix(
  prefix: string,
  rest: string,
  available: number,
): string {
  // A leading combining mark in rest can extend the prefix's final grapheme.
  return truncateBranch(prefix + rest, available);
}
