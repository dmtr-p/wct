import { OpenTui } from "@effect/ui-opentui";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Layer, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Story } from "effect/ui/testing";
import { BunServices } from "../../../src/effect/runtime";
import type { OpenPrChoice } from "../../../src/services/pr-model";
import {
  liveWorktreeService,
  makeWorktreeService,
  WorktreeService,
} from "../../../src/services/worktree-service";
import {
  ListBranches,
  OpenModal,
  OpenModalEvents,
  OpenModalMessage,
  type OpenModalProps,
} from "../../../src/tui/modals/OpenModal";
import { BACKSPACE, CTRL_ENTER } from "./keys";

const prList: readonly OpenPrChoice[] = [
  { number: 1, title: "First PR", state: "OPEN", headRefName: "feat-1" },
  {
    number: 2,
    title: "Second PR",
    state: "OPEN",
    headRefName: "feat-2",
    baseRepository: "owner/repo",
  },
];

const props: OpenModalProps = {
  width: 60,
  defaultBase: "main",
  profileNames: [],
  repoPath: "/repo",
  prList,
  isRefreshing: false,
};

const refresh = OpenModalEvents.RequestedPrRefresh({ full: false });
const back = OpenModalMessage.RequestedBack();
const down = OpenModalMessage.PressedArrow({ direction: 1 });
const up = OpenModalMessage.PressedArrow({ direction: -1 });
const enter = OpenModalMessage.PressedEnter();
const tab = OpenModalMessage.PressedTab({ direction: 1 });
const shiftTab = OpenModalMessage.PressedTab({ direction: -1 });
const submit = OpenModalMessage.RequestedSubmit();

const open = (overrides: Partial<OpenModalProps> = {}) =>
  Story.make(OpenModal, { ...props, ...overrides });

