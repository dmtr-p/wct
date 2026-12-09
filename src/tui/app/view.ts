import type { OpenTui } from "@effect/ui-opentui";
import { TextAttributes } from "@opentui/core";
import { agentPaneLabel, type AgentState } from "../../services/agent-model";
import { worktreeIdentityKey } from "../../services/identities";
import type { WorkspacePrEntry } from "../../services/pr-cache-service";
import {
  findWorkspaceSession,
  workspaceSessionTarget,
  worktreeSessionName,
} from "../../services/session-identity";
import { formatSync } from "../../services/worktree-service";
import {
  confirmationQuestionLines,
  type ConfirmMode,
  copyFor,
} from "../confirm";
import { getHeaderLayout } from "../header";
import { wheelDirection } from "../input/mouse";
import {
  lifecyclePhaseLabel,
  lifecycleProgressContent,
  workspaceIdentityKey,
  worktreeWaitCancellationTarget,
} from "../lifecycle";
import { prMenuOptions, prMenuTitle } from "../pr-actions";
import { PR_SUBROW_INDENT } from "../pr-layout";
import { compactPrSegments, PR_COLORS } from "../pr-status";
import { getHints } from "../status-bar";
import {
  isInertTreeItem,
  isWorktreeEffectivelyExpanded,
  type TreeRow,
  worktreeLabel,
} from "../tree-helpers";
import type { TreeItem } from "../types";
import { displayWidth } from "../utils/display-width";
import {
  toSingleLine,
  truncateBranch,
  truncateWithPrefix,
} from "../utils/truncate";
import { derive, type Derived } from "./derive";
import { AppMessage } from "./messages";
import type { AppModel } from "./model";

type H = OpenTui.H<AppMessage>;

const SELECTED_ROW_BACKGROUND = "cyan";
const SELECTED_ROW_FOREGROUND = "#f2f2f2";
const ACCENT = "cyan";
const MUTED = "#6c6f85";

interface SpanStyle {
  readonly fg?: string | undefined;
  readonly bg?: string | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly inverse?: boolean | undefined;
}

function attributes(style: SpanStyle): number {
  return (
    (style.bold ? TextAttributes.BOLD : 0) |
    (style.dim ? TextAttributes.DIM : 0) |
    (style.inverse ? TextAttributes.INVERSE : 0)
  );
}

const span = (h: H, text: string, style: SpanStyle = {}) =>
  h.span
    .style({
      ...(style.fg ? { fg: style.fg } : {}),
      ...(style.bg ? { bg: style.bg } : {}),
      attributes: attributes(style),
    })
    .children(text);

/** One terminal row. Rows never wrap: the row model counts one line each. */
const line = (h: H, ...spans: ReturnType<typeof span>[]) =>
  h.text
    .style({ wrapMode: "none", height: 1, flexShrink: 0 })
    .children(...spans);

const rowBox = (h: H, selected: boolean) =>
  h.box.style({
    height: 1,
    flexShrink: 0,
    flexDirection: "row",
    ...(selected ? { backgroundColor: SELECTED_ROW_BACKGROUND } : {}),
  });

// --- Header -----------------------------------------------------------------

function header(h: H, model: AppModel) {
  const layout = getHeaderLayout(model.width, model.agentsView);
  const button = (label: string, target: "toggle" | "add") =>
    h.text
      .style({ wrapMode: "none", flexShrink: 0 })
      .on("mousedown", (payload) =>
        payload.button === 0
          ? target === "toggle"
            ? AppMessage.ClickedViewToggle()
            : AppMessage.ClickedAddProject()
          : undefined,
      )
      .on("mouseover", AppMessage.HoveredHeader({ target }))
      .on("mouseout", AppMessage.HoveredHeader({ target: null }))
      .children(
        span(h, label, {
          fg: ACCENT,
          bold: true,
          inverse: model.hoveredHeader === target,
        }),
      );
  return h.box
    .style({
      flexDirection: "column",
      flexShrink: 0,
      height: 2,
    })
    .children(
      h.box
        .style({
          flexDirection: "row",
          justifyContent: "space-between",
          height: 1,
        })
        .children(
          line(h, span(h, layout.title, { bold: true })),
          h.box
            .style({ flexDirection: "row", gap: layout.gap, flexShrink: 0 })
            .children(
              button(layout.viewToggle.label, "toggle"),
              button(layout.addProject.label, "add"),
            ),
        ),
      line(h, span(h, " ")),
    );
}

