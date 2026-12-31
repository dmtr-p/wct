import type { Mode } from "./types";

/**
 * App uses this count to budget the tree viewport. Truncated lines make it
 * independent of terminal width. Form modals retain navigation's virtual count
 * to preserve scroll position. Inline dialogs take their rows from the list.
 */
export function statusBarRowCount(mode: Mode, hasRepoError: boolean): number {
  switch (mode.type) {
    case "ConfirmKill":
    case "ConfirmAgentKill":
    case "ConfirmDown":
    case "ConfirmClose":
    case "ConfirmCloseForce":
    case "ConfirmRemoveProject":
    case "PrMenu":
      return 0;
    // divider + query line + hint line
    case "Search":
      return 3;
    case "Shortcuts":
    case "OpenModal":
    case "UpModal":
    case "AddProjectModal":
    case "Navigate":
    case "Expanded":
      return hasRepoError ? 1 : 0;
  }
}
