import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenTui } from "@effect/ui-opentui";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { assert, describe, it } from "@effect/vitest";
import { Effect, Schema } from "effect";
import { UiSchema } from "effect/ui";
import { Story } from "effect/ui/testing";
import { BunServices } from "../../../src/effect/runtime";
import {
  AddProjectModal,
  AddProjectModalEvents,
  AddProjectModalMessage,
  CheckGitRepository,
  ListDirectories,
  MoveCursorRight,
} from "../../../src/tui/modals/AddProjectModal";
import { expandTilde } from "../../../src/tui/modals/path-completion";
import { BACKSPACE, CTRL_ENTER } from "./keys";

const props = { width: 80 };
const home = expandTilde("~/");

/** Opens the modal and settles the reads it starts with. */
const open = Effect.map(Story.make(AddProjectModal, props), (s) =>
  s
    .expectExact(
      ListDirectories.make({ parent: home }),
      CheckGitRepository.make({ path: home }),
    )
    .resolve(
      ListDirectories,
      AddProjectModalMessage.CompletedListDirectories({
        parent: home,
        directories: [],
      }),
    )
    .resolve(
      CheckGitRepository,
      AddProjectModalMessage.CompletedCheckGitRepository({
        path: home,
        isGitRepo: false,
      }),
    ),
);

/** Types a path and settles its reads with `directories` and `isGitRepo`. */
const typePath = (
  s: Story.Steps<typeof AddProjectModal>,
  path: string,
  isGitRepo: boolean,
  directories: readonly string[] = [],
) => {
  const parent = path.slice(0, path.lastIndexOf("/") + 1);
  s.send(AddProjectModalMessage.UpdatedPath({ value: path }));
  if (s.pending.some((p) => p.command.name === ListDirectories.key)) {
    s.resolve(
      ListDirectories,
      AddProjectModalMessage.CompletedListDirectories({ parent, directories }),
    );
  }
  return s.resolve(
    CheckGitRepository,
    AddProjectModalMessage.CompletedCheckGitRepository({ path, isGitRepo }),
  );
};