// --- Confirmation -----------------------------------------------------------

function confirmBox(
  h: H,
  mode: ConfirmMode,
  width: number,
  maxQuestionRows?: number,
) {
  const { title, confirmLabel } = copyFor(mode);
  const lines = confirmationQuestionLines(mode, width, maxQuestionRows);
  const action = (label: string, message: AppMessage, destructive: boolean) =>
    h.text
      .style({ wrapMode: "none" })
      .on("mousedown", message)
      .children(span(h, label, destructive ? { fg: "red" } : { dim: true }));
  return h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: "red",
      flexDirection: "column",
      width,
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
    })
    .title(title)
    .children(
      ...lines.map((text) => line(h, span(h, toSingleLine(text)))),
      h.box
        .style({
          flexDirection: "row",
          // Narrow dialogs tighten the gap so both actions stay readable.
          gap:
            confirmLabel.length + "esc:cancel".length + 2 <= width - 4 ? 2 : 1,
          marginTop: 1,
          height: 1,
        })
        .children(
          action(confirmLabel, AppMessage.ClickedConfirm(), true),
          action("esc:cancel", AppMessage.ClickedCancelConfirm(), false),
        ),
    );
}

// --- Tree -------------------------------------------------------------------

interface RowContext {
  readonly model: AppModel;
  readonly derived: Derived;
  readonly sessionMap: Map<string, { attached: boolean }>;
}

function worktreeLine(
  h: H,
  options: {
    branch: string;
    worktreePath?: string;
    showWorktreePath?: boolean;
    agentSummary?: string;
    hasSession: boolean;
    isAttached: boolean;
    isSelected: boolean;
    isChildSelected?: boolean;
    isHovered?: boolean;
    isExpanded?: boolean;
    hasExpandableData?: boolean;
    maxWidth: number;
  },
) {
  const { isSelected, isHovered, maxWidth } = options;
  const active = isSelected || !!options.isChildSelected || !!isHovered;
  const indicator = options.hasSession ? "●" : "○";
  const attached = options.isAttached ? " *" : "";
  const expandIcon = options.isExpanded
    ? "▼ "
    : options.hasExpandableData
      ? "▶ "
      : "";
  const prefix = "   ";
  const summary = options.agentSummary
    ? truncateBranch(
        `  [${options.agentSummary}]`,
        Math.max(0, maxWidth - 14 - attached.length),
      )
    : "";
  const label = truncateBranch(
    worktreeLabel(
      options.branch,
      options.worktreePath,
      options.showWorktreePath,
    ),
    Math.max(
      0,
      maxWidth -
        (prefix.length +
          expandIcon.length +
          indicator.length +
          1 +
          attached.length +
          displayWidth(summary)),
    ),
  );
  const fg = isSelected ? SELECTED_ROW_FOREGROUND : undefined;
  return line(
    h,
    span(h, prefix, { fg }),
    span(h, expandIcon, { fg, dim: !active }),
    span(h, indicator, {
      fg: isSelected ? fg : options.hasSession ? "green" : "gray",
    }),
    span(h, ` ${label}`, { fg, bold: active }),
    span(h, attached, { fg, dim: !active, bold: isHovered }),
    span(h, summary, { fg, dim: !active }),
  );
}

