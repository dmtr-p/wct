import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { expect } from "vitest";
import { commandError } from "../../../src/errors";
import { LocalObservationService } from "../../../src/services/local-observation-service";
import { workspaceSessionTarget } from "../../../src/services/session-identity";
import {
  type TmuxClient,
  TmuxService,
  type TmuxService as TmuxServiceApi,
} from "../../../src/services/tmux";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import {
  jumpToPane,
  killPane,
  switchToSession,
  zoomPane,
} from "../../../src/tui/app/operations";
import {
  type ObservedClients,
  TuiObservation,
  TuiObservationLayer,
} from "../../../src/tui/app/services";
import { noopTmuxService } from "../../helpers/services";
import { tmuxClient } from "../../helpers/tmux-client";
import { agentModel } from "./agents-fixtures";
import { commandNames, key, loaded, send } from "./fixtures";

const client = tmuxClient("main");
const target = workspaceSessionTarget("/repo", {
  path: "/repo/feature-a",
  branch: "feature-a",
});

interface Calls {
  switched: string[];
  zoomed: string[];
  killed: string[];
  clientReads: number;
  sessionReads: number;
}

/**
 * Run an operation against stubbed tmux and observation services. The real
 * TuiObservationLayer numbers every observation and switch.
 */
function harness(
  tmux: Partial<TmuxServiceApi> = {},
  clients: Effect.Effect<
    TmuxClient[],
    ReturnType<typeof commandError>
  > = Effect.succeed([client]),
) {
  return Effect.gen(function* () {
    const calls = yield* Ref.make<Calls>({
      switched: [],
      zoomed: [],
      killed: [],
      clientReads: 0,
      sessionReads: 0,
    });
    const record = (f: (c: Calls) => Calls) => Ref.update(calls, f);
    const layer = TuiObservationLayer.pipe(
      Layer.provideMerge(
        Layer.succeed(LocalObservationService, {
          repositories: Effect.succeed([]),
          sessions: Effect.as(
            record((c) => ({ ...c, sessionReads: c.sessionReads + 1 })),
            { sessions: [], panes: new Map() },
          ),
          clients: Effect.andThen(
            record((c) => ({ ...c, clientReads: c.clientReads + 1 })),
            clients,
          ),
        }),
      ),
      Layer.merge(
        Layer.succeed(TmuxService, {
          ...noopTmuxService,
          switchClientToPane: (_client, pane) =>
            record((c) => ({ ...c, switched: [...c.switched, pane] })),
          togglePaneZoom: (pane) =>
            record((c) => ({ ...c, zoomed: [...c.zoomed, pane] })),
          killPane: (pane) =>
            record((c) => ({ ...c, killed: [...c.killed, pane] })),
          ...tmux,
        }),
      ),
    );
    const run = <E, R extends Layer.Success<typeof layer>>(
      stream: Stream.Stream<AppMessage, E, R>,
    ) => Stream.runCollect(stream).pipe(Effect.provide(layer));
    return { run, calls: Ref.get(calls), layer };
  });
}

const tags = (messages: readonly AppMessage[]) => messages.map((m) => m._tag);

function fold(messages: readonly AppMessage[], model: AppModel = loaded()) {
  return send({ ...model, work: 1 }, ...messages).model;
}

it.effect("switching to a session tracks the client's new session", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      resolveSession: () =>
        Effect.succeed({
          id: "$2",
          name: "feature-a",
          attached: false,
          windows: 1,
        }),
    });
    const messages = yield* h.run(switchToSession(client, "stale", target));
    expect(tags(messages)).toEqual([
      "SwitchedClient",
      "CompletedSessionSwitch",
    ]);
    expect((yield* h.calls).switched).toEqual(["$2"]);
    const model = fold(messages);
    expect(model.client).toEqual({ ...client, session: "feature-a" });
    expect(model.tmuxError).toBeNull();
    expect(model.actionError).toBeNull();
    expect(model.work).toBe(0);
  }),
);

it.effect(
  "a Workspace whose session is gone is reported without switching",
  () =>
    Effect.gen(function* () {
      const h = yield* harness({ resolveSession: () => Effect.succeed(null) });
      const messages = yield* h.run(
        switchToSession(client, "feature-a", target),
      );
      expect((yield* h.calls).switched).toEqual([]);
      expect(fold(messages).actionError?.message).toBe(
        "Failed to switch to tmux session 'feature-a'",
      );
    }),
);

it.effect("a rejected switch rediscovers the client without retrying", () =>
  Effect.gen(function* () {
    const replacement = { ...client, session: "replacement" };
    let attempts = 0;
    const h = yield* harness(
      {
        resolveSession: () =>
          Effect.succeed({ id: "$2", name: "a", attached: false, windows: 1 }),
        switchClientToPane: () =>
          Effect.suspend(() => {
            attempts++;
            return Effect.fail(commandError("tmux_error", "client changed"));
          }),
      },
      Effect.succeed([replacement]),
    );
    const messages = yield* h.run(switchToSession(client, "a", target));
    expect(attempts).toBe(1);
    expect(tags(messages)).toEqual([
      "ReceivedClients",
      "CompletedSessionSwitch",
    ]);
    const model = fold(messages);
    expect(model.client).toEqual(replacement);
    expect(model.actionError?.message).toBe(
      "Failed to switch to tmux session 'a'",
    );
  }),
);

