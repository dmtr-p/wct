import { OpenTui, OpenTuiSubscription } from "@effect/ui-opentui";
import { TextAttributes } from "@opentui/core";
import { Effect, Schema } from "effect";
import { Command, Component, UiSchema } from "effect/ui";
import { OpenPrChoice } from "../../services/pr-model";
import { WorktreeService } from "../../services/worktree-service";
import { colors } from "../colors";
import {
  clampIndex,
  ControlText,
  cycleField,
  Direction,
  emptyList,
  FilterBox,
  filterItems,
  HintRow,
  initialSessionOptions,
  isPlainEnter,
  isSpace,
  isSubmitShortcut,
  type ListItem,
  ListRows,
  ListState,
  ModalFrame,
  moveListIndex,
  moveProfile,
  positionFooter,
  resolveField,
  resolveSessionSubmit,
  scrollList,
  scrollProfiles,
  selectListIndex,
  selectProfile,
  sessionFields,
  SessionOptions,
  SessionOptionsSection,
  Subtitle,
  TextField,
  updateProfileQuery,
} from "./form";

export const OpenModalResult = Schema.Struct({
  branch: Schema.String,
  base: Schema.optional(Schema.String),
  pr: Schema.optional(Schema.String),
  prBaseRepository: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.String),
  existing: Schema.Boolean,
  noAttach: Schema.Boolean,
});
export type OpenModalResult = typeof OpenModalResult.Type;

export const OpenModalProps = Schema.Struct({
  width: Schema.Int,
  defaultBase: Schema.String,
  profileNames: Schema.Array(Schema.String),
  repoPath: Schema.String,
  hasMore: Schema.optional(Schema.Boolean),
  pickerError: Schema.optional(Schema.String),
  prList: Schema.Array(OpenPrChoice),
  isRefreshing: Schema.Boolean,
});
export type OpenModalProps = typeof OpenModalProps.Type;

const OpenModalStep = Schema.Literals([
  "selector",
  "newBranch",
  "fromPR",
  "existingBranch",
]);
type OpenModalStep = typeof OpenModalStep.Type;

const OpenModalField = Schema.Literals([
  "branch",
  "base",
  "prList",
  "branchList",
  "profile",
  "autoSwitch",
  "submit",
]);
type OpenModalField = typeof OpenModalField.Type;

const OpenModalList = Schema.Literals(["pr", "branch", "profile"]);

const OpenModalModel = Schema.Struct({
  step: OpenModalStep,
  selectorIndex: Schema.Int,
  field: OpenModalField,
  branch: Schema.String,
  base: Schema.String,
  prs: ListState,
  branches: Schema.Array(Schema.String),
  branchList: ListState,
  session: SessionOptions,
});
type OpenModalModel = typeof OpenModalModel.Type;

export const OpenModalMessage = UiSchema.TaggedEnum({
  PressedTab: { direction: Direction },
  PressedArrow: { direction: Direction },
  PressedEnter: {},
  PressedSpace: {},
  RequestedSubmit: {},
  RequestedBack: {},
  RequestedClose: {},
  ClickedMode: { index: Schema.Int },
  ClickedField: { field: OpenModalField },
  ClickedRow: { list: OpenModalList, index: Schema.Int },
  ScrolledList: { list: OpenModalList, delta: Schema.Int },
  ClickedAutoSwitch: {},
  ClickedSubmit: {},
  UpdatedBranch: { value: Schema.String },
  UpdatedBase: { value: Schema.String },
  UpdatedFilter: { list: OpenModalList, query: Schema.String },
  SucceededListBranches: { branches: Schema.Array(Schema.String) },
  FailedListBranches: {},
});
export type OpenModalMessage = typeof OpenModalMessage.Type;

export const OpenModalEvents = UiSchema.TaggedEnum({
  Submitted: { result: OpenModalResult },
  Cancelled: {},
  RequestedPrRefresh: {
    full: Schema.Boolean,
    more: Schema.optional(Schema.Boolean),
  },
});
export type OpenModalEvents = typeof OpenModalEvents.Type;

/** Lists local branches; a failure leaves the Existing Branch list empty. */
export class ListBranches extends Command.Service<ListBranches>()(
  "wct/tui/ListBranches",
  {
    args: { repoPath: Schema.String },
    success: OpenModalMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const worktrees = yield* WorktreeService;
      return ({ repoPath }) =>
        worktrees.listBranches(repoPath).pipe(
          Effect.match({
            onSuccess: (branches) =>
              OpenModalMessage.SucceededListBranches({ branches }),
            onFailure: () => OpenModalMessage.FailedListBranches(),
          }),
        );
    }),
  );
}

