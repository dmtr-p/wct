// effect/ui and @effect/ui-opentui are @stability experimental throughout.
import { OpenTui } from "@effect/ui-opentui";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Story } from "effect/ui/testing";
import {
  UpModal,
  UpModalEvents,
  UpModalMessage,
} from "../../../src/tui/modals/UpModal";
import { CTRL_ENTER } from "./keys";

const profiles = { width: 50, profileNames: ["dev", "review"] };
const noProfiles = { width: 50, profileNames: [] };

describe("UpModal update", () => {
  it.effect("submits the default profile with Auto-switch on", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      s.send(UpModalMessage.RequestedSubmit()).emitted(
        UpModalEvents.Submitted({ profile: undefined, autoSwitch: true }),
      );
    }),
  );

  it.effect("submits the highlighted named profile", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      s.send(UpModalMessage.PressedArrow({ direction: 1 }))
        .send(UpModalMessage.PressedArrow({ direction: 1 }))
        .send(UpModalMessage.PressedArrow({ direction: 1 }));
      assert.strictEqual(s.model.session.profile.index, 2);
      s.send(UpModalMessage.RequestedSubmit()).emitted(
        UpModalEvents.Submitted({ profile: "review", autoSwitch: true }),
      );
    }),
  );

  it.effect("filters profiles and blocks submit without a match", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      s.send(UpModalMessage.UpdatedProfileQuery({ query: "rev" }));
      s.send(UpModalMessage.RequestedSubmit()).emitted(
        UpModalEvents.Submitted({ profile: "review", autoSwitch: true }),
      );
      s.send(UpModalMessage.UpdatedProfileQuery({ query: "zzz" }));
      s.send(UpModalMessage.RequestedSubmit());
      assert.lengthOf(s.current.emitted, 0);
    }),
  );

  it.effect("cycles focus with Tab and Shift+Tab", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      assert.strictEqual(s.model.field, "profile");
      s.send(UpModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.field, "autoSwitch");
      s.send(UpModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.field, "submit");
      s.send(UpModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.field, "profile");
      s.send(UpModalMessage.PressedTab({ direction: -1 }));
      assert.strictEqual(s.model.field, "submit");
    }),
  );

  it.effect("skips the profile field when no profiles exist", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, noProfiles);
      s.send(UpModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.field, "submit");
      s.send(UpModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.field, "autoSwitch");
      s.send(UpModalMessage.PressedSpace());
      s.send(UpModalMessage.RequestedSubmit()).emitted(
        UpModalEvents.Submitted({ profile: undefined, autoSwitch: false }),
      );
    }),
  );

  it.effect("clicking the toggle focuses it and flips Auto-switch", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      s.send(UpModalMessage.ClickedAutoSwitch());
      assert.strictEqual(s.model.field, "autoSwitch");
      assert.isFalse(s.model.session.autoSwitch);
    }),
  );

  it.effect("clicking a profile selects and focuses it", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      s.send(UpModalMessage.PressedTab({ direction: 1 }));
      s.send(UpModalMessage.ClickedProfile({ index: 1 }));
      assert.strictEqual(s.model.field, "profile");
      s.send(UpModalMessage.RequestedSubmit()).emitted(
        UpModalEvents.Submitted({ profile: "dev", autoSwitch: true }),
      );
    }),
  );

  it.effect(
    "Space or Enter on Submit submits; a blocked Submit ignores clicks",
    () =>
      Effect.gen(function* () {
        const s = yield* Story.make(UpModal, profiles);
        s.send(UpModalMessage.UpdatedProfileQuery({ query: "zzz" })).send(
          UpModalMessage.ClickedSubmit(),
        );
        assert.strictEqual(s.model.field, "submit");
        assert.lengthOf(s.current.emitted, 0);
        s.send(UpModalMessage.UpdatedProfileQuery({ query: "" }));
        s.send(UpModalMessage.PressedSpace()).emitted(
          UpModalEvents.Submitted({ profile: undefined, autoSwitch: true }),
        );
        s.send(UpModalMessage.PressedEnter()).emitted(
          UpModalEvents.Submitted({ profile: undefined, autoSwitch: true }),
        );
      }),
  );

  it.effect("a filter edit after wheel scrolling reveals the selection", () =>
    Effect.gen(function* () {
      const many = { width: 50, profileNames: ["a1", "a2", "a3", "a4", "b5"] };
      const s = yield* Story.make(UpModal, many);
      s.send(UpModalMessage.ScrolledProfiles({ delta: 1 }));
      assert.strictEqual(s.model.session.profile.scroll, 1);
      assert.strictEqual(s.model.session.profile.index, 0);
      s.send(UpModalMessage.UpdatedProfileQuery({ query: "a" }));
      assert.strictEqual(s.model.session.profile.scroll, 0);
    }),
  );

  it.effect("Esc cancels", () =>
    Effect.gen(function* () {
      const s = yield* Story.make(UpModal, profiles);
      s.send(UpModalMessage.RequestedClose()).emitted(
        UpModalEvents.Cancelled(),
      );
    }),
  );
});

