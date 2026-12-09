import { OpenTui, OpenTuiSubscription } from "@effect/ui-opentui";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { Effect, Schema } from "effect";
import { describe, expect, test } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import type { WorkspaceCloseResult } from "../../../src/services/workspace-service";
import { AppMessage } from "../../../src/tui/app/messages";
import { type AppModel, AppModelSchema } from "../../../src/tui/app/model";
import { update } from "../../../src/tui/app/update";
import { bodyView, footerView, headerView } from "../../../src/tui/app/view";
import {
  agentModel,
  defaultFixture,
  observed,
  pane,
  ROOT,
  selectedPane,
  waitingEntries,
} from "./agents-fixtures";
import { key, send } from "./fixtures";

/**
 * Renders the root view for a prepared Model. Messages run through the real
 * `update`; Commands are recorded instead of run.
 */
function viewOf(initial: AppModel, issued: string[]) {
  return OpenTui.component({
    name: "AgentsHarness",
    props: Schema.Struct({}),
    model: AppModelSchema,
    message: AppMessage,
  }).make({
    init: ($) => $.set(initial),
    subscriptions: () => [
      OpenTuiSubscription.onKeyPress((payload) =>
        AppMessage.PressedKey({
          key: payload.key,
          sequence: payload.sequence,
          ctrl: payload.ctrl,
          shift: payload.shift,
          meta: payload.meta,
          editable: payload.editable,
        }),
      ),
      OpenTuiSubscription.onResize(({ width, height }) =>
        AppMessage.ResizedTerminal({ width, height }),
      ),
    ],
    update: ($, message) => {
      const { model, commands } = update($.model, message);
      issued.push(...commands.map((command) => command.name));
      return $.set(model);
    },
    view: (h, model) =>
      h.box
        .style({
          flexDirection: "column",
          width: model.width,
          height: model.height,
        })
        .children(
          headerView(h, model),
          bodyView(h, model),
          footerView(h, model),
        ),
  });
}

type Mounted = OpenTuiTest.MountedApp<
  AppModel,
  AppMessage,
  Record<string, never>
>;

function run<A>(
  model: AppModel,
  body: (app: Mounted, issued: string[]) => Effect.Effect<A>,
) {
  const issued: string[] = [];
  return runBunPromise(
    Effect.gen(function* () {
      const app = yield* OpenTuiTest.mount(
        viewOf(model, issued),
        {},
        { width: model.width, height: model.height },
      );
      yield* app.settle;
      return yield* body(app, issued);
    }).pipe(Effect.scoped),
  );
}

const lines = (frame: string) => frame.split("\n");
const rowOf = (frame: string, text: string) =>
  lines(frame).findIndex((line) => line.includes(text));

/** Click the first cell of `label` on screen. */
function clickLabel(app: Mounted, label: string) {
  const frame = lines(app.captureFrame());
  const row = frame.findIndex((line) => line.includes(label));
  if (row < 0) throw new Error(`"${label}" is not on screen`);
  return app.click((frame[row] ?? "").indexOf(label), row);
}

function blank(frame: string, from: number) {
  return lines(frame)
    .slice(from)
    .every((line) => !line.trim());
}