describe("OpenModal update", () => {
  it.effect(
    "requests PRs only when entering From PR and loads more on demand",
    () =>
      Effect.gen(function* () {
        const s = yield* open({ hasMore: true });
        assert.lengthOf(s.current.emitted, 0);
        s.send(down).send(enter).emitted(refresh);
        s.send(down)
          .send(down)
          .send(enter)
          .emitted(
            OpenModalEvents.RequestedPrRefresh({ full: false, more: true }),
          );
      }),
  );

  it.effect("Esc closes from the selector and goes back from a form", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(enter);
      assert.strictEqual(s.model.step, "newBranch");
      s.send(back);
      assert.strictEqual(s.model.step, "selector");
      s.send(OpenModalMessage.RequestedClose()).emitted(
        OpenModalEvents.Cancelled(),
      );
    }),
  );

  it.effect("submits a new branch with its base and profile", () =>
    Effect.gen(function* () {
      const s = yield* open({ profileNames: ["dev"] });
      s.send(enter)
        .send(OpenModalMessage.UpdatedBranch({ value: " feature-x " }))
        .send(OpenModalMessage.UpdatedBase({ value: "develop" }))
        .send(OpenModalMessage.UpdatedFilter({ list: "profile", query: "dev" }))
        .send(OpenModalMessage.ClickedAutoSwitch())
        .send(submit)
        .emitted(
          OpenModalEvents.Submitted({
            result: {
              branch: "feature-x",
              base: "develop",
              profile: "dev",
              existing: false,
              noAttach: true,
            },
          }),
        );
    }),
  );

  it.effect("does not submit an empty branch or an empty base", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(enter).send(submit);
      assert.lengthOf(s.current.emitted, 0);
      s.send(OpenModalMessage.UpdatedBranch({ value: "x" }))
        .send(OpenModalMessage.UpdatedBase({ value: "  " }))
        .send(submit)
        .emitted(
          OpenModalEvents.Submitted({
            result: {
              branch: "x",
              base: undefined,
              profile: undefined,
              existing: false,
              noAttach: false,
            },
          }),
        );
    }),
  );

  it.effect("cycles fields with Tab and Shift+Tab", () =>
    Effect.gen(function* () {
      const s = yield* open({ profileNames: ["dev"] });
      s.send(enter);
      const fields = [s.model.field];
      for (let i = 0; i < 5; i++) fields.push(s.send(tab).model.field);
      assert.deepStrictEqual(fields, [
        "branch",
        "base",
        "profile",
        "autoSwitch",
        "submit",
        "branch",
      ]);
      assert.strictEqual(s.send(shiftTab).model.field, "submit");
    }),
  );

  it.effect("re-entering a form starts it over", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(enter).send(OpenModalMessage.UpdatedBranch({ value: "x" }));
      s.send(back).send(enter);
      assert.strictEqual(s.model.branch, "");
      assert.strictEqual(s.model.base, "main");
    }),
  );

  it.effect("submits the filtered PR", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(down).send(enter).emitted(refresh);
      assert.strictEqual(s.model.step, "fromPR");
      s.send(OpenModalMessage.UpdatedFilter({ list: "pr", query: "2" }))
        .send(submit)
        .emitted(
          OpenModalEvents.Submitted({
            result: {
              branch: "feat-2",
              pr: "2",
              prBaseRepository: "owner/repo",
              profile: undefined,
              existing: false,
              noAttach: false,
            },
          }),
        );
    }),
  );

  it.effect("Enter on the refresh row requests a full refresh", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(down)
        .send(enter)
        .emitted(refresh)
        .send(down)
        .send(down)
        .send(down);
      assert.strictEqual(s.model.prs.index, 2);
      s.send(submit);
      assert.lengthOf(s.current.emitted, 0);
      s.send(enter).emitted(OpenModalEvents.RequestedPrRefresh({ full: true }));
      s.send(up).send(enter);
      assert.lengthOf(s.current.emitted, 0);
    }),
  );

  it.effect("a second click on the selected refresh row refreshes", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(down).send(enter).emitted(refresh);
      const click = OpenModalMessage.ClickedRow({ list: "pr", index: 2 });
      s.send(click);
      assert.strictEqual(s.model.prs.index, 2);
      assert.lengthOf(s.current.emitted, 0);
      s.send(click).emitted(OpenModalEvents.RequestedPrRefresh({ full: true }));
    }),
  );

  it.effect("the refresh row can't be selected while refreshing", () =>
    Effect.gen(function* () {
      const s = yield* open({ isRefreshing: true });
      s.send(down).send(enter).emitted(refresh).send(down).send(down);
      assert.strictEqual(s.model.prs.index, 1);
      s.send(enter);
      assert.lengthOf(s.current.emitted, 0);
      s.send(submit).emitted(
        OpenModalEvents.Submitted({
          result: {
            branch: "feat-2",
            pr: "2",
            prBaseRepository: "owner/repo",
            profile: undefined,
            existing: false,
            noAttach: false,
          },
        }),
      );
    }),
  );

  it.effect("loads, filters and submits an existing branch", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(down).send(down).send(enter);
      s.expectExact(ListBranches.make({ repoPath: "/repo" }));
      s.send(submit);
      assert.lengthOf(s.current.emitted, 0);
      s.resolve(
        ListBranches,
        OpenModalMessage.SucceededListBranches({
          branches: ["main", "feature-a", "feature-b"],
        }),
      );
      s.send(OpenModalMessage.UpdatedFilter({ list: "branch", query: "feat" }))
        .send(down)
        .send(down)
        .send(submit)
        .emitted(
          OpenModalEvents.Submitted({
            result: {
              branch: "feature-b",
              profile: undefined,
              existing: true,
              noAttach: false,
            },
          }),
        );
    }),
  );

  it.effect("a failed branch listing leaves an empty list", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(down).send(down).send(enter);
      s.resolve(ListBranches, OpenModalMessage.FailedListBranches());
      assert.deepStrictEqual(s.model.branches, []);
      s.send(submit);
      assert.lengthOf(s.current.emitted, 0);
    }),
  );

  it.effect("a profile filter without matches blocks submit", () =>
    Effect.gen(function* () {
      const s = yield* open({ profileNames: ["dev"] });
      s.send(enter)
        .send(OpenModalMessage.UpdatedBranch({ value: "x" }))
        .send(OpenModalMessage.UpdatedFilter({ list: "profile", query: "zz" }))
        .send(submit);
      assert.lengthOf(s.current.emitted, 0);
    }),
  );

  it.effect("an empty PR list submits nothing", () =>
    Effect.gen(function* () {
      const s = yield* open({ prList: [] });
      s.send(down).send(enter).emitted(refresh).send(submit);
      assert.lengthOf(s.current.emitted, 0);
      s.send(enter).emitted(OpenModalEvents.RequestedPrRefresh({ full: true }));
    }),
  );

  it.effect(
    "wheel scrolling reveals Refresh below Load more with four PRs",
    () =>
      Effect.gen(function* () {
        const s = yield* open({ prList: manyPrs.slice(0, 4), hasMore: true });
        s.send(down).send(enter).emitted(refresh);
        s.send(OpenModalMessage.ScrolledList({ list: "pr", delta: 1 }));
        assert.strictEqual(s.model.prs.scroll, 1);
      }),
  );

  it.effect(
    "filtered picker actions respond to clicks without submitting a PR",
    () =>
      Effect.gen(function* () {
        const s = yield* open({ hasMore: true });
        s.send(down).send(enter).emitted(refresh);
        s.send(OpenModalMessage.UpdatedFilter({ list: "pr", query: "feat-2" }));
        const click = (index: number) =>
          OpenModalMessage.ClickedRow({ list: "pr", index });
        s.send(click(1)).send(submit);
        assert.lengthOf(s.current.emitted, 0);
        s.send(click(1)).emitted(
          OpenModalEvents.RequestedPrRefresh({ full: false, more: true }),
        );
        s.send(click(2)).send(submit);
        assert.lengthOf(s.current.emitted, 0);
        s.send(click(2)).emitted(
          OpenModalEvents.RequestedPrRefresh({ full: true }),
        );
      }),
  );

  it.effect("a changed filter scrolls back to its first match", () =>
    Effect.gen(function* () {
      const s = yield* open({ prList: manyPrs });
      s.send(down).send(enter).emitted(refresh);
      s.send(OpenModalMessage.ScrolledList({ list: "pr", delta: 3 }));
      assert.deepStrictEqual(s.model.prs, { query: "", index: 0, scroll: 3 });
      s.send(OpenModalMessage.UpdatedFilter({ list: "pr", query: "feat-1" }));
      assert.deepStrictEqual(s.model.prs, {
        query: "feat-1",
        index: 0,
        scroll: 0,
      });
    }),
  );

  it.effect("clicking a profile selects and focuses it", () =>
    Effect.gen(function* () {
      const s = yield* open({ profileNames: ["dev", "review"] });
      s.send(enter).send(OpenModalMessage.UpdatedBranch({ value: "x" }));
      s.send(OpenModalMessage.ClickedRow({ list: "profile", index: 2 }));
      assert.strictEqual(s.model.field, "profile");
      s.send(submit).emitted(
        OpenModalEvents.Submitted({
          result: {
            branch: "x",
            base: "main",
            profile: "review",
            existing: false,
            noAttach: false,
          },
        }),
      );
    }),
  );

  it.effect("clicking Submit submits only when the form is complete", () =>
    Effect.gen(function* () {
      const s = yield* open();
      s.send(enter).send(OpenModalMessage.ClickedSubmit());
      assert.strictEqual(s.model.field, "submit");
      assert.lengthOf(s.current.emitted, 0);
      s.send(OpenModalMessage.UpdatedBranch({ value: "x" }))
        .send(OpenModalMessage.ClickedSubmit())
        .emitted(
          OpenModalEvents.Submitted({
            result: {
              branch: "x",
              base: "main",
              profile: undefined,
              existing: false,
              noAttach: false,
            },
          }),
        );
    }),
  );
});

