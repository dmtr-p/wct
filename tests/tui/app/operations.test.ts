import { tmpdir } from "node:os";
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber, Layer, Stream } from "effect";
import { describe, expect, test } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import { commandError, type WctError } from "../../../src/errors";
import {
  RegistrationId,
  worktreeIdentityKey,
} from "../../../src/services/identities";
import type { RegistryServiceApi } from "../../../src/services/registry-service";
import {
  workspaceSessionName,
  workspaceSessionTarget,
} from "../../../src/services/session-identity";
import type { TmuxSession } from "../../../src/services/tmux";
import type {
  WorkspaceCloseResult,
  WorkspaceDownResult,
  WorkspaceDownWarning,
  WorkspaceOpenResult,
  WorkspacePhase,
  WorkspaceReporter,
  WorkspaceServiceImplementation,
  WorkspaceUpResult,
} from "../../../src/services/workspace-service";
import {
  liveWorktreeService,
  type WorktreeServiceImplementation,
} from "../../../src/services/worktree-service";
import type {
  AppMessage,
  LifecycleFollowUp,
} from "../../../src/tui/app/messages";
import {
  handOffSession,
  killPane,
  type OperationRequest,
  registerProjectPath,
  removeProject,
  runLifecycle,
  runWorkspaceOperation,
} from "../../../src/tui/app/operations";
import {
  TuiObservation,
  WaitCancellations,
  WaitCancellationsLayer,
} from "../../../src/tui/app/services";
import {
  type LifecycleEntry,
  lifecycleIdentityKey,
} from "../../../src/tui/lifecycle";
import type {
  RepoInfo,
  TmuxClientDiscovery,
  TmuxSessionInfo,
} from "../../../src/tui/types";
import { noopTmuxService, withTestServices } from "../../helpers/services";
import { verifiedSession } from "../../helpers/session-projections";
import { tmuxClient } from "../../helpers/tmux-client";

const client = tmuxClient("target", "/dev/pts/0");

const optionalDownFailure: WorkspaceDownWarning = {
  _tag: "DownFailed",
  operation: "down",
  name: "cleanup",
  optional: true,
  error: { code: "optional_down_failed", message: "exit 1" },
};

const validatedRepos: RepoInfo[] = [
  {
    id: RegistrationId("r1"),
    project: "proj",
    repoPath: "/repo",
    profileNames: [],
    worktrees: [
      {
        branch: "feat",
        path: "/repo/feat",
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      },
    ],
  },
];

function lifecycleEntry(
  operation: LifecycleEntry["operation"],
  overrides: Partial<LifecycleEntry> = {},
): LifecycleEntry {
  return {
    operation,
    repoPath: "/repo",
    branch: "feat",
    worktreePath: "/repo/feat",
    project: "proj",
    phase: { _tag: "Preparing" },
    ...overrides,
  };
}

function upResult(overrides: Partial<WorkspaceUpResult> = {}) {
  return {
    operation: "up",
    worktreePath: "/repo/feat",
    mainRepoPath: "/repo",
    branch: "feat",
    sessionName: "wt-feat",
    projectName: "proj",
    env: {} as WorkspaceUpResult["env"],
    warnings: [],
    attempts: { tmux: { attempted: false, reason: "tmux_not_configured" } },
    ...overrides,
  } satisfies WorkspaceUpResult;
}

const startedTmux = {
  attempted: true,
  ok: true,
  value: { _tag: "Created", sessionName: "wt-feat" },
} as const;

function openResult(overrides: Partial<WorkspaceOpenResult> = {}) {
  return {
    operation: "open",
    worktreePath: "/repo/feat",
    mainRepoPath: "/repo",
    branch: "feat",
    sessionName: "feat",
    projectName: "proj",
    created: true,
    env: {} as WorkspaceOpenResult["env"],
    warnings: [],
    attempts: {
      worktree: { attempted: false, reason: "existing" },
      copy: { attempted: false, reason: "not_configured" },
      setup: { attempted: false, reason: "not_configured" },
      tmux: startedTmux,
    },
    ...overrides,
  } satisfies WorkspaceOpenResult;
}

