import type { OpenTui } from "@effect/ui-opentui";
import { type ColorInput, TextAttributes } from "@opentui/core";
import { agentPaneLabel, type AgentState } from "../../services/agent-model";
import { prIdentity, worktreeIdentityKey } from "../../services/identities";
import {
  findWorkspaceSession,
  workspaceSessionTarget,
  worktreeSessionName,
} from "../../services/session-identity";
import { formatSync } from "../../services/worktree-service";
import {
  AGENT_SPINNER,
  type AgentListRow,
  agentPrLabel,
  type AgentWorkspace,
  isLiveWorkingAgent,
} from "../agent-view";
import { colors } from "../colors";
import {
  confirmationQuestionLines,
  type ConfirmMode,
  copyFor,
  isConfirmMode,
} from "../confirm";
import { getHeaderLayout, HEADER_ROWS } from "../header";
import { wheelDirection } from "../input/mouse";
import {
  lifecyclePhaseLabel,
  lifecycleProgressContent,
  WAIT_CANCEL_HINT,
  workspaceIdentityKey,
  worktreeLifecycleTarget,
} from "../lifecycle";
import { prMenuTitle } from "../pr-actions";
import { PR_SUBROW_INDENT } from "../pr-layout";
import type { PrMenuLayout } from "../pr-menu-layout";
import { compactPrSegments, prColumns, type PrTone } from "../pr-status";
import {
  isInertTreeItem,
  isWorktreeEffectivelyExpanded,
  type TreeRow,
  worktreeLabel,
} from "../tree-helpers";
import type { TreeItem } from "../types";
import { displayWidth } from "../utils/display-width";
import {
  terminalSingleLine,
  toSingleLine,
  truncateBranch,
  truncateWithPrefix,
} from "../utils/truncate";
import { derive, type Derived, visibleAgentRows } from "./derive";
import { AppMessage } from "./messages";
import type { AppModel, PrMenuModel } from "./model";

type H = OpenTui.H<AppMessage>;

const SELECTED_ROW_FOREGROUND = "#f2f2f2";
// Dark tones retain status distinctions against the selected row's accent.
const SELECTED_PR_COLORS = {
  green: "#001e13",
  red: "#420010",
  yellow: "#261900",
  mauve: "#280b42",
  muted: "#151b20",
} satisfies Record<PrTone, string>;

interface SpanStyle {
  readonly fg?: ColorInput | undefined;
  readonly bold?: boolean | undefined;
  readonly dim?: boolean | undefined;
  readonly inverse?: boolean | undefined;
  readonly underline?: boolean | undefined;
}

function attributes(style: SpanStyle): number {
  return (
    (style.bold ? TextAttributes.BOLD : 0) |
    (style.dim ? TextAttributes.DIM : 0) |
    (style.underline ? TextAttributes.UNDERLINE : 0) |
    (style.inverse ? TextAttributes.INVERSE : 0)
  );
}

const span = (h: H, text: string, style: SpanStyle = {}) =>
  h.span
    .style({
      fg: style.fg ?? colors.text,
      attributes: attributes(style),
    })
    .children(text);

/** One terminal row. Rows never wrap: the row model counts one line each. */
const line = (h: H, ...spans: ReturnType<typeof span>[]) =>
  h.text
    .style({ wrapMode: "none", height: 1, flexShrink: 0 })
    .children(...spans);

const rowBox = (
  h: H,
  selected: boolean,
  backgroundColor: ColorInput = colors.accent,
) =>
  h.box.style({
    height: 1,
    flexShrink: 0,
    flexDirection: "row",
    ...(selected ? { backgroundColor } : {}),
  });

// --- Header -----------------------------------------------------------------

function header(h: H, model: AppModel) {
  const layout = getHeaderLayout(model.width, model.agentsView);
  const button = (label: string, target: "toggle" | "add") =>
    h.text
      .style({ selectable: false, wrapMode: "none", flexShrink: 0 })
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
          fg: colors.accent,
          bold: true,
          inverse: model.hoveredHeader === target,
        }),
      );
  return h.box
    .style({
      flexDirection: "column",
      flexShrink: 0,
      height: HEADER_ROWS,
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
              button(layout.viewLabel, "toggle"),
              button(layout.addLabel, "add"),
            ),
        ),
      line(h, span(h, " ")),
    );
}