function detailLine(
  h: H,
  item: Extract<TreeItem, { type: "detail" }>,
  isSelected: boolean,
  isHovered: boolean,
  maxWidth: number,
  prLine?: string,
) {
  const fg = isSelected ? SELECTED_ROW_FOREGROUND : undefined;
  const highlighted = isSelected || isHovered;
  switch (item.detailKind) {
    case "pane-header": {
      const indent = "     ";
      return line(
        h,
        span(h, indent + truncateBranch(item.label, maxWidth - indent.length), {
          fg,
          bold: isSelected,
          dim: !isSelected,
        }),
      );
    }
    case "pr": {
      const { presentation, pr, expanded } = item.meta;
      const segments = compactPrSegments(
        pr.number,
        presentation,
        maxWidth,
        expanded,
      );
      const checkTone =
        presentation.checks === "success"
          ? PR_COLORS.green
          : presentation.checks === "failure"
            ? PR_COLORS.red
            : presentation.checks === "pending"
              ? PR_COLORS.yellow
              : PR_COLORS.muted;
      return line(
        h,
        ...segments.map((segment) =>
          span(h, segment.text, {
            bold:
              segment.kind === "number" ||
              (segment.kind === "status" && presentation.bold),
            fg: isSelected
              ? fg
              : segment.kind === "status"
                ? PR_COLORS[presentation.stale ? "muted" : presentation.tone]
                : segment.kind === "checks"
                  ? presentation.stale
                    ? PR_COLORS.muted
                    : checkTone
                  : segment.kind === "stale"
                    ? PR_COLORS.muted
                    : undefined,
          }),
        ),
      );
    }
    case "pr-title":
      return line(
        h,
        span(h, " ".repeat(PR_SUBROW_INDENT) + (prLine ?? item.label), { fg }),
      );
    case "pr-fact": {
      const indent = " ".repeat(PR_SUBROW_INDENT);
      return line(
        h,
        span(h, indent + truncateBranch(item.label, maxWidth - indent.length), {
          fg: isSelected ? fg : PR_COLORS.muted,
        }),
      );
    }
    case "candidate-group":
      return line(
        h,
        span(
          h,
          truncateBranch(
            `     ${item.meta.expanded ? "▾" : "▸"} ${item.label}`,
            maxWidth,
          ),
          { fg },
        ),
      );
    case "candidate": {
      const indent = " ".repeat(PR_SUBROW_INDENT);
      return line(
        h,
        span(h, indent + truncateBranch(item.label, maxWidth - indent.length), {
          fg,
        }),
      );
    }
    case "pane": {
      const indent = "       ";
      const { window, paneIndex, command, zoomed, active, agent } = item.meta;
      const zoomedEmoji = zoomed && active ? "🔍 " : "";
      const available = maxWidth - indent.length - (zoomedEmoji ? 3 : 0);
      const stateSuffix = agent
        ? truncateBranch(
            agentPaneLabel(agent).slice(agent.agent.length),
            Math.max(0, available - 8),
          )
        : "";
      const label =
        truncateWithPrefix(
          `${window}:${paneIndex} `,
          agent
            ? command === agent.agent
              ? agent.agent
              : `${agent.agent} (${command})`
            : command,
          available - displayWidth(stateSuffix),
        ) + stateSuffix;
      return line(
        h,
        span(h, indent + zoomedEmoji + label, {
          fg,
          dim: !highlighted,
          bold: highlighted,
        }),
      );
    }
  }
}

