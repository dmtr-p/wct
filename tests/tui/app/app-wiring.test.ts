import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenTuiTest } from "@effect/ui-opentui/testing";
import {
  Deferred,
  type Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Queue,
  Stream,
} from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import { commandError } from "../../../src/errors";
import { workspaceSessionTarget } from "../../../src/services/session-identity";
import type { TmuxPaneInfo } from "../../../src/services/tmux";
import type { WorkspaceServiceImplementation } from "../../../src/services/workspace-service";
import { App } from "../../../src/tui/app/App";
import { CommandsLayer } from "../../../src/tui/app/commands";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import {
  AgentObserver,
  emptyPrState,
  PrHub,
  TuiObservation,
  WaitCancellationsLayer,
} from "../../../src/tui/app/services";
import {
  registryChanges,
  subscriptions,
} from "../../../src/tui/app/subscriptions";
import { update } from "../../../src/tui/app/update";
import type { RepoInfo } from "../../../src/tui/types";
import { prFacts } from "../../helpers/pr";
import { verifiedSession, withTestServices } from "../../helpers/services";
import { CTRL_ENTER } from "../modals/keys";
import {
  agentModel,
  defaultFixture,
  observation,
  observed,
  withAgentPr,
} from "./agents-fixtures";
import {
  commandArgs,
  commandNames,
  key,
  keys,
  loaded,
  REPO,
  repo,
  rested,
  send,
} from "./fixtures";

function active(model: AppModel) {
  return new Map(
    subscriptions({ model })
      .filter((subscription) => subscription !== false && subscription !== null)
      .map((subscription) => [subscription.name, subscription.key]),
  );
}