const MODES: readonly {
  readonly label: string;
  readonly step: OpenModalStep;
}[] = [
  { label: "New Branch", step: "newBranch" },
  { label: "Open from PR", step: "fromPR" },
  { label: "Existing Branch", step: "existingBranch" },
];

const STEP_TITLES: Record<OpenModalStep, string> = {
  selector: "Open Worktree",
  newBranch: "Open Worktree — New Branch",
  fromPR: "Open Worktree — From PR",
  existingBranch: "Open Worktree — Existing Branch",
};

const STEP_SUBTITLES: Record<Exclude<OpenModalStep, "selector">, string> = {
  newBranch: "New Branch",
  fromPR: "Open from PR",
  existingBranch: "Existing Branch",
};

const REFRESH_VALUE = "__refresh__";

function stepFields(
  step: OpenModalStep,
  profileNames: readonly string[],
): readonly OpenModalField[] {
  const session = sessionFields(profileNames);
  switch (step) {
    case "selector":
      return [];
    case "newBranch":
      return ["branch", "base", ...session];
    case "fromPR":
      return ["prList", ...session];
    case "existingBranch":
      return ["branchList", ...session];
  }
}

function currentField(
  props: OpenModalProps,
  model: OpenModalModel,
): OpenModalField {
  return resolveField(stepFields(model.step, props.profileNames), model.field);
}

function prItems(props: OpenModalProps, model: OpenModalModel) {
  return filterItems(
    props.prList.map((pr) => ({
      label: `#${pr.number} ${pr.headRefName}`,
      value: String(pr.number),
      description: pr.title,
    })),
    model.prs.query,
  );
}

function prSelection(props: OpenModalProps, model: OpenModalModel) {
  const prs = prItems(props, model);
  const moreRow = props.hasMore && !props.isRefreshing ? prs.length : -1;
  const refreshRow = prs.length + (moreRow >= 0 ? 1 : 0);
  const selectableCount = props.isRefreshing
    ? Math.max(1, prs.length)
    : refreshRow + 1;
  const selected = clampIndex(model.prs.index, selectableCount);
  return {
    prs,
    moreRow,
    refreshRow,
    selected,
    selectableCount,
    onRefreshRow: selected === refreshRow,
  };
}

function branchItems(model: OpenModalModel): readonly ListItem[] {
  return filterItems(
    model.branches.map((branch) => ({ label: branch, value: branch })),
    model.branchList.query,
  );
}

/** What Submit would emit for the current step, or `undefined` when blocked. */
function submission(
  props: OpenModalProps,
  model: OpenModalModel,
): OpenModalResult | undefined {
  const session = resolveSessionSubmit(props.profileNames, model.session);
  if (!session.canSubmit) return undefined;
  const noAttach = !model.session.autoSwitch;
  switch (model.step) {
    case "selector":
      return undefined;
    case "newBranch": {
      const branch = model.branch.trim();
      if (!branch) return undefined;
      return {
        branch,
        base: model.base.trim() || undefined,
        profile: session.profile,
        existing: false,
        noAttach,
      };
    }
    case "fromPR": {
      const { prs, selected, onRefreshRow } = prSelection(props, model);
      if (onRefreshRow) return undefined;
      const item = prs[selected];
      const pr = props.prList.find((p) => String(p.number) === item?.value);
      if (!pr) return undefined;
      return {
        branch: pr.headRefName,
        pr: String(pr.number),
        prBaseRepository: pr.baseRepository,
        profile: session.profile,
        existing: false,
        noAttach,
      };
    }
    case "existingBranch": {
      const branches = branchItems(model);
      const selected =
        branches[clampIndex(model.branchList.index, branches.length)];
      if (!selected) return undefined;
      return {
        branch: selected.value,
        profile: session.profile,
        existing: true,
        noAttach,
      };
    }
  }
}

const OpenModalDef = OpenTui.component({
  name: "OpenModal",
  props: OpenModalProps,
  model: OpenModalModel,
  message: OpenModalMessage,
  events: OpenModalEvents,
});

const initialModel = (props: OpenModalProps): OpenModalModel => ({
  step: "selector",
  selectorIndex: 0,
  field: "branch",
  branch: "",
  base: props.defaultBase,
  prs: emptyList,
  branches: [],
  branchList: emptyList,
  session: initialSessionOptions,
});