function downResult(overrides: Partial<WorkspaceDownResult> = {}) {
  return {
    operation: "down",
    worktreePath: "/repo/feat",
    sessionName: "target",
    existed: true,
    status: "killed",
    attempts: {
      down: { attempted: false, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
    },
    warnings: [],
    ...overrides,
  } satisfies WorkspaceDownResult;
}

function closeResult(overrides: Partial<WorkspaceCloseResult> = {}) {
  return {
    operation: "close",
    worktreePath: "/repo/feat",
    sessionName: "target",
    existed: true,
    status: "removed",
    attempts: {
      down: { attempted: false, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
      remove: {
        attempted: true,
        ok: true,
        value: { _tag: "Removed", path: "/repo/feat" },
      },
    },
    warnings: [],
    ...overrides,
  } satisfies WorkspaceCloseResult;
}

type Respond<A> = (options: {
  reporter?: WorkspaceReporter;
  path?: string;
}) => Effect.Effect<A, WctError>;

/** Report `phases`, then settle with `result`. */
function reporting<A>(
  phases: readonly WorkspacePhase[],
  result: Effect.Effect<A, WctError>,
): Respond<A> {
  return ({ reporter }) =>
    Effect.gen(function* () {
      for (const phase of phases)
        yield* reporter?.event({
          operation: "up",
          _tag: "PhaseStarted",
          phase,
        }) ?? Effect.void;
      return yield* result;
    });
}

interface World {
  log: string[];
  clients: TmuxClientDiscovery;
  sessions: TmuxSessionInfo[];
  sessionsFailed: boolean;
  repos: RepoInfo[] | null;
  /** Options each WorkspaceService method received, in call order. */
  calls: Array<{ method: string; options: Record<string, unknown> }>;
  up: Respond<WorkspaceUpResult>;
  open: Respond<WorkspaceOpenResult>;
  down: Respond<WorkspaceDownResult>;
  close: Respond<WorkspaceCloseResult>;
  retry: Respond<WorkspaceCloseResult>;
  switchClient: Effect.Effect<void, WctError>;
  detach: Effect.Effect<void, WctError>;
  kill: Effect.Effect<void, WctError>;
  resolve: (target: {
    mainRepoPath: string;
    worktreePath: string;
    branch: string;
  }) => TmuxSession | null;
  registry: Partial<RegistryServiceApi>;
  mainRepoPath: string | null;
}

function world(overrides: Partial<World> = {}): World {
  return {
    log: [],
    clients: { type: "none" },
    sessions: [],
    sessionsFailed: false,
    repos: validatedRepos,
    calls: [],
    up: () => Effect.succeed(upResult()),
    open: () => Effect.succeed(openResult()),
    down: () => Effect.succeed(downResult()),
    close: () => Effect.succeed(closeResult()),
    retry: () => Effect.succeed(closeResult()),
    switchClient: Effect.void,
    detach: Effect.void,
    kill: Effect.void,
    resolve: () => null,
    registry: {},
    mainRepoPath: "/repo",
    ...overrides,
  };
}

type Provided = Stream.Services<
  | ReturnType<typeof runWorkspaceOperation>
  | ReturnType<typeof handOffSession>
  | ReturnType<typeof registerProjectPath>
>;

function collect(w: World, stream: Stream.Stream<AppMessage, never, Provided>) {
  let seq = 0;
  const observation = Layer.succeed(
    TuiObservation,
    TuiObservation.of({
      nextSeq: Effect.sync(() => ++seq),
      repositories: Effect.sync(() => {
        w.log.push("repositories");
        return { seq: ++seq, repos: w.repos };
      }),
      sessions: Effect.sync(() => {
        w.log.push("sessions");
        return {
          seq: ++seq,
          sessions: w.sessions,
          panes: new Map(),
          failed: w.sessionsFailed,
        };
      }),
      clients: Effect.sync(() => {
        w.log.push("clients");
        return { seq: ++seq, discovery: w.clients };
      }),
    }),
  );
  const record =
    <A>(method: string, respond: () => Respond<A>) =>
    <O extends Parameters<Respond<A>>[0]>(options?: O) =>
      Effect.suspend(() => {
        w.log.push(method);
        w.calls.push({ method, options: { ...options } });
        return respond()(options ?? {});
      });
  const workspace: WorkspaceServiceImplementation = {
    up: record("up", () => w.up),
    open: record("open", () => w.open),
    down: record("down", () => w.down),
    close: record("close", () => w.close),
    retryCloseRemoval: (previous, options) =>
      record("retry", () => w.retry)({ ...options, previous }),
  };
  const worktree: WorktreeServiceImplementation = {
    ...liveWorktreeService,
    getMainRepoPath: () => Effect.succeed(w.mainRepoPath),
  };
  const registry: RegistryServiceApi = {
    register: (repoPath, project, options) =>
      Effect.sync(() => {
        w.log.push(`register:${repoPath}:${project}:${options?.forceRename}`);
        return {
          status: "registered" as const,
          item: {
            id: RegistrationId("new"),
            repo_path: repoPath,
            project,
            created_at: 0,
          },
        };
      }),
    unregister: (repoPath, id) =>
      Effect.sync(() => {
        expect(id).toBe(RegistrationId("repo-id"));
        w.log.push(`unregister:${repoPath}`);
        return true;
      }),
    listRepos: Effect.succeed([]),
    findByPath: (repo_path) =>
      Effect.succeed({
        id: RegistrationId("repo-id"),
        repo_path,
        project: "project",
        created_at: 0,
      }),
    ...w.registry,
  };
  const program = Stream.runCollect(stream).pipe(
    Effect.provide(Layer.merge(observation, WaitCancellationsLayer)),
  );
  return runBunPromise(
    withTestServices(program, {
      workspace,
      registry,
      worktree,
      tmux: {
        ...noopTmuxService,
        resolveSession: (target) => Effect.sync(() => w.resolve(target)),
        detachClient: (c) =>
          Effect.suspend(() => {
            w.log.push(`detach:${c.session}`);
            return w.detach;
          }),
        switchClientToPane: (c, target) =>
          Effect.suspend(() => {
            w.log.push(`switch:${c.session}->${target}`);
            return w.switchClient;
          }),
        killPane: (paneId) =>
          Effect.suspend(() => {
            w.log.push(`kill:${paneId}`);
            return w.kill;
          }),
      },
    }),
  );
}

const tags = (messages: readonly AppMessage[]) =>
  messages.map((message) =>
    message._tag === "ChangedLifecyclePhase"
      ? `Phase:${message.phase._tag}`
      : message._tag,
  );

function finished(messages: readonly AppMessage[]) {
  const last = messages.at(-1);
  if (last?._tag !== "FinishedLifecycle")
    throw new Error(`expected FinishedLifecycle, got ${last?._tag}`);
  return last;
}

const up = (
  overrides: Partial<Extract<OperationRequest, { kind: "up" }>> = {},
): OperationRequest => ({
  kind: "up",
  entry: lifecycleEntry("up"),
  worktreePath: "/repo/feat",
  autoSwitch: false,
  ...overrides,
});

const open = (
  result: Partial<Extract<OperationRequest, { kind: "open" }>["result"]> = {},
  entry: Partial<LifecycleEntry> = {},
): OperationRequest => ({
  kind: "open",
  entry: lifecycleEntry("open", { worktreePath: undefined, ...entry }),
  result: { branch: "feat", existing: false, noAttach: true, ...result },
});

const down = (activeEntries: LifecycleEntry[] = []): OperationRequest => ({
  kind: "down",
  entry: lifecycleEntry("down"),
  sessionName: "target",
  worktreePath: "/repo/feat",
  activeEntries,
});

const close = (
  overrides: Partial<Extract<OperationRequest, { kind: "close" }>> = {},
): OperationRequest => ({
  kind: "close",
  entry: lifecycleEntry("close"),
  sessionName: "target",
  worktreePath: "/repo/feat",
  force: false,
  activeEntries: [],
  ...overrides,
});

const run = (w: World, request: OperationRequest) =>
  collect(
    w,
    runWorkspaceOperation(lifecycleIdentityKey(request.entry), request),
  );

describe("lifecycle progress and validation", () => {
  it.effect(
    "interrupting a lifecycle releases its registered wait signal",
    () =>
      Effect.gen(function* () {
        const waits = yield* WaitCancellations;
        const started = yield* Deferred.make<AbortSignal | undefined>();
        const key = lifecycleIdentityKey(lifecycleEntry("up"));
        const operation = runLifecycle(key, "up", (reporter) =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, reporter.waitSignal);
            return yield* Effect.never;
          }),
        );
        const fiber = yield* Effect.forkChild(Stream.runDrain(operation));
        const signal = yield* Deferred.await(started);
        yield* Fiber.interrupt(fiber);
        yield* waits.cancel(key);
        expect(signal?.aborted).toBe(false);
      }).pipe(
        Effect.provide(WaitCancellationsLayer),
        Effect.provideService(TuiObservation, {
          nextSeq: Effect.never,
          repositories: Effect.never,
          sessions: Effect.never,
          clients: Effect.never,
        }),
      ),
  );

  test("up reports its phases, validates, and finishes with the validated repos", async () => {
    const w = world({
      up: reporting(
        [{ _tag: "StartingTmuxSession" }],
        Effect.succeed(upResult()),
      ),
    });
    const messages = await run(w, up({ profile: "dev" }));

    expect(tags(messages)).toEqual([
      "Phase:StartingTmuxSession",
      "Phase:Validating",
      "ReceivedRepos",
      "FinishedLifecycle",
    ]);
    expect(w.calls).toEqual([
      {
        method: "up",
        options: {
          path: "/repo/feat",
          profile: "dev",
          reporter: expect.anything(),
        },
      },
    ]);
    expect(finished(messages)).toMatchObject({
      key: lifecycleIdentityKey(lifecycleEntry("up")),
      messages: [],
      validated: validatedRepos,
      followUp: null,
    });
  });

  test("handoff uses the resolved branch for detached HEAD", async () => {
    const w = world({
      up: () =>
        Effect.succeed(
          upResult({ branch: "", attempts: { tmux: startedTmux } }),
        ),
    });
    const entry = lifecycleEntry("up", {
      branch: "(detached)",
      isDetached: true,
    });
    const result = finished(await run(w, up({ entry, autoSwitch: true })));
    expect(result.followUp).toMatchObject({
      type: "handoff",
      target: { branch: "" },
    });
  });

  test("an up without a tmux attempt reports no tmux phase", async () => {
    const messages = await run(world(), up());
    expect(tags(messages)).toEqual([
      "Phase:Validating",
      "ReceivedRepos",
      "FinishedLifecycle",
    ]);
  });

  test("a started session asks for a handoff only when auto-switch is on and tmux started", async () => {
    const started = world({
      up: () => Effect.succeed(upResult({ attempts: { tmux: startedTmux } })),
    });
    expect(
      finished(await run(started, up({ autoSwitch: true }))).followUp,
    ).toEqual({
      type: "handoff",
      sessionName: "wt-feat",
      target: {
        mainRepoPath: "/repo",
        worktreePath: "/repo/feat",
        branch: "feat",
      },
      wording: { action: "start", completed: "Started" },
    });
    expect(finished(await run(started, up())).followUp).toBeNull();

    const failed = world({
      up: () =>
        Effect.succeed(
          upResult({
            attempts: {
              tmux: {
                attempted: true,
                ok: false,
                error: { code: "tmux_error", message: "no server" },
              },
            },
          }),
        ),
    });
    expect(finished(await run(failed, up({ autoSwitch: true })))).toMatchObject(
      { messages: ["no server"], followUp: null },
    );
    // No tmux configured: nothing to switch to.
    expect(
      finished(await run(world(), up({ autoSwitch: true }))).followUp,
    ).toBeNull();
  });

  test.each([
    ["up", up()],
    ["down", down()],
    ["close", close()],
    ["open", open()],
  ] as const)(
    "a failed %s still validates, then reports the failure",
    async (method, request) => {
      const failure = () => Effect.fail(commandError("tmux_error", "boom"));
      const w = world({ [method]: failure });
      const messages = await run(w, request);
      expect(tags(messages).slice(-3)).toEqual([
        "Phase:Validating",
        "ReceivedRepos",
        "FinishedLifecycle",
      ]);
      expect(finished(messages)).toMatchObject({
        messages: ["boom"],
        validated: validatedRepos,
        followUp: null,
      });
    },
  );

  test("a failed validation scan adds a warning after the operation's own messages", async () => {
    const w = world({
      repos: null,
      down: () =>
        Effect.succeed(downResult({ warnings: [optionalDownFailure] })),
    });
    expect(finished(await run(w, down()))).toMatchObject({
      validated: null,
      messages: [
        "Optional down script failed: cleanup: exit 1",
        "Validation after down failed — showing the last known Workspace state",
      ],
    });
  });
});

