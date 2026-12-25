import { OpenTuiTest } from "@effect/ui-opentui/testing";
import { TextAttributes } from "@opentui/core";
import { Deferred, Effect, Layer, Stream } from "effect";
import { describe, expect, test } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import type { PrFacts } from "../../../src/services/pr-model";
import { workspaceSessionTarget } from "../../../src/services/session-identity";
import type { TmuxPaneInfo } from "../../../src/services/tmux";
import { App } from "../../../src/tui/app/App";
import {
  CommandsLayer,
  FetchMergeSnapshot,
} from "../../../src/tui/app/commands";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import {
  AgentObserver,
  emptyPrState,
  PrHub,
  type PrState,
  TuiObservation,
  WaitCancellationsLayer,
} from "../../../src/tui/app/services";
import {
  confirmModalRowCount,
  type ConfirmMode,
} from "../../../src/tui/confirm";
import { HEADER_ROWS } from "../../../src/tui/header";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
import type { RepoInfo } from "../../../src/tui/types";
import { prFacts } from "../../helpers/pr";
import { verifiedSession, withTestServices } from "../../helpers/services";
import { REPO, repo } from "./fixtures";

type Mounted = OpenTuiTest.MountedApp<
  AppModel,
  AppMessage,
  { width: number; height: number }
>;

const NO_CLIENT = "No tmux client found";

