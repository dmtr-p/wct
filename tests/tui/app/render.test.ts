import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { Effect, Layer, Stream } from "effect";
import { describe, expect, test } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import { App } from "../../../src/tui/app/App";
import { CommandsLayer } from "../../../src/tui/app/commands";
import type { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import {
  AgentObserver,
  emptyPrState,
  PrHub,
  TuiObservation,
  WaitCancellationsLayer,
} from "../../../src/tui/app/services";
import { withTestServices } from "../../helpers/services";
import { repo } from "./fixtures";

const observation = Layer.succeed(
  TuiObservation,
  TuiObservation.of({
    nextSeq: Effect.succeed(1),
    repositories: Effect.succeed({ seq: 1, repos: [repo()] }),
    sessions: Effect.succeed({
      seq: 1,
      sessions: [],
      panes: new Map(),
      failed: false,
    }),
    clients: Effect.succeed({ seq: 1, discovery: { type: "none" } }),
  }),
);

const prHub = Layer.succeed(
  PrHub,
  PrHub.of({
    state: Stream.concat(Stream.make(emptyPrState()), Stream.never),
    updateRepositories: () => Effect.void,
    refresh: () => Effect.void,
    setExplicit: () => Effect.void,
    clearExplicit: () => Effect.void,
  }),
);

const agents = Layer.succeed(
  AgentObserver,
  AgentObserver.of({
    observe: () => Stream.never,
    verifyGeneration: () => Effect.succeed(false),
  }),
);

const TestLayer = CommandsLayer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(observation, prHub, agents, WaitCancellationsLayer),
  ),
);

type Mounted = OpenTuiTest.MountedApp<
  AppModel,
  AppMessage,
  { width: number; height: number }
>;

function run<A>(body: (app: Mounted) => Effect.Effect<A>) {
  return runBunPromise(
    withTestServices(
      Effect.gen(function* () {
        const app = yield* OpenTuiTest.mount(
          App,
          { width: 60, height: 14 },
          { width: 60, height: 14 },
        );
        yield* app.settle;
        return yield* body(app);
      }).pipe(Effect.scoped, Effect.provide(TestLayer)),
    ),
  );
}

describe("TUI rendering", () => {
  test("uses the terminal foreground and ANSI palette as selection moves", async () => {
    const { initial, moved } = await run((app) =>
      Effect.gen(function* () {
        const capture = () => {
          const spans = app.setup
            .captureSpans()
            .lines.flatMap((line) => line.spans);
          return (label: string) =>
            spans.find((span) => span.text.includes(label));
        };
        const initial = capture();
        yield* app.pressArrow("down");
        return { initial, moved: capture() };
      }),
    );
    const cyan = { intent: "indexed", slot: 6 };
    const yellow = { intent: "indexed", slot: 3 };
    expect(initial("wct")?.fg.intent).toBe("default");
    expect(initial("main")?.fg.intent).toBe("default");
    expect(initial("[Agents]")?.fg).toMatchObject(cyan);
    expect(initial("No tmux client")?.fg).toMatchObject(yellow);
    expect(initial("demo")?.bg).toMatchObject(cyan);
    expect(moved("demo")?.fg).toMatchObject(yellow);
    expect(moved("main")?.bg).toMatchObject(cyan);
  });

  test("renders the tree, an inline confirmation, and the shortcuts", async () => {
    const frames = await run((app) =>
      Effect.gen(function* () {
        const tree = app.captureFrame();
        yield* app.pressArrow("down");
        yield* app.pressArrow("down");
        yield* app.pressKey("c");
        const confirm = app.captureFrame();
        yield* app.pressEscape;
        const cancelled = app.captureFrame();
        yield* app.pressKey("?");
        const shortcuts = app.captureFrame();
        return { tree, confirm, cancelled, shortcuts };
      }),
    );
    expect(frames.tree).toContain("[Agents] [+Add]");
    expect(frames.tree).toContain(" demo");
    expect(frames.tree).toContain("○ main");
    expect(frames.tree).toContain("○ feature");
    expect(frames.tree).toContain("No tmux client found");
    expect(frames.confirm).toContain("Close Worktree");
    expect(frames.confirm).toContain("Close worktree feature?");
    expect(frames.cancelled).not.toContain("Close Worktree");
    expect(frames.shortcuts).toContain("Shortcuts");
    expect(frames.shortcuts).toContain("start session, switch, or open link");
  });

  test("a click selects a row and a double-click expands the Workspace", async () => {
    const frames = await run((app) =>
      Effect.gen(function* () {
        // Header and spacer take two rows: the repo is row 2, main row 3,
        // feature row 4.
        yield* app.click(6, 4);
        const index = app.root.model()?.nav.selectedIndex;
        yield* app.click(6, 4);
        return { index, expanded: app.captureFrame() };
      }),
    );
    expect(frames.index).toBe(2);
    expect(frames.expanded).toContain("▼ ○ feature");
  });
});
