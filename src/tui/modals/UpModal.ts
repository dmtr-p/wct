// effect/ui and @effect/ui-opentui are @stability experimental throughout.
import { OpenTui, OpenTuiSubscription } from "@effect/ui-opentui";
import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import {
  cycleField,
  Direction,
  HintRow,
  initialSessionOptions,
  isPlainEnter,
  isSpace,
  isSubmitShortcut,
  ModalFrame,
  moveProfile,
  resolveField,
  resolveSessionSubmit,
  scrollProfiles,
  selectProfile,
  type SessionField,
  sessionFields,
  SessionOptions,
  SessionOptionsSection,
  Subtitle,
  updateProfileQuery,
} from "./form";

export const UpModalProps = Schema.Struct({
  width: Schema.Int,
  profileNames: Schema.Array(Schema.String),
});
export type UpModalProps = typeof UpModalProps.Type;

const UpModalField = Schema.Literals(["profile", "autoSwitch", "submit"]);

export const UpModalModel = Schema.Struct({
  field: UpModalField,
  session: SessionOptions,
});
export type UpModalModel = typeof UpModalModel.Type;

export const UpModalMessage = UiSchema.TaggedEnum({
  PressedTab: { direction: Direction },
  PressedArrow: { direction: Direction },
  PressedEnter: {},
  PressedSpace: {},
  RequestedSubmit: {},
  RequestedClose: {},
  UpdatedProfileQuery: { query: Schema.String },
  ClickedProfile: { index: Schema.Int },
  ScrolledProfiles: { delta: Schema.Int },
  ClickedAutoSwitch: {},
  ClickedSubmit: {},
});
export type UpModalMessage = typeof UpModalMessage.Type;

export const UpModalEvents = UiSchema.TaggedEnum({
  Submitted: {
    profile: Schema.optional(Schema.String),
    autoSwitch: Schema.Boolean,
  },
  Cancelled: {},
});
export type UpModalEvents = typeof UpModalEvents.Type;

const UpModalDef = OpenTui.component({
  name: "UpModal",
  props: UpModalProps,
  model: UpModalModel,
  message: UpModalMessage,
  events: UpModalEvents,
});

const currentField = (props: UpModalProps, model: UpModalModel): SessionField =>
  resolveField(sessionFields(props.profileNames), model.field);

const submit = UpModalDef.update(($) => {
  const submission = resolveSessionSubmit(
    $.props.profileNames,
    $.model.session,
  );
  if (!submission.canSubmit) return $.model;
  return $.emit(
    UpModalEvents.Submitted({
      profile: submission.profile,
      autoSwitch: $.model.session.autoSwitch,
    }),
  );
});

const toggleAutoSwitch = UpModalDef.update(($) =>
  $.evolve({
    session: (session) => ({ ...session, autoSwitch: !session.autoSwitch }),
  }),
);

/** Maps a key to a message; keys without one reach the focused input. */
const keyMessage =
  (props: UpModalProps, model: UpModalModel) =>
  (key: OpenTui.KeyPayload): UpModalMessage | undefined => {
    if (key.key === "escape") return UpModalMessage.RequestedClose();
    if (isSubmitShortcut(key)) return UpModalMessage.RequestedSubmit();
    if (key.key === "tab") {
      return UpModalMessage.PressedTab({ direction: key.shift ? -1 : 1 });
    }
    const field = currentField(props, model);
    if (field === "profile" && (key.key === "up" || key.key === "down")) {
      return UpModalMessage.PressedArrow({
        direction: key.key === "up" ? -1 : 1,
      });
    }
    if (field === "submit" && isPlainEnter(key)) {
      return UpModalMessage.PressedEnter();
    }
    if (field !== "profile" && isSpace(key)) {
      return UpModalMessage.PressedSpace();
    }
    return undefined;
  };

export const UpModal = UpModalDef.make({
  init: () => ({ field: "profile", session: initialSessionOptions }),
  update: {
    PressedTab: ($, { direction }) =>
      $.evolve({
        field: cycleField(
          sessionFields($.props.profileNames),
          currentField($.props, $.model),
          direction,
        ),
      }),
    PressedArrow: ($, { direction }) =>
      $.evolve({
        session: moveProfile($.props.profileNames, $.model.session, direction),
      }),
    PressedEnter: ($) => $.combine(submit),
    PressedSpace: ($) => {
      const field = currentField($.props, $.model);
      if (field === "autoSwitch") return $.combine(toggleAutoSwitch);
      if (field === "submit") return $.combine(submit);
      return $.model;
    },
    RequestedSubmit: submit,
    RequestedClose: ($) => $.emit(UpModalEvents.Cancelled()),
    UpdatedProfileQuery: ($, { query }) =>
      $.evolve({
        session: updateProfileQuery(
          $.props.profileNames,
          $.model.session,
          query,
        ),
      }),
    ClickedProfile: ($, { index }) =>
      $.evolve({
        field: "profile",
        session: selectProfile($.props.profileNames, $.model.session, index),
      }),
    ScrolledProfiles: ($, { delta }) =>
      $.evolve({
        session: scrollProfiles($.props.profileNames, $.model.session, delta),
      }),
    ClickedAutoSwitch: ($) =>
      $.combine(($) => $.evolve({ field: "autoSwitch" }), toggleAutoSwitch),
    ClickedSubmit: ($) =>
      $.combine(($) => $.evolve({ field: "submit" }), submit),
  },
  subscriptions: ({ props, model }) => [
    OpenTuiSubscription.onKeyPress(keyMessage(props, model), {
      preventDefault: true,
    }),
  ],
  view: (h, model) => {
    const field = currentField(h.props, model);
    return ModalFrame(h, { title: "wct up", width: h.props.width }).children(
      Subtitle(h, "Start worktree session"),
      SessionOptionsSection(h, {
        profileNames: h.props.profileNames,
        state: model.session,
        focusedField: field,
        canSubmit: resolveSessionSubmit(h.props.profileNames, model.session)
          .canSubmit,
        onProfileQuery: (query) =>
          UpModalMessage.UpdatedProfileQuery({ query }),
        onProfileClick: (index) => UpModalMessage.ClickedProfile({ index }),
        onProfileScroll: (delta) => UpModalMessage.ScrolledProfiles({ delta }),
        onAutoSwitchClick: UpModalMessage.ClickedAutoSwitch(),
        onSubmitClick: UpModalMessage.ClickedSubmit(),
      }),
      HintRow(h, {
        hints: "tab:next  shift+tab:prev  ",
        escLabel: "esc:close",
        onEsc: UpModalMessage.RequestedClose(),
      }),
    );
  },
});
