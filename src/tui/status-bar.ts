import type { Mode } from "./types";

function join(...parts: (string | false)[]): string {
  return parts.filter(Boolean).join("  ");
}

export function getHints(
  mode: Mode,
  selectedPaneRow?: boolean,
  hasClient = true,
  canCollapse = false,
): [string, string] {
  switch (mode.type) {
    case "Navigate":
      return [
        join(
          "↑↓:navigate",
          "→:details",
          "p:PR actions",
          "enter:open PR",
          hasClient ? "space:start/switch" : "space:start",
          "o:open",
          "a:add",
        ),
        join("u:up", "d:down", "c:close", "/:search", "q:quit"),
      ];
    case "Search":
      return ["type to filter", "esc:cancel  enter:done"];
    case "Shortcuts":
    case "OpenModal":
    case "PrMenu":
      return ["", ""];
    case "Expanded":
      if (selectedPaneRow) {
        return [
          join(
            "↑↓:navigate",
            canCollapse && "←:collapse",
            hasClient && "space:jump",
            "z:zoom",
            "x:kill",
          ),
          join("/:search", "q:quit"),
        ];
      }
      return [
        join(
          "↑↓:navigate",
          canCollapse && "←:collapse",
          "p:PR actions",
          "enter:open PR",
          "space:action",
          "o:open",
          "a:add",
        ),
        join("u:up", "d:down", "c:close", "/:search", "q:quit"),
      ];
    case "ConfirmKill":
    case "ConfirmAgentKill":
      return [`Kill pane ${mode.label}?`, "enter:confirm  esc:cancel"];
    case "ConfirmDown":
      return [`Stop session for ${mode.branch}?`, "enter:confirm  esc:cancel"];
    case "ConfirmClose":
      return [`Close worktree ${mode.branch}?`, "enter:confirm  esc:cancel"];
    case "ConfirmCloseForce":
      return [
        `${mode.branch} has uncommitted changes`,
        "enter:force close  esc:cancel",
      ];
    case "ConfirmRemoveProject":
      return [`Remove project ${mode.project}?`, "enter:remove  esc:cancel"];
    case "UpModal":
    case "AddProjectModal":
      return ["", ""];
  }
}

/**
 * App uses this count to budget the tree viewport. Truncated lines make it
 * independent of terminal width. Form modals retain navigation's virtual count
 * to preserve scroll position. App budgets confirmation rows separately.
 */
export function statusBarRowCount(mode: Mode, hasRepoError: boolean): number {
  switch (mode.type) {
    case "ConfirmKill":
    case "ConfirmAgentKill":
    case "ConfirmDown":
    case "ConfirmClose":
    case "ConfirmCloseForce":
    case "ConfirmRemoveProject":
      return 0;
    // divider + query line + hint line
    case "Search":
      return 3;
    case "Shortcuts":
    case "OpenModal":
    case "PrMenu":
    case "UpModal":
    case "AddProjectModal":
    case "Navigate":
    case "Expanded":
      return hasRepoError ? 1 : 0;
  }
}