function treeRowContent(h: H, row: TreeRow, ctx: RowContext) {
  const { model, derived } = ctx;
  const repos = derived.filteredRepos;
  const items = derived.treeItems;
  const selectedIndex = model.nav.selectedIndex;
  const selectedItem = items[selectedIndex];
  const maxWidth = model.width;
  switch (row.kind) {
    case "confirmation":
      return null;
    case "repo-empty":
      return line(h, span(h, "   "), span(h, "(no worktrees)", { dim: true }));
    case "pending-workspace":
      return worktreeLine(h, {
        branch: row.branch,
        hasSession: false,
        isAttached: false,
        isSelected: false,
        isExpanded: true,
        maxWidth,
      });
    case "lifecycle-progress": {
      const repo = repos[row.repoIndex];
      const selectedRepo = selectedItem
        ? repos[selectedItem.repoIndex]
        : undefined;
      const selectedWorktree =
        selectedRepo && selectedItem && selectedItem.type !== "repo"
          ? selectedRepo.worktrees[selectedItem.worktreeIndex]
          : undefined;
      const target = selectedRepo
        ? worktreeWaitCancellationTarget(
            model.lifecycle,
            selectedRepo,
            selectedWorktree,
          )
        : undefined;
      const canCancel =
        target?.repoPath === repo?.repoPath &&
        (target?.worktreePath === undefined
          ? target?.branch === row.branch
          : target.worktreePath === row.worktreePath);
      return line(
        h,
        span(h, lifecycleProgressContent(row.phase, maxWidth, canCancel), {
          fg: "yellow",
        }),
      );
    }
    case "worktree-stats": {
      const wt = repos[row.repoIndex]?.worktrees[row.worktreeIndex];
      if (!wt) return null;
      const sync = formatSync(wt.sync);
      const hasSync = Boolean(sync) && sync !== "✓";
      return line(
        h,
        span(h, "       "),
        span(h, hasSync ? sync : "", { dim: true }),
        span(
          h,
          wt.changedFiles > 0 ? `${hasSync ? " " : ""}~${wt.changedFiles}` : "",
          { fg: "yellow" },
        ),
      );
    }
    case "repo": {
      const item = items[row.itemIndex];
      if (item?.type !== "repo") return null;
      const repo = repos[item.repoIndex];
      if (!repo) return null;
      const isSelected = row.itemIndex === selectedIndex;
      const childSelected =
        !isSelected &&
        !!selectedItem &&
        selectedItem.type !== "repo" &&
        selectedItem.repoIndex === item.repoIndex;
      const active =
        isSelected || childSelected || model.hoveredItem === row.itemIndex;
      const refreshing = model.pr.refreshing.has(repo.repoPath);
      const hasError = model.pr.errors.has(repo.repoPath);
      const refreshSuffix = refreshing ? " ↻" : "";
      const errorSuffix = hasError ? " ⚠" : "";
      const fg = isSelected ? SELECTED_ROW_FOREGROUND : undefined;
      return line(
        h,
        span(h, " ", { fg }),
        span(
          h,
          truncateBranch(
            repo.project,
            maxWidth - 1 - refreshSuffix.length - errorSuffix.length,
          ),
          { fg: isSelected ? fg : "yellow", bold: active },
        ),
        span(h, refreshSuffix, { fg, dim: !active }),
        span(h, errorSuffix, { fg: isSelected ? fg : "yellow", bold: active }),
      );
    }
    case "worktree": {
      const item = items[row.itemIndex];
      if (item?.type !== "worktree") return null;
      const repo = repos[item.repoIndex];
      const wt = repo?.worktrees[item.worktreeIndex];
      if (!repo || !wt) return null;
      const session = ctx.sessionMap.get(
        worktreeIdentityKey(repo.repoPath, wt.path),
      );
      const workspaceKey = workspaceIdentityKey(repo.repoPath, wt.branch);
      const association: WorkspacePrEntry | undefined =
        model.pr.associations.get(workspaceKey);
      const panes = derived.panes.get(worktreeSessionName(repo.repoPath, wt));
      const isSelected = row.itemIndex === selectedIndex;
      return worktreeLine(h, {
        branch: wt.branch,
        worktreePath: wt.path,
        showWorktreePath: derived.detachedPaths.has(wt.path),
        agentSummary:
          derived.agents.summaries.get(
            worktreeIdentityKey(repo.repoPath, wt.path),
          ) ?? "",
        hasSession: !!session,
        isAttached: session?.attached ?? false,
        isSelected,
        isChildSelected:
          !isSelected &&
          selectedItem?.type === "detail" &&
          selectedItem.repoIndex === item.repoIndex &&
          selectedItem.worktreeIndex === item.worktreeIndex,
        isHovered: model.hoveredItem === row.itemIndex,
        isExpanded: isWorktreeEffectivelyExpanded({
          expandedWorkspaceKeys: model.expandedWorkspaceKeys,
          lifecycle: model.lifecycle,
          repoPath: repo.repoPath,
          branch: wt.branch,
          worktreePath: wt.path,
        }),
        hasExpandableData:
          derived.prData.has(workspaceKey) ||
          !!association?.candidates.length ||
          (panes?.length ?? 0) > 0,
        maxWidth,
      });
    }
    case "detail":
    case "detail-pr-cont": {
      const item = items[row.itemIndex];
      if (item?.type !== "detail") return null;
      return detailLine(
        h,
        item,
        row.itemIndex === selectedIndex,
        model.hoveredItem === row.itemIndex,
        maxWidth,
        row.prLine,
      );
    }
  }
}