describe("open", () => {
  test("passes branch options and the selected repository through WorkspaceService", async () => {
    const w = world();
    await run(
      w,
      open({ base: "main", profile: "dev", pr: "" }, { repoPath: "/repo" }),
    );
    expect(w.calls[0]?.options).toEqual({
      branch: "feat",
      base: "main",
      cwd: "/repo",
      pr: "",
      profile: "dev",
      existing: false,
      reporter: expect.anything(),
    });
  });

  test("a PR open leaves branch resolution to WorkspaceService", async () => {
    const w = world();
    await run(
      w,
      open({ branch: "pr-branch", pr: "123", prBaseRepository: "owner/repo" }),
    );
    expect(w.calls[0]?.options).toMatchObject({
      branch: undefined,
      pr: "123",
      prBaseRepository: "owner/repo",
    });
  });

  test("an open without a known repository lets WorkspaceService use the cwd", async () => {
    const w = world();
    await run(w, open({}, { repoPath: "" }));
    expect(w.calls[0]?.options).toMatchObject({ cwd: undefined });
  });

  test("formats typed warnings in order", async () => {
    const w = world({
      open: () =>
        Effect.succeed(
          openResult({
            warnings: [
              {
                _tag: "SetupFailed",
                operation: "open",
                name: "bootstrap",
                optional: true,
                error: { code: "optional_setup_failed", message: "missing" },
              },
              {
                _tag: "SetupFailed",
                operation: "open",
                name: "deps",
                optional: false,
                error: { code: "setup_failed", message: "exit 1" },
              },
              {
                _tag: "TmuxStartFailed",
                operation: "open",
                error: { code: "tmux_failed", message: "no server" },
              },
            ],
          }),
        ),
    });
    expect(finished(await run(w, open())).messages).toEqual([
      "Optional setup failed: bootstrap: missing",
      "Setup failed: deps: exit 1",
      "Failed to create tmux session: no server",
    ]);
  });

  test("hands off to the opened Workspace's session unless No Attach is set", async () => {
    const opened = world({
      open: () =>
        Effect.succeed(
          openResult({
            mainRepoPath: "/main",
            worktreePath: "/main-feat",
            branch: "feat",
            sessionName: "main-feat",
          }),
        ),
    });
    expect(
      finished(await run(opened, open({ noAttach: false }))).followUp,
    ).toEqual({
      type: "handoff",
      sessionName: "main-feat",
      target: {
        mainRepoPath: "/main",
        worktreePath: "/main-feat",
        branch: "feat",
      },
      wording: { action: "open", completed: "Opened" },
    });
    expect(
      finished(await run(opened, open({ noAttach: true }))).followUp,
    ).toBeNull();

    const noTmux = world({
      open: () =>
        Effect.succeed(
          openResult({
            attempts: {
              ...openResult().attempts,
              tmux: {
                attempted: true,
                ok: false,
                error: { code: "tmux_failed", message: "no tmux" },
              },
            },
          }),
        ),
    });
    expect(
      finished(await run(noTmux, open({ noAttach: false }))).followUp,
    ).toBeNull();
    expect(noTmux.log).not.toContain("clients");
  });
});