const manyPrs: readonly OpenPrChoice[] = Array.from({ length: 12 }, (_, i) => ({
  number: i + 1,
  title: `PR ${i + 1}`,
  state: "OPEN",
  headRefName: `feat-${i + 1}`,
}));

const HostMessage = UiSchema.TaggedEnum({
  EmittedOpenModal: { event: OpenModalEvents },
});

const Host = OpenTui.component({
  name: "OpenModalHost",
  model: Schema.Struct({ events: Schema.Array(OpenModalEvents) }),
  message: HostMessage,
}).make({
  init: () => ({ events: [] }),
  update: {
    EmittedOpenModal: ($, { event }) =>
      $.evolve({ events: (events) => [...events, event] }),
  },
  view: (h) =>
    h.box.children(
      OpenModal(h, {
        key: "open-modal",
        props,
        onEmit: {
          Submitted: (event) => HostMessage.EmittedOpenModal({ event }),
          Cancelled: (event) => HostMessage.EmittedOpenModal({ event }),
          RequestedPrRefresh: (event) =>
            HostMessage.EmittedOpenModal({ event }),
        },
      }),
    ),
});

const FakeWorktrees = Layer.effect(
  WorktreeService,
  makeWorktreeService({
    ...liveWorktreeService,
    listBranches: () => Effect.succeed(["main", "feature-a", "feature-b"]),
  }),
).pipe(Layer.provide(BunServices.layer));