describe("AddProjectModal update", () => {
  it.effect("submits a repository with the name taken from its path", () =>
    Effect.gen(function* () {
      const s = yield* open;
      s.send(AddProjectModalMessage.RequestedSubmit());
      assert.lengthOf(s.current.emitted, 0);
      typePath(s, "/src/my-repo/", true);
      s.send(AddProjectModalMessage.RequestedSubmit()).emitted(
        AddProjectModalEvents.Submitted({
          path: "/src/my-repo",
          name: "my-repo",
          nameManuallyEdited: false,
        }),
      );
    }),
  );

  it.effect("Enter on the path fills the name and moves to it", () =>
    Effect.gen(function* () {
      const s = yield* open;
      typePath(s, "/src/my-repo", true);
      s.send(AddProjectModalMessage.PressedEnter());
      assert.strictEqual(s.model.field, "name");
      assert.strictEqual(s.model.name, "my-repo");
      s.send(AddProjectModalMessage.PressedEnter());
      assert.strictEqual(s.model.field, "submit");
      s.send(AddProjectModalMessage.PressedEnter()).emitted(
        AddProjectModalEvents.Submitted({
          path: "/src/my-repo",
          name: "my-repo",
          nameManuallyEdited: false,
        }),
      );
    }),
  );

  it.effect("a typed name is reported as manually edited", () =>
    Effect.gen(function* () {
      const s = yield* open;
      typePath(s, "/src/my-repo", true);
      s.send(AddProjectModalMessage.PressedTab({ direction: 1 }))
        .send(AddProjectModalMessage.UpdatedName({ value: "my-proj" }))
        .send(AddProjectModalMessage.RequestedSubmit())
        .emitted(
          AddProjectModalEvents.Submitted({
            path: "/src/my-repo",
            name: "my-proj",
            nameManuallyEdited: true,
          }),
        );
    }),
  );

  it.effect("an auto-filled name follows later path edits", () =>
    Effect.gen(function* () {
      const s = yield* open;
      typePath(s, "/src/one", false);
      s.send(AddProjectModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.name, "one");
      s.send(AddProjectModalMessage.ClickedPath());
      s.resolve(
        ListDirectories,
        AddProjectModalMessage.CompletedListDirectories({
          parent: "/src/",
          directories: [],
        }),
      );
      typePath(s, "/src/two", false);
      s.send(AddProjectModalMessage.ClickedName());
      assert.strictEqual(s.model.name, "two");
    }),
  );

  it.effect("ignores a check for a path that has since changed", () =>
    Effect.gen(function* () {
      const s = yield* open;
      s.send(AddProjectModalMessage.UpdatedPath({ value: "/src/a" }));
      s.resolve(
        ListDirectories,
        AddProjectModalMessage.CompletedListDirectories({
          parent: "/src/",
          directories: [],
        }),
      );
      // The second check switches out the first, whose late result is stale.
      s.send(AddProjectModalMessage.UpdatedPath({ value: "/src/ab" }));
      s.send(
        AddProjectModalMessage.CompletedCheckGitRepository({
          path: "/src/a",
          isGitRepo: true,
        }),
      );
      assert.isFalse(s.model.isGitRepo);
      s.resolve(
        CheckGitRepository,
        AddProjectModalMessage.CompletedCheckGitRepository({
          path: "/src/ab",
          isGitRepo: true,
        }),
      );
      assert.isTrue(s.model.isGitRepo);
    }),
  );

  it.effect(
    "Right at the end of the path completes the selected directory",
    () =>
      Effect.gen(function* () {
        const s = yield* open;
        typePath(s, "/src/b", false, ["alpha", "beta", "bravo"]);
        s.send(AddProjectModalMessage.PressedArrow({ direction: 1 }));
        assert.strictEqual(s.model.completion.index, 1);
        s.send(AddProjectModalMessage.PressedRightInPath()).expectExact(
          MoveCursorRight,
        );
        s.resolve(MoveCursorRight, { atEnd: true });
        assert.strictEqual(s.model.path, "/src/bravo/");
        s.expectExact(
          CheckGitRepository.make({ path: "/src/bravo/" }),
          ListDirectories.make({ parent: "/src/bravo/" }),
        )
          .resolve(
            CheckGitRepository,
            AddProjectModalMessage.CompletedCheckGitRepository({
              path: "/src/bravo/",
              isGitRepo: true,
            }),
          )
          .resolve(
            ListDirectories,
            AddProjectModalMessage.CompletedListDirectories({
              parent: "/src/bravo/",
              directories: [],
            }),
          );
      }),
  );

  it.effect("Right inside the path only moves the cursor", () =>
    Effect.gen(function* () {
      const s = yield* open;
      typePath(s, "/src/b", false, ["beta"]);
      s.send(AddProjectModalMessage.PressedRightInPath());
      s.resolve(MoveCursorRight, { atEnd: false });
      assert.strictEqual(s.model.path, "/src/b");
    }),
  );

  it.effect("Submit ignores clicks until the path is a repository", () =>
    Effect.gen(function* () {
      const s = yield* open;
      s.send(AddProjectModalMessage.ClickedSubmit());
      assert.strictEqual(s.model.field, "submit");
      assert.lengthOf(s.current.emitted, 0);
      s.send(AddProjectModalMessage.ClickedPath()).resolve(
        ListDirectories,
        AddProjectModalMessage.CompletedListDirectories({
          parent: home,
          directories: [],
        }),
      );
      typePath(s, "/src/repo", true);
      s.send(AddProjectModalMessage.ClickedSubmit()).emitted(
        AddProjectModalEvents.Submitted({
          path: "/src/repo",
          name: "repo",
          nameManuallyEdited: false,
        }),
      );
    }),
  );

  it.effect("a second click on the selected completion completes it", () =>
    Effect.gen(function* () {
      const s = yield* open;
      typePath(s, "/src/", false, ["alpha", "beta"]);
      s.send(AddProjectModalMessage.ClickedCompletion({ index: 1 }));
      assert.strictEqual(s.model.completion.index, 1);
      assert.strictEqual(s.model.path, "/src/");
      s.send(AddProjectModalMessage.ClickedCompletion({ index: 1 }));
      assert.strictEqual(s.model.path, "/src/beta/");
      s.resolve(
        CheckGitRepository,
        AddProjectModalMessage.CompletedCheckGitRepository({
          path: "/src/beta/",
          isGitRepo: false,
        }),
      ).resolve(
        ListDirectories,
        AddProjectModalMessage.CompletedListDirectories({
          parent: "/src/beta/",
          directories: [],
        }),
      );
    }),
  );

  it.effect("cycles focus and cancels with Esc", () =>
    Effect.gen(function* () {
      const s = yield* open;
      s.send(AddProjectModalMessage.PressedTab({ direction: -1 }));
      assert.strictEqual(s.model.field, "submit");
      s.send(AddProjectModalMessage.PressedTab({ direction: 1 }));
      assert.strictEqual(s.model.field, "path");
      s.resolve(
        ListDirectories,
        AddProjectModalMessage.CompletedListDirectories({
          parent: home,
          directories: [],
        }),
      );
      s.send(AddProjectModalMessage.RequestedClose()).emitted(
        AddProjectModalEvents.Cancelled(),
      );
    }),
  );
});