const enterStep = (step: OpenModalStep) =>
  OpenModalDef.update(($) => {
    const fresh: OpenModalModel = {
      ...initialModel($.props),
      selectorIndex: $.model.selectorIndex,
      step,
      field: stepFields(step, $.props.profileNames)[0] ?? "branch",
    };
    if (step === "fromPR")
      return $.set(fresh).emit(
        OpenModalEvents.RequestedPrRefresh({ full: false }),
      );
    return step === "existingBranch"
      ? $.set(fresh).run(ListBranches.make({ repoPath: $.props.repoPath }))
      : $.set(fresh);
  });

const submit = OpenModalDef.update(($) => {
  const result = submission($.props, $.model);
  return result === undefined
    ? $.model
    : $.emit(OpenModalEvents.Submitted({ result }));
});

const requestPage = OpenModalDef.update(($) => {
  if ($.props.isRefreshing) return $.model;
  const { selected, moreRow, refreshRow } = prSelection($.props, $.model);
  if (selected === moreRow)
    return $.emit(
      OpenModalEvents.RequestedPrRefresh({ full: false, more: true }),
    );
  return selected === refreshRow
    ? $.emit(OpenModalEvents.RequestedPrRefresh({ full: true }))
    : $.model;
});

const toggleAutoSwitch = OpenModalDef.update(($) =>
  $.evolve({
    session: (session) => ({ ...session, autoSwitch: !session.autoSwitch }),
  }),
);

const pressedArrow = OpenModalDef.update("PressedArrow", ($, { direction }) => {
  if ($.model.step === "selector") {
    return $.evolve({
      selectorIndex: clampIndex(
        $.model.selectorIndex + direction,
        MODES.length,
      ),
    });
  }
  switch (currentField($.props, $.model)) {
    case "prList": {
      const { selected, selectableCount } = prSelection($.props, $.model);
      return $.evolve({
        prs: moveListIndex(
          { ...$.model.prs, index: selected },
          direction,
          selectableCount,
        ),
      });
    }
    case "branchList":
      return $.evolve({
        branchList: moveListIndex(
          $.model.branchList,
          direction,
          branchItems($.model).length,
        ),
      });
    case "profile":
      return $.evolve({
        session: moveProfile($.props.profileNames, $.model.session, direction),
      });
    case "branch":
    case "base":
    case "autoSwitch":
    case "submit":
      return $.model;
  }
});

const pressedEnter = OpenModalDef.update("PressedEnter", ($) => {
  if ($.model.step === "selector") {
    const mode = MODES[$.model.selectorIndex] ?? MODES[0];
    return mode === undefined ? $.model : $.combine(enterStep(mode.step));
  }
  switch (currentField($.props, $.model)) {
    case "prList":
      return $.combine(requestPage);
    case "submit":
      return $.combine(submit);
    case "branch":
    case "base":
    case "branchList":
    case "profile":
    case "autoSwitch":
      return $.model;
  }
});

const clickedRow = OpenModalDef.update("ClickedRow", ($, { list, index }) => {
  switch (list) {
    case "pr": {
      const { refreshRow, moreRow, selected, selectableCount } = prSelection(
        $.props,
        $.model,
      );
      if ((index === refreshRow || index === moreRow) && selected === index) {
        return $.combine(($) => $.evolve({ field: "prList" }), requestPage);
      }
      return $.evolve({
        field: "prList",
        prs: selectListIndex($.model.prs, index, selectableCount),
      });
    }
    case "branch":
      return $.evolve({
        field: "branchList",
        branchList: selectListIndex(
          $.model.branchList,
          index,
          branchItems($.model).length,
        ),
      });
    case "profile":
      return $.evolve({
        field: "profile",
        session: selectProfile($.props.profileNames, $.model.session, index),
      });
  }
});

const scrolledList = OpenModalDef.update(
  "ScrolledList",
  ($, { list, delta }) => {
    switch (list) {
      case "pr":
        return $.evolve({
          prs: scrollList(
            $.model.prs,
            delta,
            prSelection($.props, $.model).refreshRow + 1,
          ),
        });
      case "branch":
        return $.evolve({
          branchList: scrollList(
            $.model.branchList,
            delta,
            branchItems($.model).length,
          ),
        });
      case "profile":
        return $.evolve({
          session: scrollProfiles($.props.profileNames, $.model.session, delta),
        });
    }
  },
);

const updatedFilter = OpenModalDef.update(
  "UpdatedFilter",
  ($, { list, query }) => {
    switch (list) {
      case "pr":
        return $.evolve({ prs: { query, index: 0, scroll: 0 } });
      case "branch":
        return $.evolve({ branchList: { query, index: 0, scroll: 0 } });
      case "profile":
        return $.evolve({
          session: updateProfileQuery(
            $.props.profileNames,
            $.model.session,
            query,
          ),
        });
    }
  },
);