// --- Confirmation -----------------------------------------------------------

interface DialogAction {
  readonly label: string;
  /** Actions without a color stay dim until hovered. */
  readonly fg: ColorInput | undefined;
  readonly hovered: boolean;
  readonly onClick: (button: number) => AppMessage | undefined;
  readonly onHover: AppMessage;
  readonly onLeave: AppMessage;
}

/** The bottom row shared by confirmations and PR menus. */
function dialogActions(
  h: H,
  actions: readonly DialogAction[],
  {
    gap,
    spaced,
    stacked = false,
  }: {
    readonly gap: number;
    readonly spaced: boolean;
    readonly stacked?: boolean;
  },
) {
  return h.box
    .key("actions")
    .style({
      flexDirection: stacked ? "column" : "row",
      gap: stacked ? 0 : gap,
      marginTop: spaced ? 1 : 0,
      height: stacked ? actions.length : 1,
      flexShrink: 0,
    })
    .children(
      ...actions.map(({ label, fg, hovered, onClick, onHover, onLeave }) =>
        h.text
          .style({ selectable: false, wrapMode: "none" })
          .on("mousedown", (payload) => onClick(payload.button))
          .on("mouseover", onHover)
          .on("mouseout", onLeave)
          .children(
            span(h, label, { fg, dim: !fg && !hovered, bold: hovered }),
          ),
      ),
    );
}

function confirmBox(
  h: H,
  model: AppModel,
  mode: ConfirmMode,
  maxQuestionRows?: number,
  compact = false,
) {
  const { width, hoveredConfirmAction } = model;
  const { title, confirmLabel } = copyFor(mode);
  const lines = confirmationQuestionLines(mode, width, maxQuestionRows);
  const action = (target: "confirm" | "cancel"): DialogAction => ({
    label: target === "confirm" ? confirmLabel : "esc:cancel",
    fg: target === "confirm" ? colors.red : undefined,
    hovered: hoveredConfirmAction === target,
    onClick: () =>
      target === "confirm"
        ? AppMessage.ClickedConfirm()
        : AppMessage.ClickedCancelConfirm(),
    onHover: AppMessage.HoveredConfirmAction({ target }),
    onLeave: AppMessage.HoveredConfirmAction({ target: null }),
  });
  return h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: colors.red,
      flexDirection: "column",
      width,
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
    })
    .title(title)
    .children(
      ...lines.map((text) => line(h, span(h, toSingleLine(text)))),
      dialogActions(h, [action("confirm"), action("cancel")], {
        // Narrow dialogs tighten the gap so both actions stay readable.
        gap: confirmLabel.length + "esc:cancel".length + 2 <= width - 4 ? 2 : 1,
        spaced: !compact,
      }),
    );
}

// --- PR menu ----------------------------------------------------------------

const modalBox = (h: H, title: string, width: number) =>
  h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: colors.accent,
      flexDirection: "column",
      width,
      flexShrink: 0,
      paddingLeft: 1,
      paddingRight: 1,
    })
    .title(title);