describe("close", () => {
  test("moves an attached client to another session before closing", async () => {
    const w = world({
      clients: { type: "single", client },
      sessions: [
        { name: "target", attached: true },
        { name: "fallback", attached: false },
      ],
    });
    const messages = await run(w, close());

    expect(w.log.filter((call) => call !== "repositories")).toEqual([
      "clients",
      "sessions",
      "switch:target->=fallback",
      "close",
    ]);
    expect(tags(messages)).toEqual([
      "ReceivedClients",
      "ReceivedSessions",
      "SwitchedClient",
      "MovedClientAway",
      "Phase:Validating",
      "ReceivedRepos",
      "FinishedLifecycle",
    ]);
    expect(messages[2]).toMatchObject({
      _tag: "SwitchedClient",
      client: { ...client, session: "fallback" },
    });
    expect(w.calls[0]?.options).toEqual({
      path: "/repo/feat",
      cwd: "/repo",
      reporter: expect.anything(),
    });
  });

  test("passes force and the captured confirmation", async () => {
    const confirmation = {
      target: {
        mainRepoPath: "/repo",
        branch: "feat",
        worktreePath: "/repo/feat",
      },
      checkout: null,
      registration: null,
      configFiles: "",
      session: { name: "target", id: "$1", server: "test-server" },
    };
    const w = world();
    await run(w, close({ force: true, confirmation }));
    expect(w.calls[0]?.options).toEqual({
      path: "/repo/feat",
      cwd: "/repo",
      force: true,
      confirmation,
      reporter: expect.anything(),
    });
  });

  test("a close blocked by changes finishes with the result for a force confirmation", async () => {
    const blocked = closeResult({ status: "blocked_by_changes" });
    const w = world({ close: () => Effect.succeed(blocked) });
    expect(finished(await run(w, close())).followUp).toEqual({
      type: "close-blocked",
      result: blocked,
    });
  });

  test("a forced retry after a blocked close only retries removal", async () => {
    const previous = closeResult({ status: "blocked_by_changes" });
    const w = world();
    await run(w, close({ force: true, previousClose: previous }));
    expect(w.calls.map(({ method }) => method)).toEqual(["retry"]);
    expect(w.calls[0]?.options).toMatchObject({ previous });
  });

  test("reports optional down-script failures", async () => {
    const w = world({
      close: () =>
        Effect.succeed(
          closeResult({
            warnings: [{ ...optionalDownFailure, operation: "close" }],
          }),
        ),
    });
    expect(finished(await run(w, close())).messages).toEqual([
      "Optional down script failed: cleanup: exit 1",
    ]);
  });

  test("an unsafe client handoff skips the close but still validates", async () => {
    const w = world({
      clients: { type: "multiple" },
      sessions: [{ name: "target", attached: true }],
    });
    const messages = await run(w, close());
    expect(w.calls).toEqual([]);
    expect(tags(messages)).not.toContain("MovedClientAway");
    expect(finished(messages)).toMatchObject({
      messages: [
        "Cannot safely close the worktree because the active tmux client could not be moved away",
      ],
      validated: validatedRepos,
    });
  });
});

