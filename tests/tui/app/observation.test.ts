import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Ref, Stream } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, test } from "vitest";
import { commandError } from "../../../src/errors";
import {
  AGENT_FRESHNESS_MS,
  type AgentObservation,
  classifyAgent,
  reconcileAgent,
} from "../../../src/services/agent-model";
import {
  AgentService,
  type AgentServiceApi,
  type AgentSnapshot,
  emptyAgentSnapshot,
} from "../../../src/services/agent-service";
import {
  LocalObservationService,
  type LocalObservationServiceApi,
} from "../../../src/services/local-observation-service";
import {
  type TmuxClient,
  type TmuxPaneInfo,
  TmuxService,
} from "../../../src/services/tmux";
import { nextAgentExpiry } from "../../../src/tui/agents";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import {
  AgentObserver,
  AgentObserverLayer,
  type ObservedClients,
  type ObservedSessions,
  TuiObservation,
  TuiObservationLayer,
} from "../../../src/tui/app/services";
import { noopTmuxService, verifiedSession } from "../../helpers/services";
import { tmuxClient } from "../../helpers/tmux-client";
import { loaded, repo, send, session } from "./fixtures";

const NO_CLIENT = "No tmux client found — start tmux in the other pane";
const clientA = tmuxClient("main");
const clientB = tmuxClient("other", "/dev/ttys002");

function pane(paneId: string): TmuxPaneInfo {
  return {
    paneId,
    paneIndex: 0,
    command: "zsh",
    window: "0:main",
    zoomed: false,
    active: true,
  };
}

function sessionsObserved(
  seq: number,
  names: readonly string[],
  failed = false,
): ObservedSessions {
  return {
    seq,
    sessions: names.map((name) => session(name)),
    panes: new Map(names.map((name) => [name, [pane(`%${name}`)]])),
    failed,
  };
}

const receivedSessions = (observed: ObservedSessions) =>
  AppMessage.ReceivedSessions({ observed });
const receivedClients = (
  seq: number,
  discovery: ObservedClients["discovery"],
) => AppMessage.ReceivedClients({ observed: { seq, discovery } });

function observationService(overrides: Partial<LocalObservationServiceApi>) {
  return TuiObservationLayer.pipe(
    Layer.provide(
      Layer.succeed(LocalObservationService, {
        repositories: Effect.succeed([]),
        sessions: Effect.succeed({ sessions: [], panes: new Map() }),
        clients: Effect.succeed([]),
        ...overrides,
      }),
    ),
  );
}

describe("TuiObservation", () => {
  it.effect(
    "numbers scans when they start, so a slow older scan cannot replace a newer one",
    () =>
      Effect.gen(function* () {
        const gate = yield* Deferred.make<void>();
        const calls = yield* Ref.make(0);
        const layer = observationService({
          repositories: Effect.gen(function* () {
            const call = yield* Ref.updateAndGet(calls, (n) => n + 1);
            if (call === 1) {
              yield* Deferred.await(gate);
              return [{ ...repo(), project: "older" }];
            }
            return [{ ...repo(["main"]), project: "newer" }];
          }),
        });
        const { older, newer } = yield* Effect.gen(function* () {
          const observation = yield* TuiObservation;
          const slow = yield* Effect.forkChild(observation.repositories, {
            startImmediately: true,
          });
          const newer = yield* observation.repositories;
          yield* Deferred.succeed(gate, undefined);
          return { older: yield* Fiber.join(slow), newer };
        }).pipe(Effect.provide(layer));

        expect(older.seq).toBeLessThan(newer.seq);
        // The caller that requested the older scan still receives its snapshot.
        expect(older.repos?.[0]?.project).toBe("older");

        const model = send(
          loaded([], { reposSeq: 0 }),
          AppMessage.ReceivedRepos({ observed: newer }),
          AppMessage.ReceivedRepos({ observed: older }),
        ).model;
        expect(model.repos.map((r) => r.project)).toEqual(["newer"]);
      }),
  );

  it.effect(
    "sorts worktrees and reports a repository failure as no snapshot",
    () =>
      Effect.gen(function* () {
        const sorted = yield* TuiObservation.use((o) => o.repositories).pipe(
          Effect.provide(
            observationService({
              repositories: Effect.succeed([repo(["main", "zeta", "alpha"])]),
            }),
          ),
        );
        expect(sorted.repos?.[0]?.worktrees.map((w) => w.branch)).toEqual([
          "main",
          "alpha",
          "zeta",
        ]);
        const failed = yield* TuiObservation.use((o) => o.repositories).pipe(
          Effect.provide(
            observationService({
              repositories: Effect.fail(
                commandError("unexpected_error", "registry gone"),
              ),
            }),
          ),
        );
        expect(failed.repos).toBeNull();
      }),
  );

  it.effect("marks a failed session read as failed with no sessions", () =>
    Effect.gen(function* () {
      const ok = yield* TuiObservation.use((o) => o.sessions).pipe(
        Effect.provide(
          observationService({
            sessions: Effect.succeed({
              sessions: [{ name: "main", attached: false, windows: 1 }],
              panes: new Map([["main", [pane("%1")]]]),
            }),
          }),
        ),
      );
      expect(ok).toMatchObject({ failed: false, sessions: [{ name: "main" }] });
      expect([...ok.panes.keys()]).toEqual(["main"]);
      const failed = yield* TuiObservation.use((o) => o.sessions).pipe(
        Effect.provide(
          observationService({
            sessions: Effect.fail(commandError("tmux_error", "no server")),
          }),
        ),
      );
      expect(failed).toMatchObject({ failed: true, sessions: [] });
      expect(failed.panes.size).toBe(0);
    }),
  );

  it.effect.each([
    { clients: [] as TmuxClient[] | null, type: "none" },
    { clients: [clientA], type: "single" },
    { clients: [clientA, clientB], type: "multiple" },
    { clients: null, type: "error" },
  ])("discovers $type clients", ({ clients, type }) =>
    Effect.gen(function* () {
      const observed = yield* TuiObservation.use((o) => o.clients).pipe(
        Effect.provide(
          observationService({
            clients:
              clients === null
                ? Effect.fail(commandError("tmux_error", "no server"))
                : Effect.succeed(clients),
          }),
        ),
      );
      expect(observed.discovery.type).toBe(type);
      if (observed.discovery.type === "single")
        expect(observed.discovery.client).toEqual(clientA);
    }),
  );
});