function testLayer(
  repos: RepoInfo[],
  refreshes: unknown[][] = [],
  hub: { state?: PrState; refreshed?: Effect.Effect<void> } = {},
) {
  const observation = Layer.succeed(
    TuiObservation,
    TuiObservation.of({
      nextSeq: Effect.succeed(1),
      repositories: Effect.succeed({ seq: 1, repos }),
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
      state: Stream.concat(
        Stream.make(hub.state ?? emptyPrState()),
        Stream.never,
      ),
      updateRepositories: () => Effect.void,
      refresh: (...args) =>
        Effect.sync(() => void refreshes.push(args)).pipe(
          Effect.andThen(hub.refreshed ?? Effect.void),
        ),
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
  return CommandsLayer.pipe(
    Layer.merge(
      FetchMergeSnapshot.toLayer(({ token, pr }) =>
        Effect.succeed(
          AppMessage.LoadedMergeSnapshot({
            token,
            snapshot: {
              pr,
              queueRequired: pr.isMergeQueueEnabled,
              methods: pr.isMergeQueueEnabled
                ? null
                : ["SQUASH", "REBASE", "MERGE"],
              configurationError: null,
            },
            error: null,
          }),
        ),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(observation, prHub, agents, WaitCancellationsLayer),
    ),
  );
}

function run<A>(
  options: {
    repos: RepoInfo[];
    width?: number;
    height?: number;
    refreshes?: unknown[][];
    hub?: Parameters<typeof testLayer>[2];
  },
  body: (app: Mounted) => Effect.Effect<A>,
) {
  const size = { width: options.width ?? 60, height: options.height ?? 14 };
  return runBunPromise(
    withTestServices(
      Effect.gen(function* () {
        const app = yield* OpenTuiTest.mount(App, size, size);
        yield* app.settle;
        return yield* body(app);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          testLayer(options.repos, options.refreshes, options.hub),
        ),
      ),
    ),
  );
}

function send(app: Mounted, ...messages: AppMessage[]) {
  return Effect.gen(function* () {
    for (const message of messages) app.root.send(message);
    yield* app.settle;
  });
}

const ARROWS = new Set(["up", "down", "left", "right"]);

function presses(app: Mounted, ...names: string[]) {
  return Effect.gen(function* () {
    for (const name of names)
      if (ARROWS.has(name))
        yield* app.pressArrow(name as "up" | "down" | "left" | "right");
      else yield* app.pressKey(name);
  });
}

function model(app: Mounted): AppModel {
  const current = app.root.model();
  if (!current) throw new Error("no model");
  return current;
}

/** Screen rows, without the newline that ends the last one. */
const lines = (app: Mounted) =>
  app.captureFrame().replace(/\n$/, "").split("\n");

function selectedBranch(app: Mounted): string | undefined {
  const current = model(app);
  const { treeItems, filteredRepos } = derive(current);
  const item = treeItems[current.nav.selectedIndex];
  return item?.type === "worktree"
    ? filteredRepos[item.repoIndex]?.worktrees[item.worktreeIndex]?.branch
    : undefined;
}

function features(count: number): RepoInfo {
  return repo([
    "main",
    ...Array.from({ length: count }, (_, i) => `feature/${i}`),
  ]);
}

function prState(branch: string, pr: PrFacts): PrState {
  return {
    ...emptyPrState(),
    associations: new Map([
      [
        workspaceIdentityKey(REPO, branch),
        {
          pr,
          candidates: [],
          newerOpenPr: null,
          fetchedAt: 1,
          lastError: null,
        },
      ],
    ]),
  };
}

/** Screen line of the last tree row: the header and spacer sit above it. */
function lastViewportLine(app: Mounted) {
  return HEADER_ROWS + derive(model(app)).viewportRows - 1;
}

describe("tree rows on screen", () => {
  test("a click past an expanded PR row selects the row under the pointer", async () => {
    const result = await run(
      { repos: [repo(["main", "feature/a", "feature/b"])] },
      (app) =>
        Effect.gen(function* () {
          yield* send(
            app,
            AppMessage.ChangedPrState({
              state: prState("feature/a", prFacts({ number: 7 })),
            }),
          );
          yield* presses(app, "down", "down", "right");
          const frame = lines(app);
          const y = frame.findIndex((line) => line.includes("feature/b"));
          yield* app.click(8, y);
          return {
            pr: frame.findIndex((line) => line.includes("#7")),
            y,
            selected: selectedBranch(app),
          };
        }),
    );
    expect(result.pr).toBeGreaterThan(-1);
    expect(result.y).toBe(result.pr + 1);
    expect(result.selected).toBe("feature/b");
  });

  test("the wheel scrolls rows out of the viewport under a fixed header", async () => {
    const frame = await run({ repos: [features(30)] }, (app) =>
      Effect.gen(function* () {
        for (let i = 0; i < 3; i++)
          yield* Effect.promise(() => app.setup.mockMouse.scroll(5, 5, "down"));
        yield* app.settle;
        return lines(app);
      }),
    );
    expect(frame[0]).toContain("[Agents] [+Add]");
    expect(frame.join("\n")).not.toContain(" demo");
    expect(frame.join("\n")).not.toContain("○ main");
    expect(frame[HEADER_ROWS]).toContain("○ feature/1");
  });

  test("a horizontal wheel leaves the tree where it is", async () => {
    const offset = await run({ repos: [features(30)] }, (app) =>
      Effect.gen(function* () {
        for (const direction of ["left", "right"] as const)
          yield* Effect.promise(() =>
            app.setup.mockMouse.scroll(5, 5, direction),
          );
        yield* app.settle;
        return derive(model(app)).scrollOffset;
      }),
    );
    expect(offset).toBe(0);
  });

  test("expanded rows show git stats, the compact PR row, and panes", async () => {
    const base = repo(["main", "feature"]);
    const stats: RepoInfo = {
      ...base,
      worktrees: base.worktrees.map((wt) =>
        wt.branch === "feature"
          ? { ...wt, changedFiles: 3, sync: { ahead: 1, behind: 0 } }
          : wt,
      ),
    };
    const result = await run({ repos: [stats], width: 60, height: 20 }, (app) =>
      Effect.gen(function* () {
        const feature = stats.worktrees[1];
        if (!feature) throw new Error("fixture");
        const session = verifiedSession(workspaceSessionTarget(REPO, feature));
        const pane = (
          paneIndex: number,
          command: string,
          flags: Partial<TmuxPaneInfo> = {},
        ): TmuxPaneInfo => ({
          paneId: `%${paneIndex}`,
          paneIndex,
          command,
          window: "1",
          zoomed: false,
          active: false,
          ...flags,
        });
        yield* send(
          app,
          AppMessage.ReceivedSessions({
            observed: {
              seq: 100,
              sessions: [session],
              panes: new Map([
                [
                  session.name,
                  [
                    pane(0, "vim", { zoomed: true, active: true }),
                    pane(1, "node", { zoomed: true }),
                    pane(2, "bun run dev --watch --hot"),
                  ],
                ],
              ]),
              failed: false,
            },
          }),
          AppMessage.ChangedPrState({
            state: prState("feature", prFacts({ title: "Fix login" })),
          }),
        );
        const collapsed = app.captureFrame();
        yield* presses(app, "down", "down", "right");
        const expanded = app.captureFrame();
        yield* app.resize(24, 20);
        yield* app.settle;
        return { collapsed, expanded, narrow: app.captureFrame() };
      }),
    );
    expect(result.collapsed).not.toContain("~3");
    expect(result.expanded).toContain("↑1 ~3");
    expect(result.expanded).toContain("#42");
    expect(result.expanded).toContain("✓1");
    // The compact PR row omits the title.
    expect(result.expanded).not.toContain("Fix login");
    expect(result.expanded).toContain("Panes (3)");
    expect(result.expanded).toContain("🔍 1:0 vim");
    expect(result.expanded).toContain("1:1 node");
    expect(result.expanded.match(/🔍/g)).toHaveLength(1);
    expect(result.expanded).toContain("1:2 bun run dev --watch --hot");
    // A narrow pane row keeps its window:index prefix and truncates the command.
    expect(result.narrow).toMatch(/1:2 bun[^\n]*…/);
    expect(result.narrow).not.toContain("bun run dev --watch");
  });

  test("requested changes, failing jobs and review context appear together", async () => {
    const long = { ...repo(), project: "a-very-long-project-name" };
    const frame = await run({ repos: [long], width: 80, height: 24 }, (app) =>
      Effect.gen(function* () {
        yield* send(
          app,
          AppMessage.ChangedPrState({
            state: prState(
              "feature",
              prFacts({
                reviewDecision: "CHANGES_REQUESTED",
                reviews: {
                  requests: [
                    { login: "amy", excerpt: "Handle empty branches", url: "" },
                  ],
                  more: false,
                  approvals: 0,
                },
                checks: [
                  { name: "linux", required: true, outcome: "failed" },
                  { name: "mac", required: true, outcome: "pending" },
                ],
              }),
            ),
          }),
        );
        yield* presses(app, "down", "down", "right", "down", "right");
        return app.captureFrame();
      }),
    );
    expect(frame).toMatch(/a-very-long-… +Merge +Review +Checks/);
    expect(frame).toMatch(/#42 +blocked +changes requested \(1\) +✗1 ◌1/);
    expect(frame.match(/changes requested/g)).toHaveLength(1);
    expect(frame).toContain("@amy · Handle empty branches");
    expect(frame).toContain("failed · required · linux");
  });
  test("stale PR facts without checks say so in the compact row", async () => {
    const frame = await run({ repos: [repo()] }, (app) =>
      Effect.gen(function* () {
        yield* send(
          app,
          AppMessage.ChangedPrState({
            state: prState(
              "feature",
              prFacts({
                checks: null,
                checksComplete: false,
                lastError: "offline",
              }),
            ),
          }),
        );
        yield* presses(app, "down", "down", "right");
        return app.captureFrame();
      }),
    );
    const prLine = frame.split("\n").find((line) => line.includes("#42"));
    expect(prLine).toContain("stale");
    expect(prLine).not.toContain("✓1");
  });

  test("a long project name truncates within a narrow terminal", async () => {
    const long = { ...repo(), project: "a-very-long-project-name-indeed" };
    const frame = await run({ repos: [long], width: 20 }, (app) =>
      Effect.succeed(app.captureFrame()),
    );
    expect(frame).not.toContain("a-very-long-project-name-indeed");
    expect(frame).toContain(" a-very-long-projec…");
  });

  test("a form modal over a tall tree keeps the header and its own border", async () => {
    const frame = await run({ repos: [features(40)] }, (app) =>
      Effect.gen(function* () {
        yield* app.pressKey("o");
        return lines(app);
      }),
    );
    expect(frame.length).toBeLessThanOrEqual(14);
    expect(frame[0]?.startsWith("wct")).toBe(true);
    expect(frame[0]).toContain("[+Add]");
    const top = frame.findIndex((line) => line.includes("Select mode"));
    expect(top).toBeGreaterThan(0);
    expect(frame[top]).toContain("╭");
    expect(frame.findIndex((line) => line.includes("╰"))).toBeGreaterThan(top);
  });
});

describe("status bar and chrome", () => {
  test("Navigate and Expanded show no hint lines; the tree fills the viewport", async () => {
    const result = await run({ repos: [features(30)] }, (app) =>
      Effect.gen(function* () {
        // The test layer reports no tmux client, so its line takes the footer.
        const navigate = lines(app);
        const navigateLast = lastViewportLine(app);
        yield* presses(app, "down", "down", "right");
        return { navigate, navigateLast, expanded: lines(app) };
      }),
    );
    for (const frame of [result.navigate, result.expanded]) {
      expect(frame.join("\n")).not.toContain("↑↓:navigate");
      expect(frame.join("\n")).not.toContain("q:quit");
      expect(frame).toHaveLength(14);
      expect(frame[13]).toContain(NO_CLIENT);
    }
    expect(result.navigateLast).toBe(12);
    expect(result.navigate[12]).toContain("feature/8");
  });

  test("search shows the query and hints in three rows below the tree", async () => {
    const result = await run({ repos: [features(30)] }, (app) =>
      Effect.gen(function* () {
        yield* app.pressKey("/");
        yield* app.typeText("feat");
        yield* app.settle;
        return {
          frame: lines(app),
          last: lastViewportLine(app),
          query: model(app).searchQuery,
        };
      }),
    );
    const { frame, last, query } = result;
    expect(query).toBe("feat");
    expect(frame).toHaveLength(14);
    expect(frame[13]).toContain("esc:cancel  enter:done");
    expect(frame[12]?.trim()).toBe("/feat");
    expect(frame[11]?.trim()).toMatch(/^─+$/);
    expect(frame[10]).toContain(NO_CLIENT);
    expect(last).toBe(9);
    expect(frame[9]).toContain("feature/");
    expect(frame.join("\n")).not.toContain("○ main");
  });

  test("a PR error renders on one truncated row and the tree budget accounts for it", async () => {
    const result = await run({ repos: [features(30)], width: 40 }, (app) =>
      Effect.gen(function* () {
        const error = (message: string) =>
          send(
            app,
            AppMessage.ChangedPrState({
              state: { ...emptyPrState(), errors: new Map([[REPO, message]]) },
            }),
          );
        yield* error(
          "gh: HTTP 502 from api.github.com while fetching pull requests for a-very-long-project-name",
        );
        const long = { frame: lines(app), last: lastViewportLine(app) };
        yield* error("gh: HTTP 502\nadvice: try again later");
        yield* app.resize(80, 14);
        yield* app.settle;
        return { long, multi: lines(app) };
      }),
    );
    const { frame, last } = result.long;
    expect(frame).toHaveLength(14);
    expect(frame[13]).toContain("⚠ gh: HTTP 502");
    expect(frame[12]).toContain(NO_CLIENT);
    expect(last).toBe(11);
    expect(frame[11]).toContain("feature/");
    expect(result.multi[13]).toContain(
      "⚠ gh: HTTP 502 advice: try again later",
    );
  });

  test("a tmux error wider than a narrow terminal stays on one row", async () => {
    const frame = await run({ repos: [features(20)], width: 45 }, (app) =>
      Effect.succeed(lines(app)),
    );
    expect(frame).toHaveLength(14);
    expect(frame[13]).toContain(NO_CLIENT);
    // Rows: repo, main, feature/0 … feature/8 fill the 11-row viewport.
    expect(frame[12]).toContain("feature/8");
  });
});

describe("inline confirmations on screen", () => {
  test("the dialog occupies exactly its counted rows and is not repeated in the footer", async () => {
    const result = await run(
      { repos: [features(5)], width: 24, height: 24 },
      (app) =>
        Effect.gen(function* () {
          yield* presses(app, "down", "down", "down", "c");
          const current = model(app);
          return {
            frame: lines(app),
            rows: confirmModalRowCount(
              current.mode as ConfirmMode,
              current.width,
            ),
          };
        }),
    );
    const { frame, rows } = result;
    expect(rows).toBeGreaterThan(5);
    const branch = frame.findIndex((line) => line.includes("feature/1"));
    expect(frame[branch + 1]).toContain("Close Worktree");
    expect(frame[branch + rows + 1]).toContain("feature/2");
    expect(frame.join("\n").match(/Close worktree/g)).toHaveLength(1);
  });

  test("project removal explains that worktrees are kept", async () => {
    const frame = await run({ repos: [repo()], width: 80 }, (app) =>
      Effect.gen(function* () {
        yield* app.pressKey("DELETE");
        return app.captureFrame();
      }),
    );
    expect(frame).toContain("Remove Project");
    expect(frame).toContain(
      "Remove project demo? Its sessions will be stopped; worktrees will be kept.",
    );
    expect(frame).toContain("enter:remove");
    expect(frame).toContain("esc:cancel");
  });

  test("clicking the dialog's actions cancels or confirms", async () => {
    const result = await run(
      { repos: [repo()], width: 60, height: 20 },
      (app) =>
        Effect.gen(function* () {
          const clickText = (text: string) => {
            const frame = lines(app);
            const y = frame.findIndex((line) => line.includes(text));
            return app.click((frame[y]?.indexOf(text) ?? 0) + 1, y);
          };
          yield* presses(app, "down", "down", "c");
          yield* clickText("esc:cancel");
          expect(app.setup.renderer.hasSelection).toBe(false);
          const cancelled = model(app);
          yield* presses(app, "c");
          yield* clickText("enter:confirm");
          expect(app.setup.renderer.hasSelection).toBe(false);
          return { cancelled, confirmed: model(app) };
        }),
    );
    expect(result.cancelled.mode.type).toBe("Navigate");
    expect(result.cancelled.actionError).toBeNull();
    // The submitted close ran; the test services cannot resolve its target.
    expect(result.confirmed.mode.type).toBe("Navigate");
    expect(result.confirmed.actionError?.message).toContain("Main Repository");
  });
});

describe("PR menu on screen", () => {
  test("a short terminal gives the merge confirmation priority over a full tree", async () => {
    const result = await run(
      { repos: [features(16)], width: 30, height: 15 },
      (app) =>
        Effect.gen(function* () {
          const pr = prFacts({ headRefName: "feature/" + "x".repeat(60) });
          yield* send(
            app,
            AppMessage.ChangedPrState({ state: prState("feature/0", pr) }),
          );
          yield* presses(app, "down", "down", "right", "down", "p");
          yield* app.settle;
          const opening = lines(app).findIndex((line) =>
            line.includes("Merge…"),
          );
          if (opening < 0) throw new Error("Missing merge action");
          yield* app.click(6, opening);
          expect(app.setup.renderer.hasSelection).toBe(false);
          const commit = lines(app).findIndex((line) =>
            line.includes("Commit abc123"),
          );
          if (commit < 0) throw new Error("Missing commit information");
          yield* app.click(6, commit);
          expect(app.setup.renderer.hasSelection).toBe(true);
          return { opening, rows: lines(app) };
        }),
    );
    const frame = result.rows.join("\n");
    expect(frame).toContain("→ main");
    expect(frame).toContain("Commit abc123");
    expect(frame).toContain("Merge commit");
    expect(
      result.rows.findIndex((line) => line.includes("enter:squash")),
    ).toBeGreaterThan(result.opening);
  });

  test.each([false, true])(
    "a narrow queue confirmation stays visible below the opening click (long branches %s)",
    async (long) => {
      const result = await run(
        { repos: [repo()], width: 24, height: 24 },
        (app) =>
          Effect.gen(function* () {
            yield* send(
              app,
              AppMessage.ChangedPrState({
                state: prState(
                  "feature",
                  prFacts({
                    isMergeQueueEnabled: true,
                    headRefName: long
                      ? "feature/" + "x".repeat(200)
                      : "feature",
                    baseRefName: long ? "release/" + "y".repeat(200) : "main",
                  }),
                ),
              }),
            );
            yield* presses(app, "down", "down", "right", "down", "p");
            yield* app.settle;
            const opening = lines(app).findIndex((line) =>
              line.includes("Add to"),
            );
            if (opening < 0) throw new Error("Missing queue action");
            yield* app.click(6, opening);
            const confirm = lines(app).findIndex((line) =>
              line.includes("enter:queue esc:back"),
            );
            return { opening, confirm, frame: app.captureFrame() };
          }),
      );
      if (long) {
        expect(result.frame).toContain("feature/xxxxxxxxxxx…");
        expect(result.frame).toContain("→ release/yyyyyyyyy…");
      } else expect(result.frame).toContain("feature → main");
      expect(result.frame).toContain("Commit abc123");
      expect(result.confirm).toBeGreaterThan(result.opening);
    },
  );

  test("opens directly below the PR row and closes back to the same rows", async () => {
    const result = await run(
      { repos: [features(16)], width: 60, height: 15 },
      (app) =>
        Effect.gen(function* () {
          yield* send(
            app,
            AppMessage.ChangedPrState({
              state: prState("feature/8", prFacts({ number: 7 })),
            }),
          );
          yield* presses(
            app,
            ...Array.from({ length: 10 }, () => "down"),
            "right",
            "down",
          );
          const before = lines(app);
          yield* presses(app, "p");
          const menu = lines(app);
          yield* app.pressEscape;
          return { before, menu, after: lines(app) };
        }),
    );
    const { before, menu, after } = result;
    const pr = menu.findIndex((line) => line.includes("#7"));
    expect(pr).toBeGreaterThan(0);
    expect(menu[pr + 1]).toContain("PR actions");
    expect(menu.join("\n")).toContain("esc:close");
    expect(after).toEqual(before);
  });

  test("hover underlines an available action and keeps the keyboard selection", async () => {
    await run({ repos: [repo()], height: 24 }, (app) =>
      Effect.gen(function* () {
        yield* send(
          app,
          AppMessage.ChangedPrState({
            state: prState("feature", prFacts({ number: 7 })),
          }),
        );
        yield* presses(app, "down", "down", "right", "down", "p");
        yield* app.settle;
        const underlined = () =>
          app.setup
            .captureSpans()
            .lines.flatMap((row) => row.spans)
            .filter((span) => span.attributes & TextAttributes.UNDERLINE)
            .map((span) => span.text);
        const bold = (label: string) =>
          app.setup
            .captureSpans()
            .lines.flatMap((row) => row.spans)
            .some(
              (span) =>
                span.text.includes(label) &&
                (span.attributes & TextAttributes.BOLD) !== 0,
            );
        const hover = (label: string) =>
          Effect.gen(function* () {
            const frame = lines(app);
            const y = frame.findIndex((row) => row.includes(label));
            if (y < 0) throw new Error(`Missing ${label}`);
            const x = frame[y]?.indexOf(label) ?? 0;
            yield* Effect.promise(() => app.setup.mockMouse.moveTo(x, y));
            yield* app.settle;
            return underlined();
          });
        expect(yield* hover("Refresh")).toEqual(["Refresh"]);
        expect(model(app).prMenu?.selected).toBe(0);
        expect(yield* hover("Open in GitHub")).toEqual(["Open in GitHub"]);
        expect(yield* hover("esc:close")).toEqual([]);
        expect(bold("esc:close")).toBe(true);
        yield* hover("Refresh");
        expect(bold("esc:close")).toBe(false);
        yield* app.pressEnter;
        yield* app.settle;
        expect(model(app).prMenu?.state.screen).toBe("confirm");
        expect(yield* hover("Rebase")).toEqual(["○ Rebase"]);
        const color = () =>
          app.setup
            .captureSpans()
            .lines.flatMap((row) => row.spans)
            .find((span) => span.text.includes("enter:squash"))
            ?.fg.toString();
        const waiting = color();
        yield* send(
          app,
          AppMessage.ResumedPrMenuInput({
            id: model(app).prMenu?.pauses.enter ?? -1,
          }),
        );
        expect(color()).not.toBe(waiting);
        for (const label of ["enter:squash and merge", "esc:back"]) {
          expect(bold(label)).toBe(false);
          yield* hover(label);
          expect(bold(label)).toBe(true);
        }
        expect(yield* hover("Commit abc123")).toEqual([]);
      }),
    );
  });

  test("clicking esc:close closes the menu", async () => {
    const mode = await run({ repos: [repo()], height: 24 }, (app) =>
      Effect.gen(function* () {
        yield* send(
          app,
          AppMessage.ChangedPrState({
            state: prState("feature", prFacts({ number: 7 })),
          }),
        );
        yield* presses(app, "down", "down", "right", "down", "p");
        const y = lines(app).findIndex((row) => row.includes("esc:close"));
        yield* app.click(4, y);
        return model(app).mode.type;
      }),
    );
    expect(mode).toBe("Expanded");
  });

  test("p on a PR row opens the menu and clicking an option runs it", async () => {
    const refreshes: unknown[][] = [];
    const finished = Deferred.makeUnsafe<void>();
    const result = await run(
      {
        repos: [repo(["main", "feature"])],
        height: 20,
        refreshes,
        hub: {
          state: prState("feature", prFacts({ number: 7 })),
          refreshed: Deferred.await(finished),
        },
      },
      (app) =>
        Effect.gen(function* () {
          yield* presses(app, "down", "down", "right", "down", "p");
          const menu = lines(app);
          const y = menu.findIndex((line) => line.includes("Refresh"));
          // The blank end of the row belongs to its option.
          yield* app.click(50, y);
          const during = lines(app)[y];
          const mode = model(app).mode.type;
          Deferred.doneUnsafe(finished, Effect.void);
          yield* app.settle;
          return { menu, during, mode, after: lines(app)[y] };
        }),
    );
    const menu = result.menu.join("\n");
    expect(menu).toContain("Open in GitHub");
    expect(menu).toContain("esc:close");
    expect(refreshes).toEqual([["action", REPO]]);
    expect(result.mode).toBe("PrMenu");
    expect(result.during).toMatch(/[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏] Refreshing…/u);
    expect(result.after).toContain("▸ Refresh ");
  });
});