describe("subscriptions", () => {
  test("a loaded TUI polls, watches the registry, and follows PR state", () => {
    const names = [...active(loaded()).keys()];
    expect(names).toEqual(
      expect.arrayContaining([
        "poll",
        "registry-watch",
        "pr-state",
        "pr-poll",
        "agents",
      ]),
    );
    expect(names).not.toContain("agent-expiry");
    expect(names).not.toContain("action-error");
  });

  test("an issued quit stops local polling but keeps PR state", () => {
    const names = [...active(loaded([repo()], { quitIssued: true })).keys()];
    expect(names).not.toContain("poll");
    expect(names).not.toContain("registry-watch");
    expect(names).toContain("pr-state");
  });

  test("each action error restarts its expiry timer", () => {
    const first = loaded([repo()], {
      actionError: { id: 1, message: "first" },
    });
    const second = { ...first, actionError: { id: 2, message: "second" } };
    expect(active(first).get("action-error")).not.toBe(
      active(second).get("action-error"),
    );
  });

  test("ignored input restarts its own PR menu pause", () => {
    const base = withAgentPr(agentModel(), prFacts());
    const actions = send(base, key("g"), key("end"), key("p")).model;
    expect(active(actions).has("pr-menu-enter")).toBe(false);
    const paused = send(
      actions,
      AppMessage.LoadedMergeSnapshot({
        token: actions.prMenu?.token ?? -1,
        snapshot: {
          pr: prFacts(),
          queueRequired: false,
          methods: ["SQUASH"],
          configurationError: null,
        },
        error: null,
      }),
      key("enter"),
    ).model;
    const enter = active(paused).get("pr-menu-enter");
    const click = active(paused).get("pr-menu-click");
    expect(enter).toBeDefined();
    expect(click).toBeDefined();
    const repeated = send(paused, key("enter")).model;
    expect(active(repeated).get("pr-menu-enter")).not.toBe(enter);
    expect(active(repeated).get("pr-menu-click")).toBe(click);
    expect(active(rested(repeated)).has("pr-menu-enter")).toBe(false);
    expect(active(rested(repeated)).has("pr-menu-click")).toBe(false);
  });

  test.each([
    { input: "enter", early: "1999 millis" },
    { input: "click", early: "399 millis" },
  ] as const)(
    "a PR menu $input pause lasts its own time",
    ({ input, early }) => {
      const menu = send(
        withAgentPr(agentModel(), prFacts()),
        key("g"),
        key("end"),
        key("p"),
      ).model;
      if (!menu.prMenu) throw new Error("menu did not open");
      const pauses = { enter: null, click: null, [input]: 5 };
      const model = { ...menu, prMenu: { ...menu.prMenu, pauses } };
      // The pause needs no services, unlike other Subscriptions in the list.
      const pause = subscriptions({ model }).find(
        (subscription) =>
          subscription && subscription.name === `pr-menu-${input}`,
      ) as unknown as { stream: Stream.Stream<AppMessage> } | undefined;
      if (!pause) throw new Error("pause is not running");
      return Effect.gen(function* () {
        const resumed = yield* Effect.forkChild(
          Stream.runCollect(pause.stream),
        );
        yield* TestClock.adjust(early);
        expect(resumed.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust("1 millis");
        expect([...(yield* Fiber.join(resumed))]).toEqual([
          AppMessage.ResumedPrMenuInput({ id: 5 }),
        ]);
      }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    },
  );

  test("agent observation follows the set of Workspace sessions", () => {
    const withAgents = agentModel();
    expect(active(loaded()).get("agents")).not.toBe(
      active(withAgents).get("agents"),
    );
    expect(active(withAgents).has("agent-expiry")).toBe(true);
  });

  test("the spinner runs only for visible, freshly observed working agents", () => {
    const fixture = defaultFixture();
    const worktrees = agentModel(fixture, { height: 7 });
    const spinning = (model: AppModel) => active(model).has("agent-spinner");
    expect(spinning(worktrees)).toBe(false);
    const clipped = send(worktrees, key("g")).model;
    expect(spinning(clipped)).toBe(false);
    const visible = send(clipped, key("end")).model;
    expect(spinning(visible)).toBe(true);
    expect(spinning(send(visible, key("g")).model)).toBe(false);
    expect(spinning({ ...visible, quitting: true })).toBe(false);
    const stale = defaultFixture();
    stale.observations.set("%3", { ...observation("%3"), freshness: "stale" });
    expect(spinning(send(visible, observed(stale)).model)).toBe(false);
  });
});

describe("registry changes", () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "wct-registry-watch-"));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  test("database and WAL writes refresh once per burst; other files do not", async () => {
    const counts = await Effect.gen(function* () {
      const changes = yield* Queue.unbounded<string>();
      const watch = () =>
        Stream.fromQueue(changes).pipe(
          Stream.map((path) => ({ _tag: "Update" as const, path })),
        );
      let count = 0;
      yield* registryChanges(directory).pipe(
        Stream.runForEach(() => Effect.sync(() => count++)),
        Effect.provide(FileSystem.layerNoop({ watch })),
        Effect.forkScoped,
      );
      const after = (elapsed: Duration.Input, ...paths: string[]) =>
        Queue.offerAll(changes, paths).pipe(
          Effect.andThen(TestClock.adjust(elapsed)),
          Effect.map(() => count),
        );
      return {
        ignored: yield* after("1 second", "notes.txt"),
        started: yield* after("100 millis", "wct.db"),
        continued: yield* after("100 millis", "wct.db-wal"),
        settled: yield* after("50 millis"),
        next: yield* after("1 second", "wct.db", "wct.db-wal"),
      };
    }).pipe(
      Effect.scoped,
      Effect.provide(TestClock.layer()),
      Effect.runPromise,
    );
    expect(counts).toEqual({
      ignored: 0,
      started: 0,
      continued: 0,
      settled: 1,
      next: 2,
    });
  });

  test("reports a write to the real database file", async () => {
    // Watching starts at an unknown time, so write until a change is seen. The
    // interval leaves room for the debounce.
    const write = Effect.promise(() =>
      writeFile(join(directory, "wct.db"), "x"),
    ).pipe(Effect.andThen(Effect.sleep("500 millis")), Effect.forever);
    const seen = await runBunPromise(
      registryChanges(directory).pipe(
        Stream.take(1),
        Stream.runCollect,
        Effect.race(write),
      ),
    );
    expect(seen).toHaveLength(1);
  });

  test("a missing directory leaves polling to cover changes", async () => {
    const result = await runBunPromise(
      registryChanges(join(directory, "missing")).pipe(
        Stream.runCollect,
        Effect.timeoutOption("200 millis"),
      ),
    );
    // The stream ends quietly instead of failing the subscription.
    expect(result._tag === "Some" && [...result.value]).toEqual([]);
  });
});