it.effect.each(["before", "during"] as const)(
  "a discovery started %s a successful switch cannot restore the old client",
  (timing) =>
    Effect.gen(function* () {
      const discoveryGate = yield* Deferred.make<void>();
      const switchGate = yield* Deferred.make<void>();
      const switchStarted = yield* Deferred.make<void>();
      let discoveries = 0;
      const h = yield* harness(
        {
          resolveSession: () =>
            Effect.succeed({
              id: "$2",
              name: "new",
              attached: false,
              windows: 1,
            }),
          switchClientToPane: () =>
            Deferred.succeed(switchStarted, undefined).pipe(
              Effect.andThen(Deferred.await(switchGate)),
            ),
        },
        Effect.suspend(() => {
          discoveries++;
          return Deferred.await(discoveryGate).pipe(Effect.as([client]));
        }),
      );
      const messages = yield* Effect.gen(function* () {
        const observation = yield* TuiObservation;
        const discover = observation.clients;
        let discovery: Fiber.Fiber<ObservedClients>;
        let switching: Fiber.Fiber<readonly AppMessage[]>;
        const runSwitch = Stream.runCollect(
          switchToSession(client, "new", target),
        );
        if (timing === "before") {
          discovery = yield* Effect.forkChild(discover, {
            startImmediately: true,
          });
          switching = yield* Effect.forkChild(runSwitch, {
            startImmediately: true,
          });
        } else {
          switching = yield* Effect.forkChild(runSwitch, {
            startImmediately: true,
          });
          yield* Deferred.await(switchStarted);
          discovery = yield* Effect.forkChild(discover, {
            startImmediately: true,
          });
        }
        yield* Deferred.succeed(switchGate, undefined);
        const switched = yield* Fiber.join(switching);
        yield* Deferred.succeed(discoveryGate, undefined);
        const observed = yield* Fiber.join(discovery);
        return [...switched, AppMessage.ReceivedClients({ observed })];
      }).pipe(Effect.provide(h.layer));
      expect(discoveries).toBe(1);
      expect(fold(messages).client).toEqual({ ...client, session: "new" });
    }),
);

it.effect("jumping to a pane refreshes the tracked client", () =>
  Effect.gen(function* () {
    const moved = { ...client, session: "feature-a" };
    const h = yield* harness({}, Effect.succeed([moved]));
    const messages = yield* h.run(jumpToPane(client, "%42"));
    expect((yield* h.calls).switched).toEqual(["%42"]);
    expect(tags(messages)).toEqual(["ReceivedClients", "CompletedPaneJump"]);
    const model = fold(messages);
    expect(model.client).toEqual(moved);
    expect(model.actionError).toBeNull();
  }),
);

const agentClient = { ...client, server: "server" };
const agentSession = {
  id: "$7",
  server: agentClient.server,
  name: "renamed",
  attached: false,
  windows: 2,
};

it.effect(
  "a stalled ownership lookup releases the Workspace and lets quit drain",
  () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const h = yield* harness(
        {
          resolveSession: () =>
            Effect.andThen(Deferred.succeed(started, undefined), Effect.never),
        },
        Effect.never,
      );
      const jumping = send(agentModel(), key("g"), key("enter")).model;
      const [destination] = jumping.pendingAgentJumps;
      if (!destination) throw new Error("missing jump destination");
      const jump = yield* Effect.forkChild(
        h.run(jumpToPane(agentClient, "%1", destination)),
      );
      yield* Deferred.await(started);
      const blocked = send(jumping, key("c"), key("enter"));
      expect(blocked.commands).toEqual([]);
      yield* TestClock.adjust("5 seconds");
      const messages = yield* Fiber.join(jump);
      expect(yield* h.calls).toMatchObject({ switched: [], clientReads: 0 });
      expect(tags(messages)).toEqual(["CompletedPaneJump"]);
      const released = send(blocked.model, ...messages).model;
      expect(released.pendingAgentJumps).toEqual([]);
      expect(released.work).toBe(0);
      expect(released.actionError?.message).toContain("Timed out verifying");
      expect(commandNames(send(released, key("enter")))).toEqual([
        "wct/tui/RunWorkspaceOperation",
      ]);
      const quitting = send(jumping, key("q")).model;
      const drained = send(quitting, ...messages);
      expect(commandNames(drained)).toEqual(["OpenTuiCommand.quit"]);
      expect(drained.model.reports).toEqual([released.actionError?.message]);
    }),
);