function treeView(h: H, model: AppModel, derived: Derived) {
  const sessionMap = new Map<string, { attached: boolean }>();
  for (const repo of derived.filteredRepos)
    for (const worktree of repo.worktrees) {
      const session = findWorkspaceSession(
        model.sessions,
        workspaceSessionTarget(repo.repoPath, worktree),
      );
      if (session)
        sessionMap.set(
          worktreeIdentityKey(repo.repoPath, worktree.path),
          session,
        );
    }
  const ctx: RowContext = { model, derived, sessionMap };
  const offset = derived.scrollOffset;
  const visible = derived.rows.slice(offset, offset + derived.viewportRows);
  const elements = [];
  let confirmationShown = false;
  for (const [index, row] of visible.entries()) {
    const rowIndex = offset + index;
    if (row.kind === "confirmation") {
      if (confirmationShown || !derived.confirmationMode) continue;
      confirmationShown = true;
      elements.push(
        h.box
          .key("confirmation")
          .style({ flexShrink: 0 })
          .children(
            confirmBox(h, derived.confirmationMode, derived.confirmationWidth),
          ),
      );
      continue;
    }
    const content = treeRowContent(h, row, ctx);
    const selectable =
      row.itemIndex !== null &&
      !isInertTreeItem(derived.treeItems[row.itemIndex]);
    const selected =
      row.itemIndex !== null && row.itemIndex === model.nav.selectedIndex;
    let box = rowBox(h, selected).key(`row:${rowIndex}`);
    if (selectable && row.itemIndex !== null) {
      const itemIndex = row.itemIndex;
      box = box
        .on("mousedown", (payload) =>
          payload.button === 0
            ? AppMessage.ClickedTreeRow({ itemIndex, rowIndex, at: Date.now() })
            : undefined,
        )
        .on("mouseover", AppMessage.HoveredTreeRow({ itemIndex }))
        .on("mouseout", AppMessage.HoveredTreeRow({ itemIndex: null }));
    }
    elements.push(box.children(content ?? line(h)));
  }
  return h.box
    .style({ flexDirection: "column", flexShrink: 0 })
    .on("mousescroll", (payload) => {
      const delta = wheelDirection(payload.scroll);
      return delta === undefined
        ? undefined
        : AppMessage.ScrolledTree({ delta });
    })
    .children(...elements);
}

// --- Agents -----------------------------------------------------------------

const STATE_COLORS: Record<AgentState, string> = {
  working: "yellow",
  blocked: "red",
  idle: "green",
  unknown: "gray",
};
const STATE_MARKERS: Record<AgentState, string> = {
  working: "●",
  blocked: "◉",
  idle: "○",
  unknown: "?",
};

