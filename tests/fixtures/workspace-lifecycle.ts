import type { EventEmitter } from "node:events";
import { Effect, Layer, Stream } from "effect";
import { runBunPromise } from "../../src/effect/runtime";
import {
  type WorkspaceCloseResult,
  type WorkspaceReporterEvent,
  WorkspaceService,
} from "../../src/services/workspace-service";
import { runLifecycle } from "../../src/tui/app/operations";
import {
  TuiObservation,
  WaitCancellations,
  WaitCancellationsLayer,
} from "../../src/tui/app/services";
import { lifecycleIdentityKey } from "../../src/tui/lifecycle";
import { withTestServices } from "../helpers/services";

const args = JSON.parse(process.argv[2] ?? "{}") as {
  repo: string;
  path: string;
  branch: string;
  operation?: "down" | "close" | "retry" | "open";
  gap?: string;
  previous?: WorkspaceCloseResult;
};
const key = lifecycleIdentityKey({ repoPath: args.repo, branch: args.branch });
const operation =
  args.operation === "open"
    ? "open"
    : args.operation === "close" || args.operation === "retry"
      ? "close"
      : "down";

// Validation scans are not under test; report an empty registry.
const observation = Layer.succeed(
  TuiObservation,
  TuiObservation.of({
    nextSeq: Effect.succeed(0),
    repositories: Effect.succeed({ seq: 0, repos: [] }),
    sessions: Effect.succeed({
      seq: 0,
      sessions: [],
      panes: new Map(),
      failed: false,
    }),
    clients: Effect.succeed({ seq: 0, discovery: { type: "none" } }),
  }),
);

const gapAfterSetup = (event: WorkspaceReporterEvent) =>
  event._tag === "SetupCommandCompleted" && args.gap
    ? Effect.promise(async () => {
        process.send?.({ _tag: "Gap" });
        while (!(await Bun.file(args.gap ?? "").exists())) await Bun.sleep(10);
      })
    : Effect.void;

const lifecycle = runLifecycle(key, operation, (reporter) =>
  Effect.gen(function* () {
    const service = yield* WorkspaceService;
    const wrapped = {
      ...reporter,
      event: (event: WorkspaceReporterEvent) =>
        reporter.event(event).pipe(Effect.andThen(gapAfterSetup(event))),
    };
    const data =
      args.operation === "open"
        ? yield* service.open({
            branch: args.branch,
            cwd: args.repo,
            reporter: wrapped,
          })
        : args.operation === "retry" && args.previous
          ? yield* service.retryCloseRemoval(args.previous, { reporter })
          : args.operation === "close"
            ? yield* service.close({
                path: args.path,
                cwd: args.repo,
                reporter,
              })
            : yield* service.down({ path: args.path, reporter });
    process.send?.({ _tag: "Result", data });
    return { warnings: [], followUp: null };
  }),
);

const program = Effect.gen(function* () {
  const waits = yield* WaitCancellations;
  const runFork = Effect.runForkWith(yield* Effect.context());
  const events: EventEmitter = process;
  events.on("message", (message: unknown) => {
    if (message === "cancel") runFork(waits.cancel(key));
  });
  yield* Stream.runForEach(lifecycle, (message) =>
    Effect.sync(() => {
      if (message._tag === "ChangedLifecyclePhase")
        process.send?.({ _tag: "Phase", phase: message.phase._tag });
      if (message._tag === "FinishedLifecycle") {
        for (const error of message.messages)
          process.send?.({ _tag: "Error", message: error });
        process.send?.({ _tag: "Phase", phase: "Idle" });
      }
    }),
  );
}).pipe(Effect.provide(Layer.merge(observation, WaitCancellationsLayer)));

await runBunPromise(withTestServices(program));
process.send?.({ _tag: "Finished", active: 0 });
process.disconnect?.();