describe("down and client handoff", () => {
  test("down stops the session once the client is safe", async () => {
    const w = world({
      down: reporting(
        [{ _tag: "StoppingTmuxSession" }],
        Effect.succeed(downResult()),
      ),
    });
    const messages = await run(w, down());
    expect(tags(messages)).toEqual([
      "ReceivedClients",
      "ReceivedSessions",
      "MovedClientAway",
      "Phase:StoppingTmuxSession",
      "Phase:Validating",
      "ReceivedRepos",
      "FinishedLifecycle",
    ]);
    expect(w.calls[0]?.options).toEqual({
      path: "/repo/feat",
      reporter: expect.anything(),
    });
    expect(finished(messages).messages).toEqual([]);
  });

  test("an unsafe handoff skips down and reports why", async () => {
    const w = world({
      clients: { type: "error" },
      sessions: [{ name: "target", attached: true }],
    });
    const messages = await run(w, down());
    expect(w.calls).toEqual([]);
    expect(finished(messages).messages).toEqual([
      "Cannot safely stop the tmux session because the active client could not be moved away",
    ]);
  });

  test.each([
    { type: "multiple", targetExists: true, safe: false },
    { type: "error", targetExists: true, safe: false },
    { type: "multiple", targetExists: false, safe: true },
    { type: "error", targetExists: false, safe: true },
  ] as const)(
    "$type client discovery with targetExists=$targetExists is safe=$safe",
    async ({ type, targetExists, safe }) => {
      const w = world({
        clients: { type },
        sessions: targetExists
          ? [{ name: "target", attached: true }]
          : [{ name: "main", attached: true }],
      });
      await run(w, down());
      expect(w.calls.length).toBe(safe ? 1 : 0);
      expect(w.log.some((call) => /^(switch|detach)/.test(call))).toBe(false);
    },
  );

  test.each(["single", "multiple", "error"] as const)(
    "a failed session read with %s client discovery is unsafe",
    async (type) => {
      const w = world({
        clients: type === "single" ? { type, client } : { type },
        sessionsFailed: true,
      });
      const messages = await run(w, down());
      expect(w.calls).toEqual([]);
      expect(w.log.some((call) => /^(switch|detach)/.test(call))).toBe(false);
      expect(finished(messages).messages).toEqual([
        "Cannot safely stop the tmux session because the active client could not be moved away",
      ]);
    },
  );

  test("a failed session read without a client still stops", async () => {
    const w = world({ sessionsFailed: true });
    await run(w, down());
    expect(w.calls).toHaveLength(1);
  });

  test("a client on another session stays where it is", async () => {
    const w = world({
      clients: { type: "single", client: { ...client, session: "other" } },
      sessions: [
        { name: "target", attached: false },
        { name: "other", attached: true },
      ],
    });
    await run(w, down());
    expect(w.log.some((call) => /^(switch|detach)/.test(call))).toBe(false);
    expect(w.calls).toHaveLength(1);
  });

  test("detaches the client when the target is its only session", async () => {
    const w = world({
      clients: { type: "single", client },
      sessions: [{ name: "target", attached: true }],
    });
    const messages = await run(w, down());
    expect(w.log).toContain("detach:target");
    expect(messages).toContainEqual(
      expect.objectContaining({ _tag: "SwitchedClient", client: null }),
    );
    expect(w.calls).toHaveLength(1);
  });

  test("finds the target session through ownership after a rename", async () => {
    const owned = {
      ...verifiedSession({
        mainRepoPath: "/repo",
        worktreePath: "/repo/feat",
        branch: "feat",
      }),
      name: "renamed",
      attached: true,
    };
    const w = world({
      clients: { type: "single", client: { ...client, session: "renamed" } },
      sessions: [owned, { name: "fallback", attached: false }],
    });
    await run(w, down());
    expect(w.log).toContain("switch:renamed->=fallback");
  });

  test.each(["detach", "switch"] as const)(
    "a failed %s leaves the session running and re-reads the client",
    async (action) => {
      const w = world({
        clients: { type: "single", client },
        sessions: [
          { name: "target", attached: true },
          ...(action === "switch"
            ? [{ name: "fallback", attached: false }]
            : []),
        ],
        [action === "detach" ? "detach" : "switchClient"]: Effect.fail(
          commandError("tmux_error", "client gone"),
        ),
      });
      const messages = await run(w, down());
      expect(w.calls).toEqual([]);
      expect(
        tags(messages).filter((tag) => tag === "ReceivedClients"),
      ).toHaveLength(2);
      expect(finished(messages).messages[0]).toContain(
        "could not be moved away",
      );
    },
  );

  const closing = verifiedSession({
    mainRepoPath: "/repo",
    worktreePath: "/worktrees/closing",
    branch: "",
  });

  test.each([
    {
      name: "a session another close owns is never a fallback",
      operation: "close",
      hasFallback: true,
      listedWithoutOwnership: true,
      attachedTo: "target",
      expected: "switch:target->=safe",
    },
    {
      name: "with only another stop's session left, the client detaches",
      operation: "down",
      hasFallback: false,
      listedWithoutOwnership: false,
      attachedTo: "target",
      expected: "detach:target",
    },
    {
      name: "a client on another stopping session is not this stop's concern",
      operation: "close",
      hasFallback: true,
      listedWithoutOwnership: false,
      attachedTo: closing.name,
      expected: null,
    },
  ] as const)(
    "$name",
    async ({
      operation,
      hasFallback,
      listedWithoutOwnership,
      attachedTo,
      expected,
    }) => {
      // The listing can still show a session after its ownership lookup fails.
      const closingRow = listedWithoutOwnership
        ? {
            name: closing.name,
            id: closing.id,
            server: closing.server,
            attached: attachedTo === closing.name,
          }
        : { ...closing, attached: attachedTo === closing.name };
      const w = world({
        clients: { type: "single", client: { ...client, session: attachedTo } },
        sessions: [
          closingRow,
          { name: "target", attached: attachedTo === "target" },
          ...(hasFallback ? [{ name: "safe", attached: false }] : []),
        ],
      });
      await run(
        w,
        down([
          lifecycleEntry(operation, {
            branch: "(detached)",
            isDetached: true,
            worktreePath: "/worktrees/closing",
            ...(listedWithoutOwnership ? { shutdownSession: closing } : {}),
          }),
        ]),
      );
      const actions = w.log.filter((call) => /^(switch|detach)/.test(call));
      expect(actions).toEqual(expected ? [expected] : []);
    },
  );

  test("a stop's derived session name is a fallback only when it confirmed no session", async () => {
    const derived = workspaceSessionName(
      workspaceSessionTarget("/other", { branch: "feat", path: "/other/feat" }),
    );
    const stopping = (shutdownSession: null | undefined) =>
      lifecycleEntry("close", {
        repoPath: "/other",
        worktreePath: "/other/feat",
        shutdownSession,
      });
    const sessions = [
      { name: "target", attached: true },
      { name: derived, attached: false },
    ];

    const confirmedAbsent = world({
      clients: { type: "single", client },
      sessions,
    });
    await run(confirmedAbsent, down([stopping(null)]));
    expect(confirmedAbsent.log).toContain(`switch:target->=${derived}`);

    // Unconfirmed: the session may be the one that stop is about to kill.
    const unconfirmed = world({
      clients: { type: "single", client },
      sessions,
    });
    await run(unconfirmed, down([stopping(undefined)]));
    expect(unconfirmed.log).toContain("detach:target");
  });
});