function agentsView(h: H, model: AppModel, derived: Derived) {
  const view = derived.agentView;
  const maxWidth = model.width;
  const active =
    model.mode.type === "Navigate" || model.mode.type === "Expanded";
  const waitRows = view.shownWaiting.map((entry) =>
    line(
      h,
      span(
        h,
        truncateBranch(
          `${toSingleLine(
            worktreeLabel(
              entry.branch,
              entry.worktreePath,
              entry.worktreePath !== undefined &&
                derived.detachedPaths.has(entry.worktreePath),
            ),
          )}: ${lifecyclePhaseLabel(entry.phase)}${
            entry === view.cancellationTarget ? " (Esc cancels)" : ""
          }`,
          maxWidth,
        ),
        { fg: "yellow" },
      ),
    ),
  );
  if (!view.rows.length)
    return h.box
      .style({ flexDirection: "column", flexShrink: 0 })
      .children(
        view.viewportRows > 0 &&
          line(
            h,
            span(h, " No running agents in registered projects", { dim: true }),
          ),
        ...waitRows,
      );
  const rows = view.rows.slice(view.offset, view.offset + view.viewportRows);
  const elements = [];
  let confirmationShown = false;
  for (const row of rows) {
    if (row.kind === "confirmation") {
      if (confirmationShown || !derived.agentConfirmationMode) continue;
      confirmationShown = true;
      elements.push(
        confirmBox(
          h,
          derived.agentConfirmationMode,
          derived.confirmationWidth,
          view.maxQuestionRows,
        ),
      );
      continue;
    }
    if (row.kind === "project") {
      elements.push(
        line(
          h,
          span(h, truncateBranch(` ${toSingleLine(row.project)}`, maxWidth), {
            bold: true,
          }),
        ),
      );
      continue;
    }
    const item = view.items[row.itemIndex];
    if (!item) continue;
    const { observation } = item;
    const selected = row.itemIndex === view.selectedIndex;
    const highlighted =
      selected || (active && model.hoveredAgent === row.itemIndex);
    const state: AgentState =
      observation.freshness === "unavailable" ? "unknown" : observation.state;
    const freshness =
      observation.freshness === "fresh" ? "" : ` (${observation.freshness})`;
    const content = truncateBranch(
      row.part === "name"
        ? `  ${STATE_MARKERS[state]} ${toSingleLine(
            worktreeLabel(
              item.branch,
              item.worktreePath,
              derived.detachedPaths.has(item.worktreePath),
            ),
          )}${item.title ? ` · ${item.title}` : ""}`
        : `    ${state} · ${observation.agent}${freshness}`,
      maxWidth,
    );
    const itemIndex = row.itemIndex;
    elements.push(
      rowBox(h, selected)
        .on("mousedown", (payload) =>
          payload.button === 0
            ? AppMessage.ClickedAgentRow({ itemIndex, at: Date.now() })
            : undefined,
        )
        .on("mouseover", AppMessage.HoveredAgentRow({ itemIndex }))
        .on("mouseout", AppMessage.HoveredAgentRow({ itemIndex: null }))
        .children(
          line(
            h,
            span(h, content, {
              fg: selected
                ? SELECTED_ROW_FOREGROUND
                : row.part === "status"
                  ? STATE_COLORS[state]
                  : undefined,
              bold: row.part === "name" && highlighted,
            }),
          ),
        ),
    );
  }
  return h.box
    .style({ flexDirection: "column", flexShrink: 0 })
    .on("mousescroll", (payload) => {
      const delta = wheelDirection(payload.scroll);
      return delta === undefined
        ? undefined
        : AppMessage.ScrolledAgents({ delta });
    })
    .children(...elements, ...waitRows);
}

// --- Footer -----------------------------------------------------------------

const modalBox = (h: H, title: string, width: number) =>
  h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: ACCENT,
      flexDirection: "column",
      width,
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
    })
    .title(title);

const SHORTCUTS = [
  ["↑ / ↓", "navigate"],
  ["← / →", "collapse / show details"],
  ["enter", "open selected PR in GitHub"],
  ["p", "PR actions"],
  ["space", "start session, switch, or open link"],
  ["o", "open worktree"],
  ["u", "start session"],
  ["d", "stop session"],
  ["c", "close worktree"],
  ["a", "add project"],
  ["g", "switch worktrees / agents view"],
  ["⌫ / delete", "remove selected project"],
  ["/", "search"],
  ["r", "refresh pull requests"],
  ["z", "zoom selected pane"],
  ["x", "kill selected pane (confirm)"],
  ["q", "quit"],
] as const;

const AGENT_SHORTCUTS = [
  ["↑ / ↓", "select agent"],
  ["enter", "switch to agent pane"],
  ["space", "switch to agent pane"],
  ["x", "kill agent pane (confirm)"],
  ["c", "close agent workspace (confirm)"],
  ["home / end", "first / last agent"],
  ["pgup / pgdn", "navigate by page"],
  ["g", "switch to worktrees view"],
  ["a", "add project"],
  ["q", "quit"],
] as const;

function shortcutsModal(h: H, model: AppModel) {
  return modalBox(h, "Shortcuts", Math.min(model.width, 60)).children(
    ...(model.agentsView ? AGENT_SHORTCUTS : SHORTCUTS).map(([key, text]) =>
      line(h, span(h, key.padEnd(11), { fg: ACCENT }), span(h, text)),
    ),
    h.box
      .style({ marginTop: 1, height: 1 })
      .on("mousedown", AppMessage.ClickedCloseShortcuts())
      .children(line(h, span(h, "esc:close", { dim: true }))),
  );
}