const mountHost = OpenTuiTest.mount(Host, {}, { width: 70, height: 26 }).pipe(
  Effect.provide(FakeWorktrees),
);

describe("OpenModal terminal", () => {
  it.live("types a new branch and submits with Ctrl+Enter", () =>
    Effect.gen(function* () {
      const app = yield* mountHost;
      const initial = app.captureFrame();
      assert.include(initial, "Open Worktree");
      assert.include(initial, "▸ New Branch");
      assert.include(initial, "esc:close");

      yield* app.pressEnter;
      assert.include(app.captureFrame(), "Open Worktree — New Branch");
      assert.include(app.captureFrame(), "esc:back");
      yield* app.typeText("feature-x");
      yield* app.pressEnter;
      yield* app.pressKey("\t");
      yield* app.typeText("-next");
      assert.include(app.captureFrame(), "main-next");

      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events, [
        OpenModalEvents.Submitted({
          result: {
            branch: "feature-x",
            base: "main-next",
            profile: undefined,
            existing: false,
            noAttach: false,
          },
        }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.live("filters the PR list and shows the refresh row", () =>
    Effect.gen(function* () {
      const app = yield* mountHost;
      yield* app.pressArrow("down");
      yield* app.pressEnter;
      const list = app.captureFrame();
      assert.include(list, "▸ #1 feat-1 First PR");
      assert.include(list, "↻ Refresh PRs");
      assert.include(list, "1 of 3");

      yield* app.typeText("2");
      const filtered = app.captureFrame();
      assert.notInclude(filtered, "#1 feat-1");
      assert.include(filtered, "▸ #2 feat-2 Second PR");
      assert.include(filtered, "1 of 2");

      yield* app.pressEscape;
      assert.include(app.captureFrame(), "Select mode");
    }).pipe(Effect.scoped),
  );

  it.live("loads existing branches and selects one with the mouse", () =>
    Effect.gen(function* () {
      const app = yield* mountHost;
      yield* app.pressArrow("down");
      yield* app.pressArrow("down");
      yield* app.pressEnter;
      const frame = app.captureFrame();
      assert.notInclude(frame, "Select─Branch");
      assert.include(frame, "▸ main");
      assert.include(frame, "1 of 3");

      const row = frame
        .split("\n")
        .findIndex((line) => line.includes("feature-b"));
      yield* app.click(10, row);
      assert.include(app.captureFrame(), "▸ feature-b");
      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events.at(-1), {
        _tag: "Submitted",
        result: {
          branch: "feature-b",
          profile: undefined,
          existing: true,
          noAttach: false,
        },
      });
    }).pipe(Effect.scoped),
  );
});

const mountModal = (overrides: Partial<OpenModalProps>) =>
  OpenTuiTest.mount(
    OpenModal,
    { ...props, ...overrides },
    { width: 70, height: 26 },
  ).pipe(Effect.provide(FakeWorktrees));

const rowOf = (frame: string, text: string) =>
  frame.split("\n").findIndex((line) => line.includes(text));

describe("OpenModal terminal input", () => {
  it.live("plain Enter in a text field does nothing; Submit fires once", () =>
    Effect.gen(function* () {
      const app = yield* mountHost;
      yield* app.pressEnter;
      yield* app.typeText("abc");
      yield* app.pressEnter;
      assert.lengthOf(app.root.model()?.events ?? [], 0);
      // Base, Auto-switch, Submit.
      for (let i = 0; i < 3; i++) yield* app.pressKey("\t");
      assert.include(app.captureFrame(), "▸ Submit");
      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events, [
        OpenModalEvents.Submitted({
          result: {
            branch: "abc",
            base: "main",
            profile: undefined,
            existing: false,
            noAttach: false,
          },
        }),
      ]);
    }).pipe(Effect.scoped),
  );

  it.live(
    "a click focuses a field; the spacer and a blocked Submit ignore clicks",
    () =>
      Effect.gen(function* () {
        const app = yield* mountHost;
        yield* app.pressEnter;
        const frame = app.captureFrame();
        yield* app.click(10, rowOf(frame, "Base") + 1);
        yield* app.typeText("-x");
        assert.include(app.captureFrame(), "main-x");
        // The spacer sits between the Base box and the Auto-switch row.
        yield* app.click(10, rowOf(frame, "Auto-switch") - 1);
        yield* app.typeText("y");
        assert.include(app.captureFrame(), "main-xy");
        yield* app.click(4, rowOf(frame, "Submit"));
        assert.include(app.captureFrame(), "▸ Submit");
        assert.lengthOf(app.root.model()?.events ?? [], 0);
      }).pipe(Effect.scoped),
  );

  it.live("moving the filter cursor keeps the selected PR", () =>
    Effect.gen(function* () {
      const app = yield* mountHost;
      yield* app.pressArrow("down");
      yield* app.pressEnter;
      yield* app.typeText("feat");
      yield* app.pressArrow("down");
      yield* app.pressArrow("left");
      yield* app.pressArrow("left");
      yield* app.typeText("-");
      const frame = app.captureFrame();
      assert.include(frame, "fe-at");
      assert.notInclude(frame, "#2 feat-2");
      yield* app.pressKey(BACKSPACE);
      assert.include(app.captureFrame(), "▸ #1 feat-1");
      yield* app.pressArrow("down");
      yield* app.pressArrow("right");
      assert.include(app.captureFrame(), "▸ #2 feat-2");
    }).pipe(Effect.scoped),
  );

  it.live(
    "a refresh shows Updating and Loading and keeps the cursor on a PR",
    () =>
      Effect.gen(function* () {
        const app = yield* mountModal({
          isRefreshing: true,
          prList: [prList[0] as OpenPrChoice],
        });
        yield* app.pressArrow("down");
        yield* app.pressEnter;
        yield* app.pressArrow("down");
        const frame = app.captureFrame();
        assert.include(frame, "Open Worktree — From PR ↻ Updating…");
        assert.include(frame, "▸ #1 feat-1");
        assert.include(frame, "  ↻ Loading...");
        assert.notInclude(frame, "Refresh PRs");
      }).pipe(Effect.scoped),
  );

  it.live("an empty list shows only the Loading row while refreshing", () =>
    Effect.gen(function* () {
      const app = yield* mountModal({ isRefreshing: true, prList: [] });
      yield* app.pressArrow("down");
      yield* app.pressEnter;
      const frame = app.captureFrame();
      assert.include(frame, "↻ Loading...");
      assert.notMatch(frame, /▸\s*#\d/);
    }).pipe(Effect.scoped),
  );

  it.live("the wheel scrolls the PR list without moving the selection", () =>
    Effect.gen(function* () {
      const app = yield* mountModal({ prList: manyPrs });
      yield* app.pressArrow("down");
      yield* app.pressEnter;
      const frame = app.captureFrame();
      yield* Effect.promise(() =>
        app.setup.mockMouse.scroll(10, rowOf(frame, "#2 feat-2"), "down"),
      );
      yield* Effect.promise(() =>
        app.setup.mockMouse.scroll(10, rowOf(frame, "#2 feat-2"), "down"),
      );
      yield* app.settle;
      const scrolled = app.captureFrame();
      assert.notInclude(scrolled, "#1 feat-1");
      assert.include(scrolled, "#7 feat-7");
      assert.include(scrolled, "1 of 13");
      yield* app.pressArrow("down");
      const moved = app.captureFrame();
      assert.include(moved, "▸ #2 feat-2");
      assert.include(moved, "2 of 13");
    }).pipe(Effect.scoped),
  );
});