const keyMessage =
  (props: OpenModalProps, model: OpenModalModel) =>
  (key: OpenTui.KeyPayload): OpenModalMessage | undefined => {
    const arrow =
      key.key === "up" || key.key === "down"
        ? OpenModalMessage.PressedArrow({
            direction: key.key === "up" ? -1 : 1,
          })
        : undefined;
    if (model.step === "selector") {
      if (key.key === "escape") return OpenModalMessage.RequestedClose();
      if (isPlainEnter(key)) return OpenModalMessage.PressedEnter();
      return arrow;
    }
    if (key.key === "escape") return OpenModalMessage.RequestedBack();
    if (isSubmitShortcut(key)) return OpenModalMessage.RequestedSubmit();
    if (key.key === "tab") {
      return OpenModalMessage.PressedTab({ direction: key.shift ? -1 : 1 });
    }
    const field = currentField(props, model);
    switch (field) {
      case "prList":
        return (
          arrow ??
          (isPlainEnter(key) ? OpenModalMessage.PressedEnter() : undefined)
        );
      case "branchList":
      case "profile":
        return arrow;
      case "autoSwitch":
        return isSpace(key) ? OpenModalMessage.PressedSpace() : undefined;
      case "submit":
        return isSpace(key) || isPlainEnter(key)
          ? OpenModalMessage.PressedEnter()
          : undefined;
      case "branch":
      case "base":
        return undefined;
    }
  };

const selectorView = OpenModalDef.fragment((h, model: OpenModalModel) =>
  h.box
    .style({
      border: true,
      borderStyle: "rounded",
      borderColor: colors.accent,
      titleColor: colors.accent,
      bottomTitle: `${model.selectorIndex + 1} of ${MODES.length}`,
      bottomTitleAlignment: "right",
      flexDirection: "column",
      flexShrink: 0,
    })
    .title("Select mode")
    .children(
      MODES.map((mode, index) => {
        const selected = index === model.selectorIndex;
        return h.box
          .key(mode.step)
          .style({ height: 1 })
          .on("mousedown", OpenModalMessage.ClickedMode({ index }))
          .children(
            ControlText(h)
              .style({
                fg: selected ? colors.accent : colors.text,
                attributes: selected ? TextAttributes.BOLD : TextAttributes.DIM,
              })
              .children(`${selected ? "▸ " : "  "}${mode.label}`),
          );
      }),
    ),
);

const sessionView = OpenModalDef.fragment(
  (h, model: OpenModalModel, field: OpenModalField) =>
    SessionOptionsSection(h, {
      profileNames: h.props.profileNames,
      state: model.session,
      focusedField: field,
      canSubmit: submission(h.props, model) !== undefined,
      onProfileQuery: (query) =>
        OpenModalMessage.UpdatedFilter({ list: "profile", query }),
      onProfileClick: (index) =>
        OpenModalMessage.ClickedRow({ list: "profile", index }),
      onProfileScroll: (delta) =>
        OpenModalMessage.ScrolledList({ list: "profile", delta }),
      onAutoSwitchClick: OpenModalMessage.ClickedAutoSwitch(),
      onSubmitClick: OpenModalMessage.ClickedSubmit(),
    }),
);

const newBranchView = OpenModalDef.fragment(
  (h, model: OpenModalModel, field: OpenModalField) => [
    TextField(h, {
      label: "Branch",
      value: model.branch,
      focused: field === "branch",
      onInput: (value) => OpenModalMessage.UpdatedBranch({ value }),
      onClick: OpenModalMessage.ClickedField({ field: "branch" }),
    }).key("branch"),
    TextField(h, {
      label: "Base",
      value: model.base,
      focused: field === "base",
      onInput: (value) => OpenModalMessage.UpdatedBase({ value }),
      onClick: OpenModalMessage.ClickedField({ field: "base" }),
    }).key("base"),
  ],
);

const fromPrView = OpenModalDef.fragment(
  (h, model: OpenModalModel, field: OpenModalField) => {
    const { prs, selected } = prSelection(h.props, model);
    const items: readonly ListItem[] = [
      ...prs,
      ...(h.props.hasMore && !h.props.isRefreshing
        ? [{ label: "↓ Load more PRs", value: "__more__" }]
        : []),
      {
        label: h.props.isRefreshing ? "↻ Loading..." : "↻ Refresh PRs",
        value: REFRESH_VALUE,
      },
    ];
    return FilterBox(h, {
      title: "Select PR",
      footer: positionFooter(selected, items.length),
      focused: field === "prList",
      query: model.prs.query,
      onQuery: (query) => OpenModalMessage.UpdatedFilter({ list: "pr", query }),
      onScroll: (delta) => OpenModalMessage.ScrolledList({ list: "pr", delta }),
    })
      .key("prList")
      .children(
        ListRows(h, {
          items,
          list: { ...model.prs, index: selected },
          focused: field === "prList",
          onClick: (index) =>
            OpenModalMessage.ClickedRow({ list: "pr", index }),
        }),
      );
  },
);

