// effect/ui and @effect/ui-opentui are @stability experimental throughout.
import * as path from "node:path";
import { OpenTui, OpenTuiSubscription } from "@effect/ui-opentui";
import type { InputRenderable } from "@opentui/core";
import { Effect, FileSystem, Layer, Option, Predicate, Schema } from "effect";
import { Command, Component, Renderer, UiSchema } from "effect/ui";
import { wheelDirection } from "../input/mouse";
import {
  clampIndex,
  cycleField,
  Direction,
  emptyList,
  HintRow,
  INPUT_STYLE,
  isPlainEnter,
  isSpace,
  isSubmitShortcut,
  ListRows,
  ListState,
  ModalFrame,
  moveListIndex,
  positionFooter,
  scrollList,
  selectListIndex,
  SubmitButton,
  Subtitle,
  TextField,
  TitledBox,
} from "./form";
import {
  completePathValue,
  expandTilde,
  getParentAndPrefix,
  matchingDirectories,
} from "./path-completion";

export const AddProjectModalProps = Schema.Struct({ width: Schema.Int });
export type AddProjectModalProps = typeof AddProjectModalProps.Type;

const AddProjectField = Schema.Literals(["path", "name", "submit"]);
type AddProjectField = typeof AddProjectField.Type;
const FIELDS: readonly AddProjectField[] = ["path", "name", "submit"];

export const AddProjectModalModel = Schema.Struct({
  field: AddProjectField,
  path: Schema.String,
  name: Schema.String,
  nameAutoFilled: Schema.Boolean,
  isGitRepo: Schema.Boolean,
  /** The parent directory `directories` were read from. */
  directoriesOf: Schema.NullOr(Schema.String),
  directories: Schema.Array(Schema.String),
  completion: ListState,
});
export type AddProjectModalModel = typeof AddProjectModalModel.Type;

export const AddProjectModalMessage = UiSchema.TaggedEnum({
  PressedTab: { direction: Direction },
  PressedArrow: { direction: Direction },
  PressedEnter: {},
  PressedRightInPath: {},
  ReachedPathEnd: {},
  RequestedSubmit: {},
  RequestedClose: {},
  ClickedPath: {},
  ClickedName: {},
  ClickedSubmit: {},
  ClickedCompletion: { index: Schema.Int },
  ScrolledCompletions: { delta: Schema.Int },
  UpdatedPath: { value: Schema.String },
  UpdatedName: { value: Schema.String },
  CompletedListDirectories: {
    parent: Schema.String,
    directories: Schema.Array(Schema.String),
  },
  CompletedCheckGitRepository: {
    path: Schema.String,
    isGitRepo: Schema.Boolean,
  },
});
export type AddProjectModalMessage = typeof AddProjectModalMessage.Type;

export const AddProjectModalResult = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
  nameManuallyEdited: Schema.Boolean,
});
export type AddProjectModalResult = typeof AddProjectModalResult.Type;

export const AddProjectModalEvents = UiSchema.TaggedEnum({
  Submitted: AddProjectModalResult.fields,
  Cancelled: {},
});
export type AddProjectModalEvents = typeof AddProjectModalEvents.Type;

// Both reads wait briefly first, so `switch` drops them while the user types.
const SETTLE = "100 millis";

/** Lists the subdirectories of `parent`; unreadable directories list none. */
export class ListDirectories extends Command.Service<ListDirectories>()(
  "wct/tui/ListDirectories",
  {
    args: { parent: Schema.String },
    success: AddProjectModalMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return ({ parent }) =>
        Effect.sleep(SETTLE).pipe(
          Effect.andThen(fs.readDirectory(parent)),
          Effect.flatMap((entries) =>
            Effect.forEach(
              entries,
              (entry) =>
                fs.stat(parent + entry).pipe(
                  Effect.map((info) =>
                    info.type === "Directory"
                      ? Option.some(entry)
                      : Option.none(),
                  ),
                  Effect.orElseSucceed(() => Option.none<string>()),
                ),
              { concurrency: 16 },
            ),
          ),
          Effect.map((entries) =>
            entries.flatMap((entry) => Option.toArray(entry)).sort(),
          ),
          Effect.orElseSucceed((): string[] => []),
          Effect.map((directories) =>
            AddProjectModalMessage.CompletedListDirectories({
              parent,
              directories,
            }),
          ),
        );
    }),
  );
}