describe("session and client observations", () => {
  test.each(["success", "empty", "failure"] as const)(
    "an older session %s cannot replace a newer observation or its panes",
    (outcome) => {
      const model = send(
        loaded(),
        receivedSessions(sessionsObserved(3, ["new"])),
      ).model;
      const older = send(
        model,
        receivedSessions(
          outcome === "success"
            ? sessionsObserved(2, ["old"])
            : sessionsObserved(2, [], outcome === "failure"),
        ),
      ).model;
      expect(older.sessions.map((s) => s.name)).toEqual(["new"]);
      expect([...older.panes.keys()]).toEqual(["new"]);
    },
  );

  test("publishes each scan newer than the displayed one while later scans are pending", () => {
    let model = loaded();
    model = send(model, receivedSessions(sessionsObserved(2, ["first"]))).model;
    expect(model.sessions.map((s) => s.name)).toEqual(["first"]);
    model = send(model, receivedSessions(sessionsObserved(4, []))).model;
    expect(model.sessions).toEqual([]);
    expect(model.panes.size).toBe(0);
  });

  test("a failed session read clears the session and pane snapshot", () => {
    const model = send(
      loaded(),
      receivedSessions(sessionsObserved(1, ["main"])),
      receivedSessions(sessionsObserved(2, [], true)),
    ).model;
    expect(model.sessions).toEqual([]);
    expect(model.panes.size).toBe(0);
  });

  test("client discovery stores one client, leaves several unresolved, and reports none", () => {
    const single = send(
      loaded(),
      receivedClients(1, { type: "single", client: clientA }),
    ).model;
    expect(single.client).toEqual(clientA);
    expect(single.tmuxError).toBeNull();

    const multiple = send(
      single,
      receivedClients(2, { type: "multiple" }),
    ).model;
    expect(multiple.client).toBeNull();
    expect(multiple.tmuxError).toBeNull();

    for (const type of ["none", "error"] as const) {
      const missing = send(multiple, receivedClients(3, { type })).model;
      expect(missing.client).toBeNull();
      expect(missing.tmuxError).toBe(NO_CLIENT);
    }
  });

  test.each([
    { name: "success", discovery: { type: "single", client: clientB } },
    { name: "empty", discovery: { type: "none" } },
    { name: "failure", discovery: { type: "error" } },
    { name: "multiple", discovery: { type: "multiple" } },
  ] as const)(
    "an older client $name cannot replace a newer discovery",
    ({ discovery }) => {
      const model = send(
        loaded(),
        receivedClients(5, { type: "single", client: clientA }),
        receivedClients(4, discovery),
      ).model;
      expect(model.client).toEqual(clientA);
      expect(model.tmuxError).toBeNull();
    },
  );

  test("a successful switch or detach supersedes discoveries numbered before it", () => {
    const switched = { ...clientA, session: "feature" };
    for (const client of [switched, null]) {
      const model = send(
        loaded(),
        receivedClients(1, { type: "single", client: clientA }),
        AppMessage.SwitchedClient({ seq: 3, client }),
        receivedClients(2, { type: "single", client: clientA }),
      ).model;
      expect(model.client).toEqual(client);
      expect(model.tmuxError).toBeNull();
      // A discovery numbered after the switch still wins.
      const later = send(model, receivedClients(4, { type: "none" })).model;
      expect(later.tmuxError).toBe(NO_CLIENT);
    }
  });

  test("an action error expires only for the error that armed the timer", () => {
    const model: AppModel = {
      ...loaded(),
      actionError: { id: 7, message: "boom" },
    };
    expect(
      send(model, AppMessage.ExpiredActionError({ id: 6 })).model.actionError,
    ).toEqual({ id: 7, message: "boom" });
    expect(
      send(model, AppMessage.ExpiredActionError({ id: 7 })).model.actionError,
    ).toBeNull();
  });
});