describe("agents view rendering", () => {
  test("groups agents under their projects and labels the header toggle", async () => {
    const frames = await run(agentModel(), (app) =>
      Effect.gen(function* () {
        const worktrees = app.captureFrame();
        yield* app.pressKey("g");
        return { worktrees, agents: app.captureFrame() };
      }),
    );
    const header = lines(frames.worktrees)[0] ?? "";
    expect(header.indexOf("[Agents]")).toBeLessThan(header.indexOf("[+Add]"));
    // Worktree rows summarize their agents.
    expect(
      lines(frames.worktrees)[rowOf(frames.worktrees, "alpha-branch")],
    ).toContain("[1 blocked · 1 working]");
    expect(lines(frames.agents)[0]).toContain("[Worktrees]");
    expect(frames.agents).toContain(
      "alpha-branch · Add agents view toggle | wct",
    );
    expect(frames.agents).toContain("working · claude");
    expect(frames.agents).toContain("blocked · codex");
    expect(frames.agents).toContain("idle · claude");
    expect(frames.agents).not.toContain("%1");
    expect(frames.agents).not.toContain("empty");
  });

  test("shows an empty state when no agents run", async () => {
    const fixture = { ...defaultFixture(), observations: new Map() };
    const frame = await run(send(agentModel(fixture), key("g")).model, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(frame).toContain("No running agents in registered projects");
  });

  test("the kill confirmation renders below its agent and mouse actions work", async () => {
    const model = send(
      agentModel(defaultFixture(), { width: 32, height: 14 }),
      key("g"),
      key("down"),
    ).model;
    const result = await run(model, (app, issued) =>
      Effect.gen(function* () {
        yield* app.pressKey("x");
        const confirm = app.captureFrame();
        yield* clickLabel(app, "esc:cancel");
        const cancelled = app.captureFrame();
        const afterCancel = [...issued];
        yield* app.pressKey("x");
        yield* clickLabel(app, "enter:confirm");
        return {
          confirm,
          cancelled,
          afterCancel,
          issued: [...issued],
          pending: app.root.model()?.confirmPending?.type,
        };
      }),
    );
    expect(rowOf(result.confirm, "Kill Pane")).toBe(
      rowOf(result.confirm, "blocked · codex") + 1,
    );
    expect(rowOf(result.confirm, " beta")).toBeGreaterThan(
      rowOf(result.confirm, "Kill Pane"),
    );
    expect(blank(result.confirm, 14)).toBe(true);
    expect(result.cancelled).not.toContain("Kill Pane");
    expect(result.afterCancel).toEqual([]);
    expect(result.issued).toEqual(["wct/tui/KillPane"]);
    expect(result.pending).toBe("ConfirmAgentKill");
  });

  test.each([8, 12])(
    "a long kill question keeps its actions on a 32×8 screen (initial height %i)",
    async (initialRows) => {
      const fixture = defaultFixture();
      fixture.panes["alpha-branch"] = [
        pane("%1", `Review ${"x".repeat(100)}`),
        pane("%2", "Fix navigation"),
      ];
      const model = send(
        agentModel(fixture, { width: 32, height: initialRows }),
        key("g"),
      ).model;
      const result = await run(model, (app, issued) =>
        Effect.gen(function* () {
          const before = app.captureFrame();
          yield* app.pressKey("x");
          if (initialRows !== 8) yield* app.resize(32, 8);
          const confirm = app.captureFrame();
          const cancelRow = rowOf(confirm, "esc:cancel");
          yield* clickLabel(app, "esc:cancel");
          const cancelled = app.captureFrame();
          yield* app.pressKey("x");
          yield* clickLabel(app, "enter:confirm");
          return { before, confirm, cancelRow, cancelled, issued };
        }),
      );
      expect(result.confirm).toContain("Kill pane alpha-branch");
      expect(result.confirm).toContain("…");
      expect(result.confirm).toContain("enter:confirm");
      expect(result.cancelRow).toBeGreaterThanOrEqual(2);
      expect(result.cancelRow).toBeLessThan(8);
      expect(blank(result.confirm, 8)).toBe(true);
      expect(result.cancelled).not.toContain("Kill Pane");
      if (initialRows === 8) expect(result.cancelled).toBe(result.before);
      expect(result.issued).toEqual(["wct/tui/KillPane"]);
    },
  );

  test("waiting rows cannot hide an active confirmation in a small viewport", async () => {
    const confirming = send(
      agentModel(defaultFixture(), { width: 60, height: 10 }),
      key("g"),
      key("x"),
    ).model;
    const model = send(
      { ...confirming, lifecycle: waitingEntries(`${ROOT}/alpha`, 12) },
      AppMessage.HoveredAgentRow({ itemIndex: null }),
    ).model;
    const frame = await run(model, (app) => Effect.succeed(app.captureFrame()));
    expect(frame).toContain("waiting-0");
    expect(frame).toContain("Kill Pane");
    expect(frame).toContain("enter:confirm");
    expect(frame).toContain("esc:cancel");
    expect(blank(frame, 10)).toBe(true);
  });

  test.each([17, 18, 19, 20])(
    "header and agent mouse targets stay aligned at %i columns",
    async (columns) => {
      const model = agentModel(defaultFixture(), { width: 32, height: 16 });
      const result = await run(model, (app) =>
        Effect.gen(function* () {
          yield* app.resize(columns, 16);
          const worktrees = app.captureFrame();
          const header = lines(worktrees)[0] ?? "";
          yield* app.click(header.indexOf("[Agents]"), 0);
          const agents = app.captureFrame();
          const selected: (string | undefined)[] = [];
          for (const row of [3, 4, 5, 6]) {
            yield* app.click(4, row);
            const current = app.root.model();
            selected.push(current && selectedPane(current));
          }
          const agentsHeader = lines(agents)[0] ?? "";
          const add = agentsHeader.indexOf("[+]");
          yield* app.click(add - 1, 0);
          const missed = app.root.model()?.mode.type;
          yield* app.click(add, 0);
          const opened = app.root.model()?.mode.type;
          return { worktrees, agents, selected, missed, opened, add };
        }),
      );
      const header = lines(result.worktrees)[0] ?? "";
      expect(header).toContain("[Agents]");
      expect(header.trimEnd().length).toBeLessThanOrEqual(columns);
      expect(lines(result.worktrees)[2]).toContain("alpha");
      const agentsHeader = lines(result.agents)[0] ?? "";
      expect(agentsHeader).toMatch(/\[(?:Worktrees|W)\]/);
      expect(agentsHeader.trimEnd().length).toBeLessThanOrEqual(columns);
      expect(lines(result.agents)[2]?.trim()).toBe("alpha");
      // Both lines of each agent select it.
      expect(result.selected).toEqual(["%1", "%1", "%2", "%2"]);
      expect(result.add).toBeGreaterThan(0);
      expect(result.missed).toBe("Navigate");
      expect(result.opened).toBe("AddProjectModal");
    },
  );

  test("a force close after shutdown removed every agent fits a 32×8 screen", async () => {
    const fixture = defaultFixture();
    const submitted = send(
      agentModel(fixture, { width: 32, height: 8 }),
      key("g"),
      key("end"),
      key("c"),
      key("enter"),
    ).model;
    const [id] = submitted.lifecycle.keys();
    if (!id) throw new Error("no lifecycle entry");
    const blocked = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      observed({ ...fixture, observations: new Map() }),
      AppMessage.FinishedLifecycle({
        key: id,
        messages: [],
        validated: null,
        followUp: {
          type: "close-blocked",
          result: { status: "blocked_by_changes" } as WorkspaceCloseResult,
        },
      }),
    ).model;
    const frame = await run(blocked, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(frame).toContain("Force Close Worktree");
    expect(frame).toContain("enter:force close");
    expect(frame).toContain("esc:cancel");
    expect(blank(frame, 8)).toBe(true);
  });
});