/** Checks whether `path` holds a `.git` entry. */
export class CheckGitRepository extends Command.Service<CheckGitRepository>()(
  "wct/tui/CheckGitRepository",
  {
    args: { path: Schema.String },
    success: AddProjectModalMessage,
    mode: "switch",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return ({ path }) =>
        Effect.sleep(SETTLE).pipe(
          Effect.andThen(
            fs.exists(path.endsWith("/") ? `${path}.git` : `${path}/.git`),
          ),
          Effect.orElseSucceed(() => false),
          Effect.map((isGitRepo) =>
            AddProjectModalMessage.CompletedCheckGitRepository({
              path,
              isGitRepo,
            }),
          ),
        );
    }),
  );
}

/**
 * Checked by shape: under vitest, `@opentui/core` can load twice (its `bun`
 * and `node` export conditions), so `instanceof` misses the host's nodes.
 */
function isInputRenderable(node: unknown): node is InputRenderable {
  return (
    Predicate.hasProperty(node, "cursorOffset") &&
    Predicate.hasProperty(node, "moveCursorRight")
  );
}

/**
 * Moves the input's cursor right, or reports that it was already at the end.
 * OpenTUI reports no cursor position in input events, so the decision reads
 * the renderable after the key was withheld from it.
 */
export const MoveCursorRight = Command.make(
  "wct/tui/MoveCursorRight",
  { args: { ref: Renderer.Ref } },
  ({ ref }) =>
    Renderer.Refs.use((refs) =>
      Effect.map(refs.lookup(ref), (node) => {
        if (Option.isNone(node) || !isInputRenderable(node.value)) {
          return { atEnd: false };
        }
        const input = node.value;
        if (input.cursorOffset >= input.value.length) return { atEnd: true };
        input.moveCursorRight();
        return { atEnd: false };
      }),
    ),
);

const PathInput = OpenTui.ref("AddProjectModal.path", "input");

const AddProjectModalDef = OpenTui.component({
  name: "AddProjectModal",
  props: AddProjectModalProps,
  model: AddProjectModalModel,
  message: AddProjectModalMessage,
  events: AddProjectModalEvents,
});

const INITIAL_PATH = "~/";

const parentOf = (value: string) =>
  getParentAndPrefix(expandTilde(value)).parent;

/** Completions for the typed prefix, once the parent's listing arrived. */
function completions(model: AddProjectModalModel): readonly string[] {
  if (model.directoriesOf !== parentOf(model.path)) return [];
  return matchingDirectories(model.path, model.directories);
}

const listDirectories = AddProjectModalDef.update(($) =>
  $.run(ListDirectories.make({ parent: parentOf($.model.path) })),
);

/** A new path is unverified until its check completes. */
const setPath = (value: string) =>
  AddProjectModalDef.update(($) => {
    const parentChanged = parentOf(value) !== parentOf($.model.path);
    const step = $.evolve({
      path: value,
      isGitRepo: false,
      completion: emptyList,
    }).run(CheckGitRepository.make({ path: expandTilde(value) }));
    return parentChanged
      ? step.run(ListDirectories.make({ parent: parentOf(value) }))
      : step;
  });

/** Fills the name from the path unless the user typed one. */
const autoFillName = AddProjectModalDef.update(($) => {
  if ($.model.name !== "" && !$.model.nameAutoFilled) return $.model;
  const basename = path.basename(expandTilde($.model.path).replace(/\/+$/, ""));
  return basename
    ? $.evolve({ name: basename, nameAutoFilled: true })
    : $.model;
});