describe("session handoff", () => {
  const handoff = (
    action: "open" | "start",
  ): Extract<LifecycleFollowUp, { type: "handoff" }> => ({
    type: "handoff",
    sessionName: "wt-feat",
    target: {
      mainRepoPath: "/repo",
      worktreePath: "/repo/feat",
      branch: "feat",
    },
    wording:
      action === "open"
        ? { action: "open", completed: "Opened" }
        : { action: "start", completed: "Started" },
  });

  const completed = (messages: readonly AppMessage[]) => {
    const last = messages.at(-1);
    if (last?._tag !== "CompletedHandoff") throw new Error("no handoff");
    return last.messages;
  };

  test("switches the client to the resolved session and refreshes sessions", async () => {
    const w = world({
      clients: { type: "single", client: { ...client, session: "other" } },
      resolve: (target) => ({
        ...verifiedSession(target),
        id: "$7",
        name: "wt-feat-renamed",
      }),
    });
    const messages = await collect(
      w,
      handOffSession(handoff("start"), ["earlier warning"]),
    );
    expect(w.log).toEqual(["clients", "switch:other->$7", "sessions"]);
    expect(tags(messages)).toEqual([
      "ReceivedClients",
      "SwitchedClient",
      "ReceivedSessions",
      "CompletedHandoff",
    ]);
    expect(messages[1]).toMatchObject({
      client: { session: "wt-feat-renamed" },
    });
    expect(completed(messages)).toEqual(["earlier warning"]);
  });

  test.each(["open", "start"] as const)(
    "explains why a %s could not switch the client",
    async (action) => {
      const { completed: done } = handoff(action).wording;
      const cases: Array<[TmuxClientDiscovery, string]> = [
        [
          { type: "none" },
          "No tmux client found — start tmux in the other pane",
        ],
        [
          { type: "error" },
          `${done} session 'wt-feat' but failed to query tmux clients to switch`,
        ],
        [
          { type: "multiple" },
          `Cannot switch tmux client after ${action} because multiple tmux clients are attached`,
        ],
      ];
      for (const [clients, expected] of cases) {
        const w = world({ clients });
        expect(
          completed(await collect(w, handOffSession(handoff(action), []))),
        ).toEqual([expected]);
        expect(w.log.some((call) => call.startsWith("switch"))).toBe(false);
      }

      // The session vanished, or tmux refused the switch.
      for (const w of [
        world({ clients: { type: "single", client } }),
        world({
          clients: { type: "single", client },
          resolve: verifiedSession,
          switchClient: Effect.fail(commandError("tmux_error", "refused")),
        }),
      ]) {
        const messages = await collect(w, handOffSession(handoff(action), []));
        expect(completed(messages)).toEqual([
          `${done} session 'wt-feat', but failed to switch client`,
        ]);
      }
    },
  );
});