const HostMessage = UiSchema.TaggedEnum({
  EmittedAddProjectModal: { event: AddProjectModalEvents },
});

const Host = OpenTui.component({
  name: "AddProjectModalHost",
  model: Schema.Struct({ events: Schema.Array(AddProjectModalEvents) }),
  message: HostMessage,
}).make({
  init: () => ({ events: [] }),
  update: {
    EmittedAddProjectModal: ($, { event }) =>
      $.evolve({ events: (events) => [...events, event] }),
  },
  view: (h) =>
    h.box.children(
      AddProjectModal(h, {
        props: { width: 90 },
        onEmit: {
          Submitted: (event) => HostMessage.EmittedAddProjectModal({ event }),
          Cancelled: (event) => HostMessage.EmittedAddProjectModal({ event }),
        },
      }),
    ),
});

/** Waits past the reads' settle delay, then lets the results render. */
const waitForReads = (app: { readonly settle: Effect.Effect<void> }) =>
  Effect.andThen(Effect.sleep("250 millis"), app.settle);

describe("AddProjectModal terminal", () => {
  it.live("completes a directory and submits the repository", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const dir = mkdtempSync(join(tmpdir(), "wct-add-project-"));
          mkdirSync(join(dir, "alpha-repo", ".git"), { recursive: true });
          mkdirSync(join(dir, "beta"));
          return dir;
        }),
        (dir) =>
          Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const app = yield* OpenTuiTest.mount(
        Host,
        {},
        { width: 100, height: 24 },
      );
      assert.include(app.captureFrame(), "Add Project");
      const path = app.setup
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .find((span) => span.text.includes("~/"));
      assert.strictEqual(path?.fg.intent, "default");

      yield* app.pressKey(BACKSPACE);
      yield* app.pressKey(BACKSPACE);
      yield* app.typeText(`${root}/al`);
      yield* waitForReads(app);
      const listed = app.captureFrame();
      assert.include(listed, "▸ alpha-repo/");
      assert.notInclude(listed, "beta/");
      assert.notInclude(listed, "Path ✓");

      yield* app.pressArrow("right");
      yield* waitForReads(app);
      const completed = app.captureFrame();
      // Long temporary paths scroll horizontally. The submission checks the full path.
      assert.include(completed, "/alpha-repo/");
      assert.include(completed, "Path ✓");

      yield* app.pressKey(CTRL_ENTER);
      assert.deepStrictEqual(app.root.model()?.events, [
        AddProjectModalEvents.Submitted({
          path: `${root}/alpha-repo`,
          name: "alpha-repo",
          nameManuallyEdited: false,
        }),
      ]);
    }).pipe(Effect.provide(BunServices.layer), Effect.scoped),
  );

  it.live("arrows choose a completion; only a plain Right accepts it", () =>
    Effect.gen(function* () {
      const root = yield* Effect.acquireRelease(
        Effect.sync(() => {
          const dir = mkdtempSync(join(tmpdir(), "wct-add-project-"));
          mkdirSync(join(dir, "alpha"));
          mkdirSync(join(dir, "alpine"));
          return dir;
        }),
        (dir) =>
          Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const app = yield* OpenTuiTest.mount(
        AddProjectModal,
        { width: 90 },
        { width: 100, height: 24 },
      );
      yield* app.pressKey(BACKSPACE);
      yield* app.pressKey(BACKSPACE);
      yield* app.typeText(`${root}/al`);
      yield* waitForReads(app);
      assert.include(app.captureFrame(), "▸ alpha/");

      yield* app.pressArrow("down");
      assert.include(app.captureFrame(), "▸ alpine/");

      // Ghostty sends Command+Right as Ctrl+E; Kitty reports super.
      yield* app.pressKey("\x05");
      app.setup.mockInput.pressArrow("right", { super: true });
      app.setup.mockInput.pressArrow("right", { meta: true });
      yield* waitForReads(app);
      assert.strictEqual(app.root.model()?.path, `${root}/al`);
      assert.include(app.captureFrame(), "▸ alpine/");

      yield* app.pressArrow("right");
      yield* waitForReads(app);
      assert.strictEqual(app.root.model()?.path, `${root}/alpine/`);
      assert.include(app.captureFrame(), "/alpine/");
    }).pipe(Effect.provide(BunServices.layer), Effect.scoped),
  );

  it.live("Esc emits Cancelled", () =>
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        Host,
        {},
        { width: 100, height: 24 },
      );
      yield* app.pressEscape;
      assert.deepStrictEqual(app.root.model()?.events, [
        AddProjectModalEvents.Cancelled(),
      ]);
    }).pipe(Effect.provide(BunServices.layer), Effect.scoped),
  );
});