/** Leaving the path fills in the name; returning to it lists its directories. */
const focus = (field: AddProjectField) =>
  AddProjectModalDef.update(($) => {
    if (field === $.model.field) return $.model;
    return $.combine(
      ($) => ($.model.field === "path" ? $.combine(autoFillName) : $.model),
      ($) => $.evolve({ field }),
      ($) => (field === "path" ? $.combine(listDirectories) : $.model),
    );
  });

const submit = AddProjectModalDef.update(($) => {
  if (!$.model.isGitRepo) return $.model;
  const expanded = expandTilde($.model.path).replace(/\/+$/, "");
  return $.emit(
    AddProjectModalEvents.Submitted({
      path: expanded,
      name: $.model.name || path.basename(expanded),
      nameManuallyEdited: $.model.name !== "" && !$.model.nameAutoFilled,
    }),
  );
});

const completePath = (directory: string | undefined) =>
  AddProjectModalDef.update(($) =>
    directory === undefined
      ? $.model
      : $.combine(setPath(completePathValue($.model.path, directory))),
  );

const selectedCompletion = (model: AddProjectModalModel) => {
  const matches = completions(model);
  return matches[clampIndex(model.completion.index, matches.length)];
};

/**
 * The key payload omits super and hyper, so a modified Right such as Kitty's
 * Command+Right is recognized by the modifier parameter in its sequence.
 */
const isPlainRight = (key: OpenTui.KeyPayload) =>
  key.key === "right" &&
  !key.ctrl &&
  !key.shift &&
  !key.meta &&
  !key.option &&
  !(key.sequence.startsWith("\x1b[1;") && key.sequence.endsWith("C"));

/** Maps a key to a message; keys without one reach the focused input. */
const keyMessage =
  (model: AddProjectModalModel) =>
  (key: OpenTui.KeyPayload): AddProjectModalMessage | undefined => {
    if (key.key === "escape") return AddProjectModalMessage.RequestedClose();
    if (isSubmitShortcut(key)) return AddProjectModalMessage.RequestedSubmit();
    if (key.key === "tab") {
      return AddProjectModalMessage.PressedTab({
        direction: key.shift ? -1 : 1,
      });
    }
    if (isPlainEnter(key)) return AddProjectModalMessage.PressedEnter();
    if (model.field === "path" && completions(model).length > 0) {
      if (key.key === "up" || key.key === "down") {
        return AddProjectModalMessage.PressedArrow({
          direction: key.key === "up" ? -1 : 1,
        });
      }
      if (isPlainRight(key)) {
        return AddProjectModalMessage.PressedRightInPath();
      }
    }
    if (model.field === "submit" && isSpace(key)) {
      return AddProjectModalMessage.RequestedSubmit();
    }
    return undefined;
  };