describe("pane kill", () => {
  const outcome = (messages: readonly AppMessage[]) => {
    const last = messages.at(-1);
    if (last?._tag !== "CompletedPaneKill") throw new Error("no kill result");
    return last;
  };

  test("kills a verified pane and refreshes sessions", async () => {
    const w = world();
    const messages = await collect(
      w,
      killPane("%5", 3, () => Effect.succeed(true)),
    );
    expect(w.log).toEqual(["kill:%5", "sessions"]);
    expect(outcome(messages)).toMatchObject({ attempt: 3, outcome: "killed" });
  });

  test("a failed kill reports failure without refreshing", async () => {
    const w = world({ kill: Effect.fail(commandError("tmux_error", "nope")) });
    const messages = await collect(w, killPane("%5", 1, null));
    expect(w.log).toEqual(["kill:%5"]);
    expect(outcome(messages).outcome).toBe("failed");
  });

  test("a pane replaced since the snapshot is left alone", async () => {
    const w = world();
    const messages = await collect(
      w,
      killPane("%5", 1, () => Effect.succeed(false)),
    );
    expect(w.log).toEqual([]);
    expect(outcome(messages).outcome).toBe("changed");
  });
});

describe("project registration", () => {
  test("registers the path, rescans, and reports success", async () => {
    const w = world({ mainRepoPath: tmpdir() });
    const messages = await collect(w, registerProjectPath(tmpdir(), "named"));
    expect(w.log).toEqual([`register:${tmpdir()}:named:true`, "repositories"]);
    expect(tags(messages)).toEqual([
      "ReceivedRepos",
      "CompletedProjectRegistration",
    ]);
    expect(messages[1]).toMatchObject({ path: tmpdir(), error: null });
  });

  test("a failed registration reports its error and does not rescan", async () => {
    const w = world({ mainRepoPath: null });
    const messages = await collect(w, registerProjectPath(tmpdir(), undefined));
    expect(tags(messages)).toEqual(["CompletedProjectRegistration"]);
    expect(messages[0]).toMatchObject({
      error: `Not a git repository: ${tmpdir()}`,
    });
  });
});