describe("periodic and secondary messages", () => {
  test("a refresh rescans repositories, sessions, and clients", () => {
    expect(commandNames(send(loaded(), AppMessage.RequestedRefresh()))).toEqual(
      [
        "wct/tui/ScanRepositories",
        "wct/tui/ScanSessions",
        "wct/tui/DiscoverClients",
      ],
    );
  });

  test("the PR poll refreshes every repository as a poll", () => {
    const polled = send(loaded(), AppMessage.RequestedPrPoll());
    expect(commandArgs(polled, "wct/tui/RefreshPrs")).toEqual({ kind: "poll" });
  });

  test("the Open modal's PR refresh targets its repository", () => {
    const opened = send(loaded(), ...keys("down", "down"), key("o")).model;
    expect(opened.mode.type).toBe("OpenModal");
    for (const [request, kind] of [
      [{ full: false }, "picker"],
      [{ full: false, more: true }, "pickerMore"],
      [{ full: true }, "pickerRefresh"],
    ] as const)
      expect(
        commandArgs(
          send(opened, AppMessage.RequestedOpenModalPrRefresh(request)),
          "wct/tui/RefreshPrs",
        ),
      ).toEqual({ kind, repoPath: REPO });
    // Outside the modal there is nothing to refresh.
    expect(
      send(loaded(), AppMessage.RequestedOpenModalPrRefresh({ full: true }))
        .commands,
    ).toEqual([]);
  });

  test("z zooms the selected pane and tracks it as work until it completes", () => {
    const base = repo();
    const feature = base.worktrees[1];
    if (!feature) throw new Error("fixture");
    const session = verifiedSession(workspaceSessionTarget(REPO, feature));
    const pane: TmuxPaneInfo = {
      paneId: "%7",
      paneIndex: 0,
      command: "vim",
      window: "1",
      zoomed: false,
      active: true,
    };
    const model = loaded([base], {
      sessions: [session],
      panes: new Map([[session.name, [pane]]]),
      sessionsSeq: 1,
    });
    const expanded = send(model, ...keys("down", "down", "right")).model;
    const onBranch = send(expanded, key("z"));
    expect(commandNames(onBranch)).not.toContain("wct/tui/ZoomPane");

    expect(send(expanded, key("x")).model.mode).toEqual(expanded.mode);
    const selected = send(expanded, ...keys("down", "down")).model;
    expect(commandArgs(send(selected, key("r")), "wct/tui/RefreshPrs")).toEqual(
      {
        kind: "manual",
        repoPath: REPO,
      },
    );
    const onPane = send(selected, key("z"));
    expect(commandNames(onPane)).toEqual(["wct/tui/ZoomPane"]);
    expect(commandArgs(onPane, "wct/tui/ZoomPane")).toEqual({ paneId: "%7" });
    expect(onPane.model.work).toBe(1);
    expect(send(onPane.model, AppMessage.CompletedPaneZoom()).model.work).toBe(
      0,
    );
  });

  test("x kills the selected pane after confirmation and returns to its Workspace", () => {
    const base = repo();
    const feature = base.worktrees[1];
    if (!feature) throw new Error("fixture");
    const session = verifiedSession(workspaceSessionTarget(REPO, feature));
    const pane: TmuxPaneInfo = {
      paneId: "%7",
      paneIndex: 0,
      command: "vim",
      window: "1",
      zoomed: false,
      active: true,
    };
    const model = loaded([base], {
      sessions: [session],
      panes: new Map([[session.name, [pane]]]),
      sessionsSeq: 1,
    });
    const onPane = send(
      model,
      ...keys("down", "down", "right", "down", "down"),
    ).model;
    const confirming = send(onPane, key("x")).model;
    expect(confirming.mode.type).toBe("ConfirmKill");
    expect(send(confirming, key("escape")).model.mode.type).toBe("Expanded");

    const submitted = send(confirming, key("enter"));
    const { attempt, paneId } = commandArgs<{
      attempt: number;
      paneId: string;
    }>(submitted, "wct/tui/KillPane");
    expect(paneId).toBe("%7");
    expect(submitted.model.work).toBe(1);

    const failed = send(
      submitted.model,
      AppMessage.CompletedPaneKill({ attempt, outcome: "failed" }),
    ).model;
    expect(failed.actionError?.message).toBe("Failed to kill pane");
    expect(failed.work).toBe(0);

    const killed = send(
      submitted.model,
      AppMessage.CompletedPaneKill({ attempt, outcome: "killed" }),
    ).model;
    expect(killed.mode.type).toBe("Expanded");
    expect(killed.work).toBe(0);
    const selected = derive(killed).treeItems[killed.nav.selectedIndex];
    expect(selected).toMatchObject({ type: "worktree", worktreeIndex: 1 });
    // A stale completion for an earlier attempt changes nothing.
    expect(
      send(
        killed,
        AppMessage.CompletedPaneKill({
          attempt: attempt - 1,
          outcome: "failed",
        }),
      ).model.actionError,
    ).toBeNull();
  });

  test("the shortcuts close action and header hover only apply in their modes", () => {
    const shortcuts = send(loaded(), key("?")).model;
    expect(shortcuts.mode.type).toBe("Shortcuts");
    expect(
      send(shortcuts, AppMessage.ClickedCloseShortcuts()).model.mode.type,
    ).toBe("Navigate");
    expect(
      send(loaded(), AppMessage.HoveredHeader({ target: "add" })).model
        .hoveredHeader,
    ).toBe("add");
    // The header is inert behind a modal.
    expect(
      send(shortcuts, AppMessage.HoveredHeader({ target: "add" })).model
        .hoveredHeader,
    ).toBeNull();
  });
});