function prMenuModal(h: H, model: AppModel) {
  const menu = model.prMenu;
  if (!menu) return null;
  const options = prMenuOptions(menu.state);
  return modalBox(
    h,
    prMenuTitle(menu.state),
    Math.min(model.width, 70),
  ).children(
    ...options.map((option, index) => {
      const selected = index === menu.selected;
      return h.text
        .key(option.id)
        .style({ wrapMode: "none", height: 1 })
        .on("mousedown", AppMessage.ClickedPrMenuOption({ index }))
        .children(
          span(h, `${selected ? "▸ " : "  "}${option.label}`, {
            fg: option.disabled ? MUTED : selected ? ACCENT : undefined,
            bold: selected && !option.disabled,
          }),
        );
    }),
    options.length === 0 && line(h, span(h, "No matching PRs", { fg: MUTED })),
    line(h, span(h, "esc:close", { fg: MUTED })),
  );
}

function statusBar(h: H, model: AppModel, derived: Derived) {
  const { mode } = model;
  const divider = line(
    h,
    span(h, "─".repeat(Math.max(1, model.width)), { dim: true }),
  );
  const repoError = derived.repoError;
  if (mode.type === "Search")
    return h.box.style({ flexDirection: "column", flexShrink: 0 }).children(
      divider,
      h.box.style({ flexDirection: "row", height: 1 }).children(
        line(h, span(h, "/", { fg: ACCENT })),
        h.input
          .style({ flexGrow: 1, textColor: ACCENT })
          .value(model.searchQuery)
          .focused(true)
          .on("input", ({ value }) => AppMessage.UpdatedSearch({ value })),
      ),
      line(
        h,
        span(h, getHints(mode, undefined, model.client !== null)[1], {
          dim: true,
        }),
      ),
    );
  if (mode.type === "Navigate" || mode.type === "Expanded")
    return repoError
      ? line(h, span(h, `⚠ ${toSingleLine(repoError)}`, { fg: "yellow" }))
      : null;
  return null;
}

function footer(h: H, model: AppModel, derived: Derived) {
  const { mode } = model;
  // Distinct keys remount the footer: the OpenTUI host does not clear a
  // removed `border` when it reuses a box.
  if (mode.type === "Shortcuts")
    return h.box.key("shortcuts").children(shortcutsModal(h, model));
  if (mode.type === "PrMenu")
    return h.box.key("pr-menu").children(prMenuModal(h, model));
  const confirming =
    derived.confirmationMode !== null || derived.agentConfirmationMode !== null;
  return h.box
    .key("status")
    .style({ flexDirection: "column", flexShrink: 0 })
    .children(
      model.tmuxError && !model.actionError
        ? line(h, span(h, toSingleLine(model.tmuxError), { fg: "yellow" }))
        : null,
      model.actionError
        ? line(
            h,
            span(h, toSingleLine(model.actionError.message), { fg: "red" }),
          )
        : null,
      model.prOutcome
        ? line(h, span(h, model.prOutcome, { fg: "#40a02b" }))
        : null,
      confirming ? null : statusBar(h, model, derived),
    );
}

// --- Root -------------------------------------------------------------------

export function loadingView(h: H) {
  return h.box
    .style({ flexDirection: "column" })
    .children(
      line(h, span(h, "wct", { bold: true })),
      line(h, span(h, "Loading...", { dim: true })),
    );
}

export function quittingView(h: H) {
  return h.box
    .style({ flexDirection: "column" })
    .children(
      line(h, span(h, "Waiting for active Workspace Operations to finish…")),
    );
}

export function headerView(h: H, model: AppModel) {
  return header(h, model);
}

/** Only the list may shrink; a tall modal clips rows instead of the header. */
export function bodyView(h: H, model: AppModel) {
  const derived = derive(model);
  return h.box
    .style({
      flexDirection: "column",
      flexGrow: 1,
      flexShrink: 1,
      overflow: "hidden",
    })
    .children(
      model.agentsView
        ? agentsView(h, model, derived)
        : treeView(h, model, derived),
    );
}

export function footerView(h: H, model: AppModel) {
  return footer(h, model, derive(model));
}