export const AddProjectModalNoDeps = AddProjectModalDef.make({
  init: ($) =>
    $.set({
      field: "path",
      path: INITIAL_PATH,
      name: "",
      nameAutoFilled: false,
      isGitRepo: false,
      directoriesOf: null,
      directories: [],
      completion: emptyList,
    })
      .run(ListDirectories.make({ parent: parentOf(INITIAL_PATH) }))
      .run(CheckGitRepository.make({ path: expandTilde(INITIAL_PATH) })),
  update: {
    PressedTab: ($, { direction }) =>
      $.combine(focus(cycleField(FIELDS, $.model.field, direction))),
    PressedArrow: ($, { direction }) =>
      $.evolve({
        completion: moveListIndex(
          $.model.completion,
          direction,
          completions($.model).length,
        ),
      }),
    PressedEnter: ($) => {
      switch ($.model.field) {
        case "path":
          return $.combine(focus("name"));
        case "name":
          return $.combine(focus("submit"));
        case "submit":
          return $.combine(submit);
      }
    },
    PressedRightInPath: ($) =>
      $.run(
        MoveCursorRight.make({ ref: PathInput }).pipe(
          Command.map(({ atEnd }) =>
            atEnd ? AddProjectModalMessage.ReachedPathEnd() : Component.noop,
          ),
        ),
      ),
    ReachedPathEnd: ($) => $.combine(completePath(selectedCompletion($.model))),
    RequestedSubmit: submit,
    RequestedClose: ($) => $.emit(AddProjectModalEvents.Cancelled()),
    ClickedPath: ($) => $.combine(focus("path")),
    ClickedName: ($) => $.combine(focus("name")),
    ClickedSubmit: ($) => $.combine(focus("submit"), submit),
    ClickedCompletion: ($, { index }) => {
      // A second click on the selected completion completes it, as a
      // double click did.
      const matches = completions($.model);
      if (index === clampIndex($.model.completion.index, matches.length)) {
        return $.combine(completePath(matches[index]));
      }
      return $.evolve({
        completion: selectListIndex($.model.completion, index, matches.length),
      });
    },
    ScrolledCompletions: ($, { delta }) =>
      $.evolve({
        completion: scrollList(
          $.model.completion,
          delta,
          completions($.model).length,
        ),
      }),
    UpdatedPath: ($, { value }) =>
      value === $.model.path ? $.model : $.combine(setPath(value)),
    UpdatedName: ($, { value }) =>
      $.evolve({ name: value, nameAutoFilled: false }),
    CompletedListDirectories: ($, { parent, directories }) =>
      $.evolve({
        directoriesOf: parent,
        directories,
        completion: emptyList,
      }),
    CompletedCheckGitRepository: ($, { path: checked, isGitRepo }) =>
      checked === expandTilde($.model.path) ? $.evolve({ isGitRepo }) : $.model,
  },
  subscriptions: ({ model }) => [
    OpenTuiSubscription.onKeyPress(keyMessage(model), { preventDefault: true }),
  ],
  view: (h, model) => {
    const pathFocused = model.field === "path";
    const matches = pathFocused ? completions(model) : [];
    const shown = matches.length > 0;
    return ModalFrame(h, {
      title: "Add Project",
      width: h.props.width,
    }).children(
      Subtitle(h, "Register a git repository"),
      TitledBox(h, {
        title: model.isGitRepo ? "Path ✓" : "Path",
        footer: shown
          ? positionFooter(model.completion.index, matches.length)
          : undefined,
        focused: pathFocused,
      })
        .key("path")
        .on("mousedown", AddProjectModalMessage.ClickedPath())
        .on("mousescroll", ({ scroll }) => {
          const direction = wheelDirection(scroll);
          return scroll === undefined || direction === undefined
            ? undefined
            : AddProjectModalMessage.ScrolledCompletions({
                delta: direction * scroll.delta,
              });
        })
        .children(
          h.input
            .ref(PathInput)
            .style(INPUT_STYLE)
            .value(model.path)
            .focused(pathFocused)
            .on("input", ({ value }) =>
              AddProjectModalMessage.UpdatedPath({ value }),
            ),
          ListRows(h, {
            items: matches.map((name) => ({ label: name, value: name })),
            list: model.completion,
            focused: pathFocused,
            suffix: "/",
            onClick: (index) =>
              AddProjectModalMessage.ClickedCompletion({ index }),
          }),
        ),
      TextField(h, {
        label: "Name",
        value: model.name,
        focused: model.field === "name",
        onInput: (value) => AddProjectModalMessage.UpdatedName({ value }),
        onClick: AddProjectModalMessage.ClickedName(),
      }).key("name"),
      SubmitButton(h, {
        focused: model.field === "submit",
        disabled: !model.isGitRepo,
        onClick: AddProjectModalMessage.ClickedSubmit(),
      }).key("submit"),
      HintRow(h, {
        hints: "tab:next  shift+tab:prev  →:complete  enter:confirm  ",
        escLabel: "esc:close",
        onEsc: AddProjectModalMessage.RequestedClose(),
      }),
    );
  },
});

/** The Add Project modal; requires only `FileSystem` from the runtime. */
export const AddProjectModal = AddProjectModalNoDeps.pipe(
  Component.provide(
    Layer.mergeAll(ListDirectories.layer, CheckGitRepository.layer),
  ),
);