describe("confirmation capture", () => {
  const CAPTURE = "wct/tui/CaptureConfirmation";
  /** Opens the Close dialog for the feature Workspace without answering it. */
  const opened = () => {
    let model = loaded();
    for (const name of ["down", "down", "c"])
      model = update(model, key(name)).model;
    return model;
  };

  test("c opens the dialog at once and reads its Workspace in a Command", () => {
    let model = loaded();
    for (const name of ["down", "down"]) model = update(model, key(name)).model;
    const opening = update(model, key("c"));
    expect(opening.model.mode).toMatchObject({ type: "ConfirmClose" });
    expect(commandArgs(opening, CAPTURE)).toMatchObject({
      modeId: opening.model.modeId,
      target: { worktreePath: `${REPO}-feature` },
    });
  });

  test("Enter does nothing until the capture arrives", () => {
    const dialog = opened();
    const early = update(dialog, key("enter"));
    expect(early.commands).toEqual([]);
    expect(early.model.confirmPending).toBeNull();

    const captured = update(
      dialog,
      AppMessage.CapturedConfirmation({
        modeId: dialog.modeId,
        confirmation: { configFiles: "config" } as never,
        error: null,
      }),
    ).model;
    expect(commandNames(update(captured, key("enter")))).toEqual([
      "wct/tui/RunWorkspaceOperation",
    ]);
  });

  test("a capture for a dialog that has since closed is ignored", () => {
    const dialog = opened();
    const cancelled = update(dialog, key("escape")).model;
    const late = update(
      cancelled,
      AppMessage.CapturedConfirmation({
        modeId: dialog.modeId,
        confirmation: null,
        error: "unreadable",
      }),
    ).model;
    expect(late.mode.type).toBe("Navigate");
    expect(late.actionError).toBeNull();
  });

  test("a failed capture closes the dialog and reports why", () => {
    const dialog = opened();
    const failed = update(
      dialog,
      AppMessage.CapturedConfirmation({
        modeId: dialog.modeId,
        confirmation: null,
        error: "Permission denied",
      }),
    ).model;
    expect(failed.mode.type).toBe("Navigate");
    expect(failed.actionError?.message).toBe("Permission denied");
  });
});