it.effect(
  "a slow switch finishes even when subsequent client discovery stalls",
  () =>
    Effect.gen(function* () {
      const h = yield* harness(
        {
          resolveSession: () => Effect.succeed(agentSession),
          switchClientToPane: () => Effect.sleep("6 seconds"),
        },
        Effect.never,
      );
      const jump = yield* Effect.forkChild(
        h.run(jumpToPane(agentClient, "%42", target)),
      );
      yield* TestClock.adjust("7 seconds");
      const messages = yield* Fiber.join(jump);
      expect((yield* h.calls).clientReads).toBe(1);
      expect(messages).toEqual([
        AppMessage.CompletedPaneJump({
          outcome: "switched",
          agentTarget: target,
        }),
      ]);
    }),
);

it.effect(
  "an agent jump binds a linked pane to the resolved Workspace session",
  () =>
    Effect.gen(function* () {
      const h = yield* harness({
        resolveSession: (requested) => {
          expect(requested).toEqual(target);
          return Effect.succeed(agentSession);
        },
      });
      const messages = yield* h.run(jumpToPane(agentClient, "%42", target));
      expect((yield* h.calls).switched).toEqual(["$7:.%42"]);
      expect(messages.at(-1)).toMatchObject({
        outcome: "switched",
        agentTarget: target,
      });
    }),
);

it.effect.each(["gone", "different server"] as const)(
  "an agent jump never falls back to the bare pane when its session is %s",
  (state) =>
    Effect.gen(function* () {
      const h = yield* harness({
        resolveSession: () =>
          Effect.succeed(
            state === "gone" ? null : { ...agentSession, server: "other" },
          ),
      });
      const messages = yield* h.run(jumpToPane(agentClient, "%42", target));
      expect((yield* h.calls).switched).toEqual([]);
      expect(fold(messages).actionError?.message).toBe(
        "Could not switch to agent pane",
      );
    }),
);

it.effect.each([true, false])(
  "a failed pane jump rediscovers the client and reports only when asked (%s)",
  (report) =>
    Effect.gen(function* () {
      const h = yield* harness({
        resolveSession: () => Effect.succeed(agentSession),
        switchClientToPane: (_client, _pane, preflightTimeout) => {
          expect(preflightTimeout).toBe(report ? "5 seconds" : undefined);
          return Effect.fail(commandError("tmux_error", "switch failed"));
        },
      });
      const messages = yield* h.run(
        jumpToPane(agentClient, "%42", report ? target : undefined),
      );
      expect((yield* h.calls).clientReads).toBe(1);
      expect(fold(messages).actionError?.message).toBe(
        report ? "Could not switch to agent pane" : undefined,
      );
    }),
);

it.effect.each(["succeeds", "fails"] as const)(
  "zooming a pane needs no client and refreshes sessions when it %s",
  (outcome) =>
    Effect.gen(function* () {
      const h = yield* harness(
        outcome === "fails"
          ? {
              togglePaneZoom: () =>
                Effect.fail(commandError("tmux_error", "zoom failed")),
            }
          : {},
        Effect.succeed([]),
      );
      const messages = yield* h.run(zoomPane("%7"));
      const calls = yield* h.calls;
      if (outcome === "succeeds") expect(calls.zoomed).toEqual(["%7"]);
      expect(calls.clientReads).toBe(0);
      expect(tags(messages)).toEqual(["ReceivedSessions", "CompletedPaneZoom"]);
      expect(fold(messages, loaded()).actionError).toBeNull();
    }),
);

it.effect("killing a pane refreshes sessions after success", () =>
  Effect.gen(function* () {
    const h = yield* harness({}, Effect.succeed([]));
    const messages = yield* h.run(killPane("%7", 1, null));
    expect((yield* h.calls).killed).toEqual(["%7"]);
    expect(tags(messages)).toEqual(["ReceivedSessions", "CompletedPaneKill"]);
    expect(messages.at(-1)).toMatchObject({ attempt: 1, outcome: "killed" });
  }),
);

it.effect("a rejected pane kill reports failure without refreshing", () =>
  Effect.gen(function* () {
    const h = yield* harness({
      killPane: () => Effect.fail(commandError("tmux_error", "kill failed")),
    });
    const messages = yield* h.run(killPane("%7", 2, null));
    expect((yield* h.calls).sessionReads).toBe(0);
    expect(messages).toEqual([
      expect.objectContaining({ attempt: 2, outcome: "failed" }),
    ]);
  }),
);

it.effect("a pane whose generation changed is not killed", () =>
  Effect.gen(function* () {
    const h = yield* harness();
    const verified: string[] = [];
    const messages = yield* h.run(
      killPane("%7", 3, (paneId) =>
        Effect.sync(() => {
          verified.push(paneId);
          return false;
        }),
      ),
    );
    expect(verified).toEqual(["%7"]);
    expect((yield* h.calls).killed).toEqual([]);
    expect(messages).toEqual([
      expect.objectContaining({ attempt: 3, outcome: "changed" }),
    ]);
  }),
);
