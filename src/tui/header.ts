// The title and controls share one row above a blank spacer.
export const HEADER_ROWS = 2;

const ADD_PROJECT_BUTTON_LABEL = "[+Add]";
const AGENTS_VIEW_BUTTON_LABEL = "[Agents]";
const WORKTREES_VIEW_BUTTON_LABEL = "[Worktrees]";

export function getHeaderLayout(columns: number, agentsView: boolean) {
  const width = Math.max(0, columns);
  let title = "wct";
  let viewLabel = agentsView
    ? WORKTREES_VIEW_BUTTON_LABEL
    : AGENTS_VIEW_BUTTON_LABEL;
  let addLabel = ADD_PROJECT_BUTTON_LABEL;
  let gap = 1;
  const requiredWidth = () =>
    title.length + viewLabel.length + gap + addLabel.length;

  if (requiredWidth() > width) addLabel = "[+]";
  if (requiredWidth() > width) viewLabel = agentsView ? "[W]" : "[A]";
  if (requiredWidth() > width) title = "";
  if (requiredWidth() > width) {
    viewLabel = agentsView ? "W" : "A";
    addLabel = "+";
  }
  if (width < 3) gap = 0;
  if (width < 2) addLabel = "";
  if (width < 1) viewLabel = "";

  return { title, gap, viewLabel, addLabel };
}
