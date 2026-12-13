import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import {
  type Cause,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Queue,
  Result,
  Stream,
} from "effect";
import type { ResolvedConfig } from "../config/schema";
import { commandError, type WctError } from "../errors";
import type { WctEnv } from "../types/env";
import { processEnvironment } from "./process";
import type { ProjectRegistration } from "./registry-service";
import { CurrentWorkspaceLease } from "./workspace-coordination";
import type {
  WorkspaceCloseResult,
  WorkspaceDownResult,
  WorkspaceReporter,
  WorkspaceReporterEvent,
} from "./workspace-service";
import type { WorkspaceTargetEvidence } from "./workspace-target";
import { transferWorkspaceToWorker } from "./workspace-transfer";

export const SHUTDOWN_WORKER_FLAG = "--wct-shutdown-worker";

export interface ShutdownRequest {
  projectRegistration?: ProjectRegistration;
  targetEvidence: WorkspaceTargetEvidence;
  operation: "down" | "close";
  shutdown?: { config: ResolvedConfig; env: WctEnv };
  cwd?: string;
  force?: boolean;
  retryWithForce?: boolean;
}

export type ShutdownResult = WorkspaceDownResult | WorkspaceCloseResult;
export type ShutdownOutcome =
  | { ok: true; data: ShutdownResult }
  | { ok: false; error: { code: WctError["code"]; message: string } };

export type ShutdownMessage =
  | { _tag: "Event"; event: WorkspaceReporterEvent }
  | { _tag: "Completed"; outcome: ShutdownOutcome };

export function shutdownWorkerCommand(directory: string) {
  const entry = fileURLToPath(new URL("../index.ts", import.meta.url));
  // Compiled Bun executables contain source paths in the virtual $bunfs tree.
  return entry.startsWith("/$bunfs/")
    ? [process.execPath, SHUTDOWN_WORKER_FLAG, directory]
    : [process.execPath, "run", entry, SHUTDOWN_WORKER_FLAG, directory];
}

function createShutdownDirectory(worktreePath: string) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const worktreeRoot = yield* fs.realPath(worktreePath).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    let lastError: unknown;
    // TMPDIR can point into the checkout, including through a symlink.
    for (const candidate of new Set([tmpdir(), "/tmp", "/var/tmp"])) {
      const stagingRoot = yield* Effect.result(fs.realPath(candidate));
      if (Result.isFailure(stagingRoot)) {
        lastError = stagingRoot.failure;
        continue;
      }
      if (worktreeRoot) {
        const path = relative(worktreeRoot, stagingRoot.success);
        if (
          path === "" ||
          (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
        )
          continue;
      }
      // The worker owns cleanup after handoff, beyond the caller's scope.
      const directory = yield* Effect.result(
        fs.makeTempDirectory({
          directory: stagingRoot.success,
          prefix: "wct-shutdown-",
        }),
      );
      if (Result.isSuccess(directory)) return directory.success;
      lastError = directory.failure;
    }
    return yield* commandError(
      "unexpected_error",
      "Cannot stage shutdown outside the target worktree",
      lastError,
    );
  });
}

export function runDetachedShutdown(
  request: ShutdownRequest,
  reporter?: WorkspaceReporter,
  options: { workerCommand?: (directory: string) => readonly string[] } = {},
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* Effect.gen(function* () {
      const directory = yield* createShutdownDirectory(
        request.targetEvidence.target.worktreePath,
      );
      yield* Effect.try(() => JSON.stringify(request)).pipe(
        Effect.flatMap((content) =>
          fs.writeFileString(join(directory, "request.json"), content),
        ),
        Effect.onError(() =>
          fs
            .remove(directory, { recursive: true, force: true })
            .pipe(Effect.ignore),
        ),
      );
      return directory;
    }).pipe(
      Effect.mapError((error) =>
        commandError(
          "unexpected_error",
          "Failed to prepare independent shutdown",
          error,
        ),
      ),
    );
    const resultPath = join(directory, "result.json");
    const lease = yield* CurrentWorkspaceLease;
    if (!lease)
      return yield* commandError(
        "workspace_coordination_error",
        "Independent shutdown requires current Workspace custody",
      );
    const completed = yield* Deferred.make<
      ShutdownOutcome | undefined,
      WctError
    >();
    // Bun IPC cannot suspend while a reporter processes earlier events.
    const events = yield* Effect.acquireRelease(
      Queue.unbounded<WorkspaceReporterEvent, Cause.Done>(),
      (queue) => Queue.shutdown(queue),
    );
    const reporting = yield* Effect.forkScoped(
      Stream.runForEach(Stream.fromQueue(events), (event) =>
        reporter
          ? Effect.suspend(() => reporter.event(event)).pipe(Effect.ignoreCause)
          : Effect.void,
      ),
    );
    let reportedOutcome: ShutdownOutcome | undefined;
    const env = yield* processEnvironment;
    const child = yield* transferWorkspaceToWorker(
      lease,
      options.workerCommand?.(directory) ?? shutdownWorkerCommand(directory),
      {
        cwd: request.shutdown?.env.WCT_MAIN_DIR ?? request.cwd,
        env,
        beforeStart: reporter
          ? Effect.suspend(() =>
              reporter.event({
                operation: request.operation,
                _tag: "ShutdownDelegated",
                resultPath,
              }),
            ).pipe(Effect.ignoreCause)
          : Effect.void,
        onMessage: (message) => {
          if (!message || typeof message !== "object" || !("_tag" in message))
            return;
          const shutdown = message as ShutdownMessage;
          if (shutdown._tag === "Completed") reportedOutcome = shutdown.outcome;
          else if (shutdown._tag === "Event" && reporter)
            Queue.offerUnsafe(events, shutdown.event);
        },
        onExit: (code, signal, error) => {
          if (code !== 0 || signal || error) {
            Deferred.doneUnsafe(
              completed,
              Effect.fail(
                commandError(
                  "workspace_coordination_error",
                  `Independent shutdown did not prove completion (exit ${code}, signal ${signal ?? "none"}); inspect ${resultPath} and ownership before retrying`,
                ),
              ),
            );
            return;
          }
          Deferred.doneUnsafe(completed, Effect.succeed(reportedOutcome));
        },
      },
    );
    // Once committed, cancellation or loss of the caller must not kill cleanup.
    const completion = yield* Deferred.await(completed).pipe(
      Effect.result,
      Effect.ensuring(
        Effect.sync(() => {
          if (child) {
            try {
              child.disconnect();
            } catch {
              /* Already disconnected. */
            }
            child.unref();
          }
        }),
      ),
    );
    // Preserve diagnostics on worker failure while keeping caller cancellation interruptible.
    yield* Queue.end(events);
    yield* Fiber.join(reporting);
    const reported = yield* Effect.fromResult(completion);
    // Only a clean exit proves publication if the final IPC message was lost.
    const outcome =
      reported ??
      (yield* fs.readFileString(resultPath).pipe(
        Effect.flatMap((content) =>
          Effect.try(() => JSON.parse(content) as ShutdownOutcome),
        ),
        Effect.mapError((error) =>
          commandError(
            "workspace_coordination_error",
            `Independent shutdown exited without an outcome; inspect ${resultPath} and ownership before retrying`,
            error,
          ),
        ),
      ));
    if (!outcome.ok) {
      return yield* commandError(
        outcome.error.code,
        `${outcome.error.message} (shutdown result: ${resultPath})`,
      );
    }
    return outcome.data;
  }).pipe(Effect.scoped);
}