describe("project removal", () => {
  const project: RepoInfo = {
    id: RegistrationId("repo-id"),
    repoPath: "/repos/project",
    project: "project",
    profileNames: [],
    worktrees: [
      {
        branch: "main",
        path: "/repos/project",
        isMainWorktree: true,
        changedFiles: 0,
        sync: null,
      },
      {
        branch: "feature",
        path: "/worktrees/project-feature",
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      },
    ],
  };
  const keys = project.worktrees.map((wt) =>
    worktreeIdentityKey(project.repoPath, wt.path),
  );

  const removal = (messages: readonly AppMessage[]) => {
    const last = messages.at(-1);
    if (last?._tag !== "CompletedProjectRemoval")
      throw new Error("no removal result");
    return last;
  };

  test("a missing Workspace claim stops project removal before any shutdown", async () => {
    const w = world();
    const messages = await collect(
      w,
      removeProject(project, keys.slice(0, 1), []),
    );
    expect(removal(messages).error).toContain("Missing Workspace claim");
    expect(w.calls).toEqual([]);
    expect(w.log).toEqual(["repositories"]);
  });

  test("rejects a stale registration before client relocation or shutdown", async () => {
    const w = world({
      resolve: verifiedSession,
      registry: {
        findByPath: (repo_path) =>
          Effect.succeed({
            id: RegistrationId("replacement"),
            repo_path,
            project: "project",
            created_at: 1,
          }),
      },
    });
    const messages = await collect(w, removeProject(project, keys, []));
    expect(removal(messages).error).toBe(
      "Project registration changed. Retry removal.",
    );
    expect(w.log).toEqual(["repositories"]);
    expect(w.calls).toEqual([]);
  });

  test.each(["switch", "detach", "no client"] as const)(
    "rejects registration replacement during tmux discovery before handoff (%s)",
    async (handoff) => {
      const w = world({
        resolve: verifiedSession,
        clients:
          handoff === "no client"
            ? { type: "none" }
            : { type: "single", client: { ...client, session: "project" } },
        sessions: [{ name: "project", attached: true }],
      });
      if (handoff === "switch")
        w.sessions.push({ name: "elsewhere", attached: false });
      w.registry.findByPath = (repo_path) =>
        Effect.succeed({
          id: w.log.includes("sessions")
            ? RegistrationId("replacement")
            : project.id,
          repo_path,
          project: project.project,
          created_at: 0,
        });

      const messages = await collect(w, removeProject(project, keys, []));
      expect(removal(messages).error).toBe(
        "Project registration changed. Retry removal.",
      );
      expect(w.log).toEqual(["clients", "sessions", "repositories"]);
      expect(w.calls).toEqual([]);
    },
  );

  test("stops each Workspace with its confirmed target, then unregisters that registration", async () => {
    const w = world({
      resolve: verifiedSession,
      down: reporting(
        [{ _tag: "StoppingTmuxSession" }],
        Effect.succeed(downResult()),
      ),
    });
    const messages = await collect(w, removeProject(project, keys, []));

    expect(w.calls.map(({ options }) => options)).toMatchObject(
      project.worktrees.map((worktree) => {
        const target = workspaceSessionTarget(project.repoPath, worktree);
        const { name, id, server } = verifiedSession(target);
        return {
          path: worktree.path,
          confirmation: { target, session: { name, id, server } },
          projectRegistration: { repoPath: project.repoPath, id: project.id },
          reporter: expect.anything(),
        };
      }),
    );
    // Each Workspace reports its own progress.
    expect(messages).toContainEqual(
      expect.objectContaining({
        _tag: "ChangedLifecyclePhase",
        key: keys[0],
      }),
    );
    expect(messages).toContainEqual(
      expect.objectContaining({
        _tag: "ChangedLifecyclePhase",
        key: keys[1],
      }),
    );
    expect(w.log.slice(-2)).toEqual([
      "unregister:/repos/project",
      "repositories",
    ]);
    expect(removal(messages)).toMatchObject({
      repoPath: "/repos/project",
      keys,
      error: null,
      warnings: [],
    });
  });

  test("moves the client off every project session before stopping them", async () => {
    const sessions = project.worktrees.map((worktree) => ({
      ...verifiedSession(workspaceSessionTarget(project.repoPath, worktree)),
      name: worktree.isMainWorktree ? "project" : "project-feature",
    }));
    const w = world({
      clients: { type: "single", client: { ...client, session: "project" } },
      sessions: [...sessions, { name: "elsewhere", attached: false }],
      resolve: (target) =>
        sessions.find(
          (session) => session.ownership.worktreePath === target.worktreePath,
        ) ?? null,
    });
    w.switchClient = Effect.sync(() => {
      if (sessions[0]) sessions[0] = { ...sessions[0], id: "$2" };
    });
    await collect(w, removeProject(project, keys, []));
    expect(w.calls[0]?.options.confirmation).toMatchObject({
      session: { name: "project", id: "$1" },
    });
    const switched = w.log.indexOf("switch:project->=elsewhere");
    expect(switched).toBeGreaterThan(-1);
    expect(switched).toBeLessThan(w.log.indexOf("down"));
  });

  test("keeps the project registered when any Workspace fails to stop", async () => {
    const w = world({
      down: ({ path }) =>
        path === "/worktrees/project-feature"
          ? Effect.fail(commandError("tmux_error", "tmux failed"))
          : Effect.succeed(downResult()),
    });
    const messages = await collect(w, removeProject(project, keys, []));
    expect(w.calls).toHaveLength(2);
    expect(w.log.some((call) => call.startsWith("unregister"))).toBe(false);
    // The tree still rescans so the shutdowns that did succeed show.
    expect(tags(messages)).toContain("ReceivedRepos");
    expect(removal(messages)).toMatchObject({
      error: "Failed to stop all sessions for 'project': feature: tmux failed",
      warnings: [],
    });
  });

  test("reports optional down-script failures after unregistering", async () => {
    const w = world({
      down: ({ path }) =>
        Effect.succeed(
          downResult({
            warnings:
              path === "/worktrees/project-feature"
                ? [optionalDownFailure]
                : [],
          }),
        ),
    });
    const messages = await collect(w, removeProject(project, keys, []));
    expect(w.log).toContain("unregister:/repos/project");
    expect(removal(messages)).toMatchObject({
      error: null,
      warnings: ["Optional down script failed: cleanup: exit 1"],
    });
  });

  test("an unsafe client handoff stops nothing and keeps the registration", async () => {
    const w = world({
      resolve: verifiedSession,
      clients: { type: "multiple" },
      sessions: [{ name: "project", attached: true }],
    });
    const messages = await collect(w, removeProject(project, keys, []));
    expect(w.calls).toEqual([]);
    expect(w.log.some((call) => call.startsWith("unregister"))).toBe(false);
    expect(removal(messages).error).toBe(
      "Cannot safely remove the project because the active tmux client could not be moved away",
    );
  });

  test("a failed validation scan after unregistering is reported", async () => {
    const w = world({ repos: null });
    const messages = await collect(w, removeProject(project, keys, []));
    expect(w.log).toContain("unregister:/repos/project");
    expect(removal(messages).error).toBe(
      "Project was removed from the registry, but validation refresh failed — showing the last known project state",
    );
  });
});