const HostMessage = UiSchema.TaggedEnum({
  EmittedUpModal: { event: UpModalEvents },
});

const Host = OpenTui.component({
  name: "UpModalHost",
  props: Schema.Struct({ profileNames: Schema.Array(Schema.String) }),
  model: Schema.Struct({ events: Schema.Array(UpModalEvents) }),
  message: HostMessage,
}).make({
  init: () => ({ events: [] }),
  update: {
    EmittedUpModal: ($, { event }) =>
      $.evolve({ events: (events) => [...events, event] }),
  },
  view: (h) =>
    h.box.children(
      UpModal(h, {
        props: { width: 50, profileNames: h.props.profileNames },
        onEmit: {
          Submitted: (event) => HostMessage.EmittedUpModal({ event }),
          Cancelled: (event) => HostMessage.EmittedUpModal({ event }),
        },
      }),
    ),
});

describe("UpModal terminal", () => {
  it.live("filters profiles by typing and submits with Ctrl+Enter", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        { profileNames: ["dev", "review"] },
        { width: 60, height: 20 },
      );
      const initial = app.captureFrame();
      assert.include(initial, "wct up");
      assert.include(initial, "▸ (default)");
      assert.include(initial, "1 of 3");
      assert.include(initial, "[x] Auto-switch");
      assert.include(initial, "esc:close");

      yield* app.typeText("rev");
      const filtered = app.captureFrame();
      assert.include(filtered, "rev");
      assert.include(filtered, "▸ review");
      assert.include(filtered, "1 of 1");

      yield* app.pressKey("\t");
      yield* app.pressKey(" ");
      assert.include(app.captureFrame(), "[ ] Auto-switch");

      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events, [
        UpModalEvents.Submitted({ profile: "review", autoSwitch: false }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("Esc emits Cancelled", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        { profileNames: [] },
        { width: 60, height: 20 },
      );
      yield* app.pressEscape;
      assert.deepStrictEqual(app.root.model()?.events, [
        UpModalEvents.Cancelled(),
      ]);
    }).pipe(Effect.scoped),
  );
});

describe("UpModal mouse", () => {
  const sevenProfiles = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"];

  it.live("the wheel scrolls profiles without moving the selection", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        { profileNames: sevenProfiles },
        { width: 60, height: 20 },
      );
      const frame = app.captureFrame();
      const row = frame.split("\n").findIndex((line) => line.includes("p2"));
      yield* Effect.promise(() => app.setup.mockMouse.scroll(10, row, "down"));
      yield* app.settle;
      const scrolled = app.captureFrame();
      assert.notInclude(scrolled, "(default)");
      assert.include(scrolled, "p5");
      assert.include(scrolled, "1 of 8");
      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events, [
        UpModalEvents.Submitted({ profile: undefined, autoSwitch: true }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("the scrollbar thumb follows the wheel on the list border", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        { profileNames: sevenProfiles },
        { width: 60, height: 20 },
      );
      const thumbRows = () =>
        app
          .captureFrame()
          .split("\n")
          .flatMap((line, row) => (line.includes("█") ? [row] : []));
      const top = thumbRows();
      const first = app
        .captureFrame()
        .split("\n")
        .findIndex((line) => line.includes("(default)"));
      assert.strictEqual(top[0], first);
      for (let i = 0; i < 3; i++)
        yield* Effect.promise(() =>
          app.setup.mockMouse.scroll(10, first, "down"),
        );
      yield* app.settle;
      const bottom = thumbRows();
      const last = app
        .captureFrame()
        .split("\n")
        .findIndex((line) => line.includes("p7"));
      assert.strictEqual(bottom.at(-1), last);
      assert.isAbove(bottom[0] ?? 0, top[0] ?? 0);
    }).pipe(Effect.scoped),
  );

  it.live("a horizontal wheel leaves the profile list where it is", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        { profileNames: sevenProfiles },
        { width: 60, height: 20 },
      );
      const frame = app.captureFrame();
      const row = frame.split("\n").findIndex((line) => line.includes("p2"));
      yield* Effect.promise(() => app.setup.mockMouse.scroll(10, row, "right"));
      yield* app.settle;
      assert.include(app.captureFrame(), "(default)");
    }).pipe(Effect.scoped),
  );

  it.live("clicking a profile option selects it", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        { profileNames: ["dev", "review"] },
        { width: 60, height: 20 },
      );
      yield* app.pressKey("\t");
      const frame = app.captureFrame();
      const row = frame
        .split("\n")
        .findIndex((line) => line.includes("review"));
      yield* app.click(10, row);
      assert.include(app.captureFrame(), "▸ review");
      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events, [
        UpModalEvents.Submitted({ profile: "review", autoSwitch: true }),
      ]);
    }).pipe(Effect.scoped),
  );
});
