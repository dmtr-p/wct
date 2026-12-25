import { OpenTui, OpenTuiSubscription } from "@effect/ui-opentui";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { TextAttributes } from "@opentui/core";
import { Effect, Schema } from "effect";
import { describe, expect, test } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import type { WorkspaceCloseResult } from "../../../src/services/workspace-service";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import { type AppModel, AppModelSchema } from "../../../src/tui/app/model";
import { update } from "../../../src/tui/app/update";
import { bodyView, footerView, headerView } from "../../../src/tui/app/view";
import { prFacts } from "../../helpers/pr";
import {
  agentModel,
  defaultFixture,
  observation,
  observed,
  pane,
  project,
  ROOT,
  selectedPane,
  waitingEntries,
  withAgentPr,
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
      OpenTuiSubscription.onKeyPress(({ key, ctrl }) =>
        AppMessage.PressedKey({ key, ctrl, at: Date.now() }),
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
  test("renders one checkout header above its agents and labels the header toggle", async () => {
    const frames = await run(agentModel(), (app) =>
      Effect.gen(function* () {
        const worktrees = app.captureFrame();
        yield* app.pressKey("g");
        const agents = app.captureFrame();
        app.root.send(AppMessage.AdvancedAgentSpinner());
        yield* app.settle;
        return { worktrees, agents, next: app.captureFrame() };
      }),
    );
    const header = lines(frames.worktrees)[0] ?? "";
    expect(header.indexOf("[Agents]")).toBeLessThan(header.indexOf("[+Add]"));
    // Worktree rows summarize their agents.
    expect(
      lines(frames.worktrees)[rowOf(frames.worktrees, "alpha-branch")],
    ).toContain("[1 blocked · 1 idle]");
    expect(lines(frames.agents)[0]).toContain("[Worktrees]");
    expect(
      lines(frames.agents)
        .slice(2, 10)
        .map((line) => line.trim()),
    ).toEqual([
      "alpha \uf418 alpha-branch",
      "Add agents view toggle | wct",
      "◉ Blocked · Claude",
      "Fix navigation",
      "○ Idle · Codex",
      "beta \uf418 beta-branch",
      "Review changes",
      "⠋ Working · Claude",
    ]);
    expect(frames.agents).not.toContain("─ Working");
    expect(lines(frames.agents)[5]).toMatch(/^   Fix navigation/);
    expect(frames.agents).not.toContain("%1");
    expect(frames.agents).not.toContain("empty");
    expect(frames.next).toBe(frames.agents.replace("⠋", "⠙"));
  });

  test("a shared PR has one link, opens its menu from either agent, and stays on one header during close", async () => {
    const fixture = defaultFixture();
    fixture.panes["beta-branch"] = [
      pane("%3", "Review changes"),
      pane("%4", "Check tests"),
    ];
    fixture.memberships["beta-branch"] = ["%3", "%4"];
    fixture.observations.set("%4", observation("%4", "working"));
    const model = send(
      withAgentPr(agentModel(fixture), prFacts()),
      key("g"),
      key("end"),
    ).model;
    const originalRow = await run(model, (app, issued) =>
      Effect.gen(function* () {
        const frame = app.captureFrame();
        expect(frame.match(/beta-branch/g)).toHaveLength(1);
        expect(frame.match(/#42/g)).toHaveLength(1);
        const header = rowOf(frame, "beta-branch");
        expect(lines(frame)[header]).toContain("#42");
        expect(rowOf(frame, "Review changes")).toBe(header + 1);
        expect(rowOf(frame, "Check tests")).toBe(header + 3);
        yield* clickLabel(app, "#42");
        expect(issued).toEqual(["wct/tui/OpenPrInBrowser"]);
        for (const move of ["down", "up"] as const) {
          yield* app.pressArrow(move);
          yield* app.pressKey("p");
          const menu = app.captureFrame();
          expect(rowOf(menu, "PR actions")).toBe(header + 1);
          expect(rowOf(menu, "Review changes")).toBeGreaterThan(
            rowOf(menu, "esc:close"),
          );
          yield* app.pressEscape;
        }
        return header;
      }),
    );
    const submitted = send(model, key("c"), key("enter")).model;
    const [id] = submitted.lifecycle.keys();
    if (!id) throw new Error("no lifecycle entry");
    const moved = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
    ).model;
    const closing = await run(moved, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(closing.match(/beta-branch/g)).toHaveLength(1);
    expect(closing.match(/#42/g)).toHaveLength(1);
    expect(rowOf(closing, "Review changes")).toBe(originalRow + 1);
    expect(rowOf(closing, "Preparing Workspace…")).toBe(originalRow + 3);
    expect(closing).not.toContain("Check tests");
  });

  test("hover marks a single-agent checkout without moving text or underlining the title", async () => {
    const fixture = defaultFixture();
    fixture.panes["alpha-branch"] = [pane("%1", "✳ Claude Code")];
    fixture.panes["beta-branch"] = [pane("%3", "Review Claude Code changes")];
    const model = withAgentPr(agentModel(fixture), prFacts());
    const result = await run(send(model, key("g")).model, (app) =>
      Effect.gen(function* () {
        const frame = app.captureFrame();
        const row = rowOf(frame, "Review Claude Code changes");
        const over = (x: number, y: number) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => app.setup.mockMouse.moveTo(x, y));
            yield* app.settle;
            return app.captureFrame();
          });
        const hover = yield* over(4, row);
        const title = app.setup
          .captureSpans()
          .lines[row]?.spans.find((span) => span.text.includes("Review"));
        const link = yield* over(model.width - 1, row - 1);
        const pr = app.setup
          .captureSpans()
          .lines[row - 1]?.spans.find((span) => span.text.includes("#42"));
        const current = app.root.model();
        const cleared = yield* over(4, 0);
        return {
          frame,
          title,
          hover,
          link,
          pr,
          cleared,
          selected: current && selectedPane(current),
        };
      }),
    );
    expect(result.frame).toContain("✳ Claude");
    expect(
      lines(result.hover)
        .slice(7, 10)
        .map((line) => line[0]),
    ).toEqual(["▎", "▎", "▎"]);
    expect(result.hover.replaceAll("▎", " ")).toBe(result.frame);
    expect(result.link).toBe(result.hover);
    expect(
      (result.pr?.attributes ?? 0) & TextAttributes.UNDERLINE,
    ).toBeTruthy();
    expect(result.selected).toBe("%1");
    expect(result.cleared).toBe(result.frame);
    expect(result.title?.text).toContain("Review Claude Code changes");
    expect((result.title?.attributes ?? 0) & TextAttributes.UNDERLINE).toBe(0);
  });

  test("the right-aligned PR icon and number open the PR without selecting or jumping", async () => {
    const model = withAgentPr(
      agentModel(defaultFixture(), { width: 32 }),
      prFacts({ state: "MERGED" }),
    );
    const result = await run(send(model, key("g")).model, (app, issued) =>
      Effect.gen(function* () {
        const frame = app.captureFrame();
        const row = rowOf(frame, "\uf419 #42");
        yield* clickLabel(app, "\uf419 #42");
        yield* clickLabel(app, "#42");
        const current = app.root.model();
        const selected = current && selectedPane(current);
        yield* app.click(26, row);
        const after = app.root.model();
        return {
          line: lines(frame)[row],
          issued,
          selected,
          after: after && selectedPane(after),
        };
      }),
    );
    expect(result.line).toMatch(/beta \uf418 beta-branch +\uf419 #42$/);
    expect(result.line?.length).toBe(32);
    expect(result.issued).toEqual([
      "wct/tui/OpenPrInBrowser",
      "wct/tui/OpenPrInBrowser",
    ]);
    expect(result.selected).toBe("%1");
    expect(result.after).toBe("%3");
  });

  test("a PR stays under the pointer when its agent becomes blocked", async () => {
    const model = send(withAgentPr(agentModel(), prFacts()), key("g")).model;
    const target = derive(model).agentView.items[2];
    if (!target) throw new Error("missing beta agent");
    const fixture = defaultFixture();
    fixture.observations.set("%1", observation("%1", "idle"));
    fixture.observations.set("%3", observation("%3", "blocked"));
    const refreshed = send(
      model,
      AppMessage.HoveredAgentRow({ itemId: target.id, pr: true }),
      observed(fixture),
    ).model;
    const frame = await run(refreshed, (app) =>
      Effect.succeed(app.setup.captureSpans()),
    );
    const pr = frame.lines[7]?.spans.find((span) => span.text.includes("#42"));
    expect((pr?.attributes ?? 0) & TextAttributes.UNDERLINE).toBeTruthy();
    expect(frame.lines[2]?.spans.some((span) => span.text.includes("▎"))).toBe(
      false,
    );
  });

  test("a short branch leaves room for the full project name", async () => {
    const fixture = defaultFixture();
    fixture.repos[0] = { ...project("alpha"), project: "alpha-platform" };
    const model = { ...agentModel(fixture, { width: 32 }), nerdFont: false };
    const frame = await run(send(model, key("g")).model, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(lines(frame)[2]?.trim()).toBe("alpha-platform ⎇ alpha-branch");
  });

  test.each([false, true])(
    "detached folders use a neutral separator (Nerd Font %s)",
    async (nerdFont) => {
      const fixture = defaultFixture();
      fixture.repos[0] = project("alpha", ["/work/alpha-branch"]);
      const model = { ...agentModel(fixture), nerdFont };
      const frame = await run(send(model, key("g")).model, (app) =>
        Effect.succeed(app.captureFrame()),
      );
      expect(lines(frame)[2]?.trim()).toBe("alpha · alpha-branch (detached)");
    },
  );

  test("a narrow checkout line keeps the full PR number and leaves the status line free", async () => {
    const fixture = defaultFixture();
    fixture.panes["beta-branch"] = [pane("%3", "  ")];
    const model = withAgentPr(
      { ...agentModel(fixture, { width: 18 }), nerdFont: false },
      prFacts({ number: 123456 }),
    );
    const frame = await run(send(model, key("g")).model, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(lines(frame)[7]?.trim()).toBe("b… ⎇ b… ↗ #123456");
    expect(lines(frame)[8]?.trim()).toBe("Untitled");
    expect(lines(frame)[9]?.trim()).toBe("⠋ Claude");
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
      agentModel(defaultFixture(), { width: 32, height: 16 }),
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
      rowOf(result.confirm, "Idle · Codex") + 1,
    );
    expect(rowOf(result.confirm, " beta")).toBeGreaterThan(
      rowOf(result.confirm, "Kill Pane"),
    );
    expect(blank(result.confirm, 16)).toBe(true);
    expect(result.cancelled).not.toContain("Kill Pane");
    expect(result.afterCancel).toEqual([]);
    expect(result.issued).toEqual(["wct/tui/KillPane"]);
    expect(result.pending).toBe("ConfirmAgentKill");
  });

  test("confirmation hover bolds only the action under the pointer without inverting colors", async () => {
    const model = send(agentModel(), key("g"), key("x")).model;
    await run(model, (app) =>
      Effect.gen(function* () {
        const frame = app.captureFrame();
        const row = rowOf(frame, "enter:confirm");
        const actions = lines(frame)[row] ?? "";
        const move = (x: number) =>
          Effect.gen(function* () {
            yield* Effect.promise(() => app.setup.mockMouse.moveTo(x, row));
            yield* app.settle;
            const spans = app.setup.captureSpans().lines[row]?.spans ?? [];
            expect(
              spans.some((span) => span.attributes & TextAttributes.INVERSE),
            ).toBe(false);
            return spans
              .filter((span) => span.attributes & TextAttributes.BOLD)
              .map((span) => span.text.trim());
          });
        const confirm = actions.indexOf("enter:confirm");
        const cancel = actions.indexOf("esc:cancel");
        expect(yield* move(confirm)).toEqual(["enter:confirm"]);
        expect(yield* move(cancel)).toEqual(["esc:cancel"]);
        expect(yield* move(cancel - 1)).toEqual([]);
        yield* move(confirm);
        yield* app.pressEscape;
        expect(app.root.model()?.mode.type).toBe("Navigate");
        expect(app.root.model()?.hoveredConfirmAction).toBeNull();
      }),
    );
  });

  test("the kill confirmation fills the sidebar and reflows on resize", async () => {
    const fixture = defaultFixture();
    const title = "Review navigation and confirmation handling";
    fixture.panes["alpha-branch"] = [
      pane("%1", title),
      pane("%2", "Fix navigation"),
    ];
    const model = send(agentModel(fixture), key("g"), key("x")).model;
    const frames = await run(model, (app) =>
      Effect.gen(function* () {
        const wide = app.captureFrame();
        yield* app.resize(44, 24);
        return { wide, narrow: app.captureFrame() };
      }),
    );
    const question = `Kill pane alpha-branch · ${title}?`;
    expect(frames.wide).toContain(question);
    expect(frames.narrow).not.toContain(question);
    for (const [frame, width] of [
      [frames.wide, 80],
      [frames.narrow, 44],
    ] as const) {
      const top = rowOf(frame, "Kill Pane");
      expect(lines(frame)[top]?.trimEnd()).toHaveLength(width);
      expect(rowOf(frame, "enter:confirm") - top).toBe(width === 80 ? 3 : 4);
    }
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
          // Cancel leaves the pointer over a restored agent. Compare both frames without hover.
          yield* Effect.promise(() => app.setup.mockMouse.moveTo(4, 0));
          yield* app.settle;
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
      AppMessage.HoveredAgentRow({ itemId: null }),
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
          expect(app.setup.renderer.hasSelection).toBe(false);
          const agents = app.captureFrame();
          const selected: (string | undefined)[] = [];
          for (const row of [2, 3, 4, 5, 6, 7]) {
            yield* app.click(4, row);
            expect(app.setup.renderer.hasSelection).toBe(false);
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
      expect(lines(result.agents)[2]?.trim()).toContain("alpha \uf418 alpha");
      expect(result.selected).toEqual(["%1", "%1", "%1", "%2", "%2", "%3"]);
      expect(result.add).toBeGreaterThan(0);
      expect(result.missed).toBe("Navigate");
      expect(result.opened).toBe("AddProjectModal");
    },
  );

  test("close progress follows the Workspace after its agents disappear", async () => {
    const fixture = defaultFixture();
    const submitted = send(
      agentModel(fixture),
      key("g"),
      key("c"),
      key("enter"),
    ).model;
    const [id] = submitted.lifecycle.keys();
    if (!id) throw new Error("no lifecycle entry");
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: { _tag: "RunningDown", name: "Stop containers" },
      }),
    ).model;
    await run(closing, (app) =>
      Effect.gen(function* () {
        const frame = app.captureFrame();
        expect(frame).not.toContain("Add agents view toggle");
        expect(frame).not.toContain("Blocked · Claude");
        expect(frame).toContain("Fix navigation");
        expect(frame).toContain("Idle · Codex");
        expect(frame.match(/Down: Stop containers/g)).toHaveLength(1);
        expect(frame).not.toContain("Esc cancels");

        const header = "alpha \uf418 alpha-branch";
        const originalRow = rowOf(frame, header);
        expect(rowOf(frame, "Down: Stop containers…")).toBe(originalRow + 1);
        const observations = new Map(fixture.observations);
        observations.delete("%1");
        app.root.send(
          observed({ ...fixture, observations: new Map(observations) }),
        );
        yield* app.settle;
        const sibling = app.captureFrame();
        expect(sibling.match(/alpha-branch/g)).toHaveLength(1);
        expect(rowOf(sibling, "Down: Stop containers…")).toBe(originalRow + 1);
        expect(rowOf(sibling, "Fix navigation")).toBe(originalRow + 2);
        observations.delete("%2");
        app.root.send(observed({ ...fixture, observations }));
        yield* app.settle;
        const retained = app.captureFrame();
        expect(rowOf(retained, header)).toBe(originalRow);
        expect(rowOf(retained, "Down: Stop containers…")).toBe(originalRow + 1);
        expect(rowOf(retained, "beta-branch")).toBeGreaterThan(originalRow + 1);
        expect(retained).not.toContain("Fix navigation");
        yield* app.click(4, originalRow);
        expect(app.root.model()?.agentNav.selection).toBeNull();

        yield* app.resize(32, 8);
        app.root.send(observed({ ...fixture, observations: new Map() }));
        app.root.send(
          AppMessage.ChangedLifecyclePhase({
            key: id,
            phase: { _tag: "RemovingWorktree" },
          }),
        );
        yield* app.settle;
        const removing = app.captureFrame();
        expect(removing).not.toContain("No running agents");
        expect(rowOf(removing, header)).toBe(originalRow);
        expect(rowOf(removing, "Removing worktree…")).toBe(originalRow + 1);
        expect(blank(removing, 8)).toBe(true);

        app.root.send(
          AppMessage.FinishedLifecycle({
            key: id,
            messages: [],
            validated: null,
            followUp: null,
          }),
        );
        yield* app.settle;
        const finished = app.captureFrame();
        expect(finished).toContain("No running agents");
        expect(finished).not.toContain("alpha-branch");
        expect(finished).not.toContain("Removing worktree");
      }),
    );
  });

  test("a closing agent keeps its clickable PR on the checkout line after pane exit", async () => {
    const fixture = defaultFixture();
    const submitted = send(
      withAgentPr(
        { ...agentModel(fixture, { width: 32, height: 8 }), nerdFont: false },
        prFacts({ number: 123456 }),
      ),
      key("g"),
      key("end"),
      key("c"),
      key("enter"),
    ).model;
    const [id] = submitted.lifecycle.keys();
    if (!id) throw new Error("no lifecycle entry");
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: { _tag: "StoppingTmuxSession" },
      }),
    ).model;
    await run(closing, (app, issued) =>
      Effect.gen(function* () {
        for (const live of [true, false]) {
          if (!live) {
            app.root.send(observed({ ...fixture, observations: new Map() }));
            app.root.send(
              AppMessage.ChangedPrState({
                state: { ...closing.pr, associations: new Map() },
              }),
            );
            yield* app.settle;
          }
          const frame = app.captureFrame();
          const header = rowOf(frame, "beta ⎇ beta-branch");
          expect(lines(frame)[header]).toMatch(
            /beta ⎇ beta-branch +↗ #123456$/,
          );
          expect(rowOf(frame, "Stopping tmux session…")).toBe(header + 1);
          expect(frame).not.toContain("Review changes");
          expect(frame).not.toContain("Working · Claude");
          expect(frame.match(/#123456/g)).toHaveLength(1);
          yield* app.click(4, header);
          yield* app.click(4, header);
          expect(app.root.model()?.lastClick).toBeNull();
          yield* clickLabel(app, "#123456");
        }
        expect(issued).toEqual([
          "wct/tui/OpenPrInBrowser",
          "wct/tui/OpenPrInBrowser",
        ]);
      }),
    );
  });

  test("a kill prompt keeps the closing pane's progress and header on a 32×8 screen", async () => {
    const submitted = send(
      agentModel(defaultFixture(), { width: 32, height: 8 }),
      key("g"),
      key("end"),
      key("c"),
      key("enter"),
    ).model;
    const [id] = submitted.lifecycle.keys();
    if (!id) throw new Error("no lifecycle entry");
    const waiting = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: {
          _tag: "Waiting",
          mainRepoPath: `${ROOT}/beta`,
          branch: "beta-branch",
        },
      }),
    ).model;
    await run(waiting, (app) =>
      Effect.gen(function* () {
        expect(app.captureFrame()).toContain("(Esc cancels)");
        yield* app.pressKey("x");
        const frame = app.captureFrame();
        expect(rowOf(frame, "beta-branch")).toBe(2);
        expect(rowOf(frame, "Waiting")).toBe(3);
        expect(rowOf(frame, "Kill Pane")).toBe(4);
        expect(frame).not.toContain("Esc cancels");
        expect(frame).toContain("enter:confirm");
        expect(frame).toContain("esc:cancel");
        expect(blank(frame, 8)).toBe(true);
        yield* app.pressEscape;
        expect(app.captureFrame()).toContain("(Esc cancels)");
      }),
    );
  });

  test("a force close after shutdown removed every agent fits a 32×8 screen", async () => {
    const fixture = defaultFixture();
    const submitted = send(
      withAgentPr(agentModel(fixture, { width: 32, height: 8 }), prFacts()),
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
      AppMessage.ChangedPrState({
        state: { ...submitted.pr, associations: new Map() },
      }),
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
    const frame = await run(blocked, (app, issued) =>
      Effect.gen(function* () {
        yield* clickLabel(app, "#42");
        expect(issued).toEqual(["wct/tui/OpenPrInBrowser"]);
        expect(app.root.model()?.mode.type).toBe("ConfirmCloseForce");
        expect(app.root.model()?.confirmPending).toBeNull();
        return app.captureFrame();
      }),
    );
    expect(frame).toContain("beta \uf418 beta-branch");
    expect(frame).toContain("Force Close Worktree");
    expect(frame).toContain("enter:force close");
    expect(frame).toContain("esc:cancel");
    expect(blank(frame, 8)).toBe(true);
    const forced = send(blocked, key("enter")).model;
    const pending = await run(forced, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(rowOf(pending, "beta-branch")).toBe(2);
    expect(rowOf(pending, "Preparing Workspace…")).toBe(3);
    expect(rowOf(pending, "Force Close Worktree")).toBe(4);
    expect(pending).toContain("enter:force close");
    expect(pending).toContain("esc:cancel");
    expect(blank(pending, 8)).toBe(true);
  });
});