describe("modal events reach the root component", () => {
  type Mounted = OpenTuiTest.MountedApp<
    AppModel,
    AppMessage,
    { width: number; height: number }
  >;

  function testLayer(repos: RepoInfo[]) {
    return CommandsLayer.pipe(
      Layer.provideMerge(
        Layer.mergeAll(
          Layer.succeed(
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
          ),
          Layer.succeed(
            PrHub,
            PrHub.of({
              state: Stream.concat(Stream.make(emptyPrState()), Stream.never),
              updateRepositories: () => Effect.void,
              refresh: () => Effect.void,
              setExplicit: () => Effect.void,
              clearExplicit: () => Effect.void,
            }),
          ),
          Layer.succeed(
            AgentObserver,
            AgentObserver.of({
              observe: () => Stream.never,
              verifyGeneration: () => Effect.succeed(false),
            }),
          ),
          WaitCancellationsLayer,
        ),
      ),
    );
  }

  function run<A>(
    calls: Array<{ method: string; options: unknown }>,
    body: (app: Mounted) => Effect.Effect<A>,
    release?: Deferred.Deferred<void>,
  ) {
    const refuse =
      (method: string) =>
      (
        options: unknown,
      ): Effect.Effect<never, ReturnType<typeof commandError>> =>
        Effect.suspend(() => {
          calls.push({ method, options });
          return Effect.andThen(
            release ? Deferred.await(release) : Effect.void,
            Effect.fail(commandError("tmux_error", "stub refused")),
          );
        });
    const workspace = {
      open: refuse("open"),
      up: refuse("up"),
      down: refuse("down"),
      close: refuse("close"),
      retryCloseRemoval: refuse("retry"),
    } as unknown as WorkspaceServiceImplementation;
    const size = { width: 60, height: 24 };
    return runBunPromise(
      withTestServices(
        Effect.gen(function* () {
          const app = yield* OpenTuiTest.mount(App, size, size);
          yield* app.settle;
          return yield* body(app);
        }).pipe(Effect.scoped, Effect.provide(testLayer([repo()]))),
        { workspace },
      ),
    );
  }

  test("submitting the Open form starts an open for the typed branch", async () => {
    const calls: Array<{ method: string; options: unknown }> = [];
    await run(calls, (app) =>
      Effect.gen(function* () {
        yield* app.pressArrow("down");
        yield* app.pressArrow("down");
        yield* app.pressKey("o");
        yield* app.pressEnter;
        yield* app.typeText("feat-x");
        yield* app.pressKey(CTRL_ENTER);
        yield* app.settle;
      }),
    );
    expect(calls.map(({ method }) => method)).toEqual(["open"]);
    expect(calls[0]?.options).toMatchObject({ branch: "feat-x" });
  });

  test("submitting the Start form starts the selected Workspace", async () => {
    const calls: Array<{ method: string; options: unknown }> = [];
    await run(calls, (app) =>
      Effect.gen(function* () {
        yield* app.pressArrow("down");
        yield* app.pressArrow("down");
        yield* app.pressKey("u");
        yield* app.pressKey(CTRL_ENTER);
        yield* app.settle;
      }),
    );
    expect(calls.map(({ method }) => method)).toEqual(["up"]);
    expect(calls[0]?.options).toMatchObject({ path: `${REPO}-feature` });
  });

  test.each(["o", "u", "a"])(
    "Escape in the %s modal returns to the tree",
    async (opener) => {
      const calls: Array<{ method: string; options: unknown }> = [];
      const modes = await run(calls, (app) =>
        Effect.gen(function* () {
          yield* app.pressArrow("down");
          yield* app.pressArrow("down");
          yield* app.pressKey(opener);
          const opened = app.root.model()?.mode.type;
          yield* app.pressEscape;
          return { opened, closed: app.root.model()?.mode.type };
        }),
      );
      expect(modes.opened).toMatch(/Modal$/);
      expect(modes.closed).toBe("Navigate");
      expect(calls).toEqual([]);
    },
  );

  test("quit waits on screen for a running operation, then quits", async () => {
    const calls: Array<{ method: string; options: unknown }> = [];
    const release = Deferred.makeUnsafe<void>();
    const result = await run(
      calls,
      (app) =>
        Effect.gen(function* () {
          yield* app.pressArrow("down");
          yield* app.pressArrow("down");
          yield* app.pressKey(" ");
          yield* app.pressKey("q");
          const waiting = {
            frame: app.captureFrame(),
            quitIssued: app.root.model()?.quitIssued,
          };
          yield* Deferred.succeed(release, undefined);
          yield* app.settle;
          return { waiting, quitIssued: app.root.model()?.quitIssued };
        }),
      release,
    );
    expect(calls.map(({ method }) => method)).toEqual(["up"]);
    expect(result.waiting.frame).toContain(
      "Waiting for active Workspace Operations to finish…",
    );
    expect(result.waiting.quitIssued).toBe(false);
    expect(result.quitIssued).toBe(true);
  });
});
