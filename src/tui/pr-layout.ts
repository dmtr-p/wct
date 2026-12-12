import { wrapText } from "./utils/wrap-text";

export const PR_SUBROW_INDENT = 9;

export function wrapPrTitle(title: string, maxWidth: number): string[] {
  return wrapText(title, Math.max(1, maxWidth - PR_SUBROW_INDENT));
}