const existingBranchView = OpenModalDef.fragment(
  (h, model: OpenModalModel, field: OpenModalField) => {
    const branches = branchItems(model);
    return FilterBox(h, {
      title: "Select Branch",
      footer: positionFooter(model.branchList.index, branches.length),
      focused: field === "branchList",
      query: model.branchList.query,
      onQuery: (query) =>
        OpenModalMessage.UpdatedFilter({ list: "branch", query }),
      onScroll: (delta) =>
        OpenModalMessage.ScrolledList({ list: "branch", delta }),
    })
      .key("branchList")
      .children(
        ListRows(h, {
          items: branches,
          list: model.branchList,
          focused: field === "branchList",
          onClick: (index) =>
            OpenModalMessage.ClickedRow({ list: "branch", index }),
          emptyLabel: " No matches",
        }),
      );
  },
);

const OpenModalNoDeps = OpenModalDef.make({
  init: ($) => $.set(initialModel($.props)),
  update: {
    PressedTab: ($, { direction }) =>
      $.evolve({
        field: cycleField(
          stepFields($.model.step, $.props.profileNames),
          currentField($.props, $.model),
          direction,
        ),
      }),
    PressedArrow: pressedArrow,
    PressedEnter: pressedEnter,
    PressedSpace: ($) =>
      currentField($.props, $.model) === "autoSwitch"
        ? $.combine(toggleAutoSwitch)
        : $.model,
    RequestedSubmit: submit,
    RequestedBack: ($) => $.evolve({ step: "selector" }),
    RequestedClose: ($) => $.emit(OpenModalEvents.Cancelled()),
    ClickedMode: ($, { index }) => {
      const mode = MODES[index];
      if (mode === undefined) return $.model;
      return $.combine(
        ($) => $.evolve({ selectorIndex: index }),
        enterStep(mode.step),
      );
    },
    ClickedField: ($, { field }) => $.evolve({ field }),
    ClickedRow: clickedRow,
    ScrolledList: scrolledList,
    ClickedAutoSwitch: ($) =>
      $.combine(($) => $.evolve({ field: "autoSwitch" }), toggleAutoSwitch),
    ClickedSubmit: ($) =>
      $.combine(($) => $.evolve({ field: "submit" }), submit),
    UpdatedBranch: ($, { value }) => $.evolve({ branch: value }),
    UpdatedBase: ($, { value }) => $.evolve({ base: value }),
    UpdatedFilter: updatedFilter,
    SucceededListBranches: ($, { branches }) =>
      $.evolve({
        branches,
        branchList: (list) =>
          selectListIndex(
            list,
            list.index,
            branchItems({ ...$.model, branches }).length,
          ),
      }),
    FailedListBranches: ($) => $.evolve({ branches: [] }),
  },
  subscriptions: ({ props, model }) => [
    OpenTuiSubscription.onKeyPress(keyMessage(props, model), {
      preventDefault: true,
    }),
  ],
  view: (h, model) => {
    const field = currentField(h.props, model);
    const updating = h.props.isRefreshing ? " ↻ Updating…" : "";
    const step = model.step;
    return ModalFrame(h, {
      title: `${STEP_TITLES[step]}${updating}`,
      width: h.props.width,
    }).children(
      step === "selector"
        ? selectorView(h, model)
        : [
            Subtitle(
              h,
              step === "fromPR" && h.props.pickerError
                ? h.props.pickerError
                : STEP_SUBTITLES[step],
            ),
            ...(step === "newBranch" ? newBranchView(h, model, field) : []),
            step === "fromPR" ? fromPrView(h, model, field) : null,
            step === "existingBranch"
              ? existingBranchView(h, model, field)
              : null,
            ...sessionView(h, model, field),
          ],
      HintRow(h, {
        hints:
          step === "selector"
            ? "↑↓:select  enter:confirm  "
            : "tab:next  shift+tab:prev  ",
        escLabel: step === "selector" ? "esc:close" : "esc:back",
        onEsc:
          step === "selector"
            ? OpenModalMessage.RequestedClose()
            : OpenModalMessage.RequestedBack(),
      }),
    );
  },
});

export const OpenModal = OpenModalNoDeps.pipe(
  Component.provide(ListBranches.layer),
);