const agentRepo = repo(["main", "feature"]);
const agentWorktree = agentRepo.worktrees[1];
if (!agentWorktree) throw new Error("fixture needs a feature worktree");
const agentSession = verifiedSession({
  mainRepoPath: agentRepo.repoPath,
  worktreePath: agentWorktree.path,
  branch: agentWorktree.branch,
});

function working(at: number, generation = "g"): AgentObservation {
  return reconcileAgent(
    undefined,
    "codex",
    generation,
    classifyAgent("codex", "", "⠋ busy"),
    at,
  );
}

function snapshotOf(observation: AgentObservation): AgentSnapshot {
  return {
    observations: new Map([["%1", observation]]),
    memberships: new Map([[agentSession.name, new Set(["%1"])]]),
  };
}

function agentLayer(observe: AgentServiceApi["observe"]) {
  return AgentObserverLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AgentService, { observe }),
        Layer.succeed(TmuxService, {
          ...noopTmuxService,
          listSessions: Effect.succeed([agentSession]),
        }),
      ),
    ),
  );
}

describe("AgentObserver", () => {
  it.effect("observes immediately, then every second", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const layer = agentLayer(() =>
        Effect.as(
          Ref.update(calls, (n) => n + 1),
          emptyAgentSnapshot(),
        ),
      );
      yield* Effect.gen(function* () {
        const observer = yield* AgentObserver;
        yield* observer
          .observe(new Set([agentSession.name]))
          .pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }));
        yield* Effect.yieldNow;
        expect(yield* Ref.get(calls)).toBe(1);
        yield* TestClock.adjust(999);
        expect(yield* Ref.get(calls)).toBe(1);
        yield* TestClock.adjust(1);
        expect(yield* Ref.get(calls)).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("a slow observation resumes without another cadence delay", () =>
    Effect.gen(function* () {
      const calls = yield* Ref.make(0);
      const layer = agentLayer(() =>
        Ref.updateAndGet(calls, (n) => n + 1).pipe(
          Effect.tap((call) =>
            call === 1 ? Effect.sleep("2 seconds") : Effect.void,
          ),
          Effect.as(emptyAgentSnapshot()),
        ),
      );
      yield* Effect.gen(function* () {
        const observer = yield* AgentObserver;
        yield* observer
          .observe(new Set())
          .pipe(Stream.runDrain, Effect.forkChild({ startImmediately: true }));
        yield* TestClock.adjust("2 seconds");
        yield* Effect.yieldNow;
        expect(yield* Ref.get(calls)).toBe(2);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect(
    "a failing observation keeps memberships and ages its agents out",
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make(0);
        const layer = agentLayer(() =>
          Ref.updateAndGet(calls, (n) => n + 1).pipe(
            Effect.flatMap((call) =>
              call === 1
                ? Effect.succeed(snapshotOf(working(0)))
                : Effect.die("unavailable"),
            ),
          ),
        );
        const seen: AgentSnapshot[] = [];
        yield* Effect.gen(function* () {
          const observer = yield* AgentObserver;
          yield* observer.observe(new Set([agentSession.name])).pipe(
            Stream.runForEach(({ snapshot }) =>
              Effect.sync(() => {
                seen.push(snapshot);
              }),
            ),
            Effect.forkChild({ startImmediately: true }),
          );
          yield* TestClock.adjust(AGENT_FRESHNESS_MS);
        }).pipe(Effect.provide(layer));
        const states = seen.map((s) => s.observations.get("%1"));
        expect(states[0]?.freshness).toBe("fresh");
        expect(states[1]).toMatchObject({
          freshness: "stale",
          state: "working",
          reason: "runtime_unavailable",
        });
        expect(states.at(-1)).toMatchObject({
          freshness: "unavailable",
          state: "unknown",
        });
        expect(seen.at(-1)?.memberships.get(agentSession.name)).toEqual(
          new Set(["%1"]),
        );
      }),
  );

  it.effect.each([
    ["fresh_rule", true],
    ["capture_timeout", false],
    ["validation_unavailable", false],
  ] as const)(
    "verifies a generation observed with reason %s: %s",
    ([reason, ok]) =>
      Effect.gen(function* () {
        const observed = snapshotOf({ ...working(0), reason });
        const targets: string[][] = [];
        const layer = agentLayer((sessions) =>
          Effect.sync(() => {
            targets.push([...sessions]);
            return observed;
          }),
        );
        const results = yield* Effect.gen(function* () {
          const observer = yield* AgentObserver;
          return [
            yield* observer.verifyGeneration([agentRepo], "%1", "g"),
            yield* observer.verifyGeneration([agentRepo], "%1", "other"),
          ];
        }).pipe(Effect.provide(layer));
        expect(results).toEqual([ok, false]);
        expect(targets[0]).toEqual([agentSession.name]);
      }),
  );
});

describe("agent presentation expiry", () => {
  test("timestamp-only updates preserve rows and move the expiry deadline", () => {
    const observe = (model: AppModel, now: number) =>
      send(
        model,
        AppMessage.ObservedAgents({
          observation: { snapshot: snapshotOf(working(now)), now },
        }),
      ).model;
    const first = observe(
      loaded([agentRepo], { sessions: [agentSession] }),
      1000,
    );
    const before = derive(first);
    const second = observe(first, 2000);
    expect(derive(second).rows).toBe(before.rows);
    expect(derive(second).agentView.items).toBe(before.agentView.items);
    expect(nextAgentExpiry(second.agents, second.agentsObservedAt)).toBe(
      2000 + AGENT_FRESHNESS_MS,
    );
    const early = send(
      second,
      AppMessage.AgedAgents({ now: 1000 + AGENT_FRESHNESS_MS }),
    ).model;
    expect(derive(early).rows).toBe(before.rows);
    const expired = send(
      early,
      AppMessage.AgedAgents({ now: 2000 + AGENT_FRESHNESS_MS }),
    ).model;
    expect(derive(expired).rows).not.toBe(before.rows);
    expect(derive(expired).agents.observations.get("%1")?.freshness).toBe(
      "unavailable",
    );
  });

  test("pane order and generation changes rebuild the agent list", () => {
    const observe = (model: AppModel, ids: string[], generation: string) =>
      send(
        model,
        AppMessage.ObservedAgents({
          observation: {
            now: 1000,
            snapshot: {
              observations: new Map([
                ["%1", working(1000, generation)],
                ["%2", working(1000)],
              ]),
              memberships: new Map([[agentSession.name, new Set(ids)]]),
            },
          },
        }),
      ).model;
    const first = observe(
      loaded([agentRepo], { sessions: [agentSession] }),
      ["%1", "%2"],
      "old",
    );
    expect(derive(first).agentView.items.map((item) => item.paneId)).toEqual([
      "%1",
      "%2",
    ]);
    const reordered = observe(first, ["%2", "%1"], "old");
    expect(
      derive(reordered).agentView.items.map((item) => item.paneId),
    ).toEqual(["%2", "%1"]);
    const replaced = observe(reordered, ["%2", "%1"], "new");
    expect(derive(replaced).agentView.items[1]?.observation.generation).toBe(
      "new",
    );
  });

  test("ages out while an observation cycle is still in flight", () => {
    const model = send(
      loaded([agentRepo], { sessions: [agentSession] }),
      AppMessage.ObservedAgents({
        observation: { snapshot: snapshotOf(working(1_000)), now: 1_000 },
      }),
    ).model;
    const deadline = nextAgentExpiry(model.agents, model.agentsObservedAt);
    expect(deadline).toBe(1_000 + AGENT_FRESHNESS_MS);
    expect(derive(model).agents.observations.get("%1")?.freshness).toBe(
      "fresh",
    );

    const aged = send(
      model,
      AppMessage.AgedAgents({ now: deadline ?? 0 }),
    ).model;
    expect(aged.agents).toBe(model.agents);
    expect(derive(aged).agents.observations.get("%1")).toMatchObject({
      freshness: "unavailable",
      state: "unknown",
    });
    expect(nextAgentExpiry(aged.agents, aged.agentsObservedAt)).toBeUndefined();

    // A late aging message never moves presentation backwards.
    const later = send(aged, AppMessage.AgedAgents({ now: 1_500 })).model;
    expect(later.agentsObservedAt).toBe(aged.agentsObservedAt);
  });

  test("a stale observation expires from its last valid classification", () => {
    const stale = reconcileAgent(working(0), "codex", "g", undefined, 3_000);
    expect(stale.freshness).toBe("stale");
    expect(nextAgentExpiry(snapshotOf(stale), 3_000)).toBe(AGENT_FRESHNESS_MS);
    expect(
      nextAgentExpiry(snapshotOf(working(0)), AGENT_FRESHNESS_MS),
    ).toBeUndefined();
  });
});