function prMenuBox(
  h: H,
  { state, hovered, pause }: PrMenuModel,
  spinnerFrame: number,
  layout: PrMenuLayout,
) {
  const { actions } = layout;
  const action = (
    target: "confirm" | "cancel",
    label: string,
  ): DialogAction => ({
    label,
    // Enter works once the label takes its color.
    fg:
      target === "cancel"
        ? undefined
        : pause?.input === "enter"
          ? colors.muted
          : colors.accent,
    hovered: hovered === target,
    onClick: (button) =>
      button === 0 ? AppMessage.ClickedPrMenuAction({ target }) : undefined,
    onHover: AppMessage.HoveredPrMenuAction({ target }),
    onLeave: AppMessage.HoveredPrMenuAction({ target: null }),
  });
  return modalBox(h, prMenuTitle(state), layout.width)
    .key("pr-menu")
    .children(
      ...layout.rows.map(({ cells }) =>
        h.box
          .key(cells[0]?.key ?? "")
          .style({ flexDirection: "row", gap: 2, height: 1, flexShrink: 0 })
          .children(
            ...cells.map(
              ({
                index,
                key,
                prefix,
                progress,
                text,
                tone,
                bold,
                disabled,
              }) => {
                const isHovered = !disabled && index === hovered;
                const fg = tone && colors[tone];
                const cell = line(
                  h,
                  span(
                    h,
                    progress
                      ? `${AGENT_SPINNER.charAt(spinnerFrame)} `
                      : prefix,
                    { fg, bold },
                  ),
                  span(h, text, {
                    fg,
                    bold: bold || isHovered,
                    underline: isHovered,
                  }),
                )
                  .key(key)
                  // A lone option takes clicks across the whole row.
                  .style({ flexGrow: cells.length === 1 ? 1 : 0 });
                return disabled
                  ? cell
                  : cell
                      .style({ selectable: false })
                      .on(
                        "mouseover",
                        AppMessage.HoveredPrMenuOption({ index }),
                      )
                      .on(
                        "mouseout",
                        AppMessage.HoveredPrMenuOption({ index: null }),
                      )
                      .on("mousedown", (event) =>
                        event.button === 0
                          ? AppMessage.ClickedPrMenuOption({ index })
                          : undefined,
                      );
              },
            ),
          ),
      ),
      actions &&
        dialogActions(
          h,
          [
            ...(actions.confirm ? [action("confirm", actions.confirm)] : []),
            ...(actions.cancel ? [action("cancel", actions.cancel)] : []),
          ],
          actions,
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
    label: string;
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
    options.label,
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
      fg: isSelected ? fg : options.hasSession ? colors.green : colors.muted,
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
      const prColors = isSelected ? SELECTED_PR_COLORS : colors;
      const segments = compactPrSegments(
        pr.number,
        presentation,
        maxWidth,
        expanded,
      );
      return line(
        h,
        ...segments.map((segment) =>
          span(h, segment.text, {
            bold:
              segment.kind === "number" ||
              segment.kind === "status" ||
              segment.tone === "red",
            fg:
              presentation.stale && segment.kind !== "number"
                ? prColors.muted
                : segment.tone
                  ? prColors[segment.tone]
                  : isSelected
                    ? "#001d20"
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
        span(
          h,
          indent +
            truncateBranch(prLine ?? item.label, maxWidth - indent.length),
          {
            fg: isSelected ? fg : colors[item.meta.tone ?? "muted"],
          },
        ),
      );
    }
    case "candidate-group":
      return line(
        h,
        span(
          h,
          truncateBranch(
            `     ${item.meta.linkOnly ? " " : item.meta.expanded ? "▾" : "▸"} ${item.label}`,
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
        label: row.branch,
        hasSession: false,
        isAttached: false,
        isSelected: false,
        isExpanded: true,
        maxWidth,
      });
    case "lifecycle-progress": {
      const repo = repos[row.repoIndex];
      const target = derived.cancellationTarget;
      const canCancel =
        target?.repoPath === repo?.repoPath &&
        (target?.worktreePath === undefined
          ? target?.branch === row.branch
          : target.worktreePath === row.worktreePath);
      return line(
        h,
        span(h, lifecycleProgressContent(row.phase, maxWidth, canCancel), {
          fg: colors.yellow,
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
          { fg: colors.yellow },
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
      const columns = prColumns(maxWidth);
      const showHeading =
        columns &&
        repo.worktrees.some(
          (wt) =>
            !wt.isDetached &&
            model.expandedWorkspaceKeys.has(
              workspaceIdentityKey(repo.repoPath, wt.branch),
            ) &&
            model.pr.associations.get(
              workspaceIdentityKey(repo.repoPath, wt.branch),
            )?.pr,
        );
      const suffixWidth = displayWidth(refreshSuffix + errorSuffix);
      const project = truncateBranch(
        repo.project,
        (showHeading ? columns.merge - 1 : maxWidth) - 1 - suffixWidth,
      );
      const nameWidth = 1 + displayWidth(project) + suffixWidth;
      const heading = showHeading
        ? " ".repeat(columns.merge - nameWidth) +
          "Merge".padEnd(columns.review - columns.merge) +
          "Review".padEnd(columns.checks - columns.review) +
          "Checks"
        : "";
      return line(
        h,
        span(h, " ", { fg }),
        span(h, project, { fg: isSelected ? fg : colors.yellow, bold: active }),
        span(h, refreshSuffix, { fg, dim: !active }),
        span(h, errorSuffix, {
          fg: isSelected ? fg : colors.yellow,
          bold: active,
        }),
        span(h, heading, { fg, dim: true }),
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
      const association = wt.isDetached
        ? undefined
        : model.pr.associations.get(workspaceKey);
      const panes = derived.panes.get(worktreeSessionName(repo.repoPath, wt));
      const isSelected = row.itemIndex === selectedIndex;
      return worktreeLine(h, {
        label: worktreeLabel(wt, derived.detachedPaths.has(wt.path)),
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
          ...worktreeLifecycleTarget(repo.repoPath, wt),
        }),
        hasExpandableData:
          !!association?.pr ||
          !!association?.link ||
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
  let dialogShown = false;
  for (const [index, row] of visible.entries()) {
    const rowIndex = offset + index;
    if (row.kind === "confirmation") {
      if (dialogShown) continue;
      dialogShown = true;
      if (derived.confirmationMode)
        elements.push(
          h.box
            .key("confirmation")
            .style({ flexShrink: 0 })
            .children(confirmBox(h, model, derived.confirmationMode)),
        );
      else if (model.prMenu && derived.prMenu)
        elements.push(
          prMenuBox(h, model.prMenu, model.agentSpinnerFrame, derived.prMenu),
        );
      continue;
    }
    const content = treeRowContent(h, row, ctx) ?? line(h);
    const clickable =
      row.itemIndex !== null &&
      !isInertTreeItem(derived.treeItems[row.itemIndex]);
    const selected =
      row.itemIndex !== null && row.itemIndex === model.nav.selectedIndex;
    let box = rowBox(h, selected).key(`row:${rowIndex}`);
    if (clickable && row.itemIndex !== null) {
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
    elements.push(box.children(content.style({ selectable: !clickable })));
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

const selectedAgentColors = {
  background: "#d7eff7",
  accent: "#00627a",
  text: "#132e40",
  muted: "#405b6c",
  green: "#13633c",
  yellow: "#804700",
  red: "#a12540",
  mauve: "#6932a0",
} as const;

const agentStates = {
  working: { marker: "●", label: "Working", tone: "yellow" },
  blocked: { marker: "◉", label: "Blocked", tone: "red" },
  idle: { marker: "○", label: "Idle", tone: "green" },
  unknown: { marker: "?", label: "Unknown", tone: "muted" },
} as const satisfies Record<
  AgentState,
  { marker: string; label: string; tone: PrTone }
>;

function agentWorkspaceSpans(
  h: H,
  model: AppModel,
  derived: Derived,
  item: AgentWorkspace,
  width: number,
  selected: boolean,
  hovered: boolean,
) {
  const tones = selected ? selectedAgentColors : colors;
  const branch = terminalSingleLine(
    worktreeLabel(item, derived.detachedPaths.has(item.worktreePath)),
  );
  const separator = item.isDetached
    ? " · "
    : model.nerdFont
      ? " \uf418 "
      : " ⎇ ";
  const project = truncateBranch(
    terminalSingleLine(item.project),
    Math.max(
      Math.floor((width - 1) * 0.4),
      width - 1 - displayWidth(separator + branch),
    ),
  );
  return [
    span(h, project, { fg: tones.accent, bold: true }),
    span(
      h,
      truncateBranch(separator + branch, width - displayWidth(project) - 1),
      {
        fg: selected ? tones.muted : tones.text,
        dim: !selected && !hovered,
        bold: hovered,
      },
    ),
  ];
}

function agentRow(
  h: H,
  model: AppModel,
  derived: Derived,
  row: Extract<AgentListRow, { kind: "agent" | "workspace" }>,
  active: boolean,
) {
  const { itemIndex } = row;
  const live =
    itemIndex === undefined ? undefined : derived.agentView.items[itemIndex];
  const itemId =
    live?.id ?? (row.kind === "workspace" ? row.workspaceKey : undefined);
  if (!itemId) return null;
  const part = row.kind === "workspace" ? "workspace" : row.part;
  const selected = itemIndex === derived.agentView.selectedIndex;
  const hovered = active && model.hoveredAgent?.itemId === itemId;
  const tones = selected ? selectedAgentColors : colors;
  const fg = tones.text;
  const pr = row.kind === "workspace" ? row.workspace.pr : undefined;
  const link = pr && agentPrLabel(pr, model.nerdFont);
  const linkWidth = link ? displayWidth(link.text) : 0;
  // Allow two cells each for project and branch, plus separator and margins.
  const showLink = link && model.width >= linkWidth + 9;
  const width = model.width - (showLink ? linkWidth : 0);
  const content = [span(h, hovered ? "▎" : " ", { fg: tones.accent })];
  const indent = part === "workspace" || width < 5 ? "" : "  ";
  if (indent) content.push(span(h, indent));
  const available = width - 1 - indent.length;
  if (row.kind === "workspace") {
    content.push(
      ...agentWorkspaceSpans(
        h,
        model,
        derived,
        row.workspace,
        width - (showLink ? 1 : 0),
        selected,
        hovered,
      ),
    );
  } else if (live && part === "title") {
    const title =
      live.observation.agent === "claude"
        ? live.title.replace(/^(✳\s+)?Claude Code$/u, "$1Claude")
        : live.title;
    content.push(
      span(h, truncateBranch(title || "Untitled", available), {
        fg,
        bold: true,
        dim: !title,
      }),
    );
  } else if (live) {
    const { observation } = live;
    const name = observation.agent === "claude" ? "Claude" : "Codex";
    const { marker, label, tone } = agentStates[live.state];
    const icon = isLiveWorkingAgent(live)
      ? AGENT_SPINNER.charAt(model.agentSpinnerFrame)
      : marker;
    const freshness =
      observation.freshness === "fresh" ? "" : ` (${observation.freshness})`;
    const compact =
      displayWidth(`${icon} ${label} · ${name}${freshness}`) > available;
    const state = truncateBranch(
      compact ? icon : `${icon} ${label}`,
      available,
    );
    const detail = `${compact ? " " : " · "}${name}${freshness}`;
    content.push(
      span(h, state, { fg: tones[tone], bold: selected || hovered }),
      span(h, truncateBranch(detail, available - displayWidth(state)), { fg }),
    );
  }
  // Sibling hit targets prevent a PR click from also counting as a pane click.
  const leave = AppMessage.HoveredAgentRow({ itemId: null });
  const text = line(h, ...content).style({ selectable: false, width });
  const body = live
    ? text
        .on("mouseover", AppMessage.HoveredAgentRow({ itemId }))
        .on("mouseout", leave)
        .on("mousedown", (payload) =>
          payload.button === 0
            ? AppMessage.ClickedAgentRow({ itemId, at: Date.now() })
            : undefined,
        )
    : text;
  const button =
    showLink && pr && row.kind === "workspace"
      ? line(
          h,
          span(h, link.text, {
            fg: tones[link.tone],
            bold: true,
            underline: hovered && model.hoveredAgent?.pr,
          }),
        )
          .style({ selectable: false, width: linkWidth })
          .on("mousedown", (payload) =>
            payload.button === 0
              ? AppMessage.ClickedAgentPr({
                  workspaceKey: row.workspaceKey,
                  prKey: prIdentity(pr),
                })
              : undefined,
          )
          .on("mouseover", AppMessage.HoveredAgentRow({ itemId, pr: true }))
          .on("mouseout", leave)
      : null;
  return rowBox(h, selected, selectedAgentColors.background)
    .key(`agent:${itemId}:${part}`)
    .children(body, button);
}

function agentsView(h: H, model: AppModel, derived: Derived) {
  const view = derived.agentView;
  const maxWidth = model.width;
  const active =
    model.mode.type === "Navigate" || model.mode.type === "Expanded";
  const progressRows = view.shownProgress.map((entry) => {
    const checkout = terminalSingleLine(
      worktreeLabel(
        entry,
        entry.worktreePath !== undefined &&
          derived.detachedPaths.has(entry.worktreePath),
      ),
    );
    const hint = entry === view.cancellationTarget ? WAIT_CANCEL_HINT : "";
    const phase = lifecyclePhaseLabel(entry.phase);
    const available = maxWidth - hint.length;
    // Long checkout names should leave the current phase visible.
    const labelWidth = Math.max(
      Math.floor(available / 3),
      available - displayWidth(phase) - 2,
    );
    const qualified = `${terminalSingleLine(entry.project)} / ${checkout}`;
    const label =
      displayWidth(qualified) <= labelWidth
        ? qualified
        : truncateBranch(checkout, labelWidth);
    return line(
      h,
      span(h, truncateBranch(`${label}: ${phase}`, available) + hint, {
        fg: colors.yellow,
      }),
    );
  });
  if (!view.rows.length)
    return h.box
      .style({ flexDirection: "column", flexShrink: 0 })
      .children(
        view.viewportRows > 0 &&
          line(
            h,
            span(h, " No running agents in registered projects", { dim: true }),
          ),
        ...progressRows,
      );
  const rows = visibleAgentRows(view);
  const elements = [];
  let dialogShown = false;
  for (const row of rows) {
    if (row.kind === "closeProgress") {
      const selected = row.itemIndex === view.selectedIndex;
      const tones = selected ? selectedAgentColors : colors;
      elements.push(
        rowBox(h, selected, selectedAgentColors.background)
          .key(`agent:${row.itemId}:close`)
          .children(
            line(
              h,
              span(
                h,
                lifecycleProgressContent(
                  row.entry.phase,
                  maxWidth,
                  row.entry === view.cancellationTarget,
                ),
                { fg: tones.yellow },
              ),
            ),
          ),
      );
      continue;
    }
    if (row.kind === "confirmation") {
      if (dialogShown) continue;
      dialogShown = true;
      if (view.confirmation) {
        const { mode, maxQuestionRows, compact } = view.confirmation;
        elements.push(
          confirmBox(h, model, mode, maxQuestionRows, compact).key(
            "agent-confirmation",
          ),
        );
      } else if (model.prMenu && derived.prMenu)
        elements.push(
          prMenuBox(h, model.prMenu, model.agentSpinnerFrame, derived.prMenu),
        );
      continue;
    }
    elements.push(agentRow(h, model, derived, row, active));
  }
  return h.box
    .style({ flexDirection: "column", flexShrink: 0 })
    .on("mousescroll", (payload) => {
      const delta = wheelDirection(payload.scroll);
      return delta === undefined
        ? undefined
        : AppMessage.ScrolledAgents({ delta });
    })
    .children(...elements, ...progressRows);
}

// --- Footer -----------------------------------------------------------------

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
  ["p", "PR actions"],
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
      line(h, span(h, key.padEnd(11), { fg: colors.accent }), span(h, text)),
    ),
    h.box
      .style({ marginTop: 1, height: 1 })
      .on("mousedown", AppMessage.ClickedCloseShortcuts())
      .children(
        line(h, span(h, "esc:close", { dim: true })).style({
          selectable: false,
        }),
      ),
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
        line(h, span(h, "/", { fg: colors.accent })),
        h.input
          .style({
            flexGrow: 1,
            textColor: colors.accent,
            cursorColor: colors.accent,
          })
          .value(model.searchQuery)
          .focused(true)
          .on("input", ({ value }) => AppMessage.UpdatedSearch({ value })),
      ),
      line(
        h,
        span(h, "esc:cancel  enter:done", {
          dim: true,
        }),
      ),
    );
  if (mode.type === "Navigate" || mode.type === "Expanded")
    return repoError
      ? line(h, span(h, `⚠ ${toSingleLine(repoError)}`, { fg: colors.yellow }))
      : null;
  return null;
}

function footer(h: H, model: AppModel, derived: Derived) {
  const { mode } = model;
  // Distinct keys remount the footer: the OpenTUI host does not clear a
  // removed `border` when it reuses a box.
  if (mode.type === "Shortcuts")
    return h.box.key("shortcuts").children(shortcutsModal(h, model));
  return h.box
    .key("status")
    .style({ flexDirection: "column", flexShrink: 0 })
    .children(
      model.tmuxError && !model.actionError
        ? line(h, span(h, toSingleLine(model.tmuxError), { fg: colors.yellow }))
        : null,
      model.actionError
        ? line(
            h,
            span(h, toSingleLine(model.actionError.message), {
              fg: colors.red,
            }),
          )
        : null,
      model.prOutcome
        ? line(h, span(h, model.prOutcome, { fg: colors.green }))
        : null,
      derived.removalStatus
        ? line(
            h,
            span(h, toSingleLine(derived.removalStatus), { fg: colors.yellow }),
          )
        : null,
      isConfirmMode(mode) ? null : statusBar(h, model, derived),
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
