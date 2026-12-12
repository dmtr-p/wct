import { Cause, Console, Effect, Queue, Schema, Stream } from "effect";
import { toWctError } from "../../errors";
import { registerProject } from "../../services/project-registration";
import {
  assertProjectRegistration,
  type ProjectRegistration,
  RegistryService,
} from "../../services/registry-service";
import {
  findWorkspaceSession,
  workspaceSessionName,
  type WorkspaceSessionTarget,
  workspaceSessionTarget,
} from "../../services/session-identity";
import {
  sessionTarget,
  type TmuxClient,
  TmuxService,
} from "../../services/tmux";
import {
  WorkspaceCloseResult,
  type WorkspaceOperation,
  type WorkspaceReporter,
  WorkspaceService,
  type WorkspaceUpResult,
} from "../../services/workspace-service";
import {
  captureWorkspaceConfirmation,
  WorkspaceConfirmation,
} from "../../services/workspace-target";
import { LifecycleEntry, lifecycleValidationWarning } from "../lifecycle";
import { OpenModalResult } from "../modals/OpenModal";
import {
  resolveSessionsHandoff,
  resolveStartActionMessage,
} from "../session-utils";
import type { RepoInfo, TmuxClientDiscovery } from "../types";
import { formatWorkspaceWarning } from "../workspace-warning";
import { AppMessage, type LifecycleFollowUp } from "./messages";
import { TuiObservation, WaitCancellations } from "./services";

type Emit = (message: AppMessage) => void;

export const OperationRequest = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("up"),
    entry: LifecycleEntry,
    worktreePath: Schema.String,
    profile: Schema.optional(Schema.String),
    autoSwitch: Schema.Boolean,
  }),
  Schema.Struct({
    kind: Schema.Literal("down"),
    entry: LifecycleEntry,
    sessionName: Schema.String,
    worktreePath: Schema.String,
    confirmation: Schema.optional(WorkspaceConfirmation),
    activeEntries: Schema.Array(LifecycleEntry),
  }),
  Schema.Struct({
    kind: Schema.Literal("close"),
    entry: LifecycleEntry,
    sessionName: Schema.String,
    worktreePath: Schema.String,
    force: Schema.Boolean,
    previousClose: Schema.optional(WorkspaceCloseResult),
    confirmation: Schema.optional(WorkspaceConfirmation),
    activeEntries: Schema.Array(LifecycleEntry),
  }),
  Schema.Struct({
    kind: Schema.Literal("open"),
    entry: LifecycleEntry,
    result: OpenModalResult,
  }),
]);
export type OperationRequest = typeof OperationRequest.Type;

const commandError = (message: string) => toWctError(new Error(message));

const failureMessage = (cause: Cause.Cause<unknown>) =>
  toWctError(Cause.squash(cause)).message;

/** Run `f` with a queue whose messages become the Stream's elements. */
const emitting = <R>(
  f: (emit: Emit) => Effect.Effect<void, never, R>,
): Stream.Stream<AppMessage, never, R> =>
  Stream.callback<AppMessage, never, R>((queue) =>
    Effect.andThen(
      f((message) => {
        Queue.offerUnsafe(queue, message);
      }),
      Queue.end(queue),
    ),
  );

const publishClients = (emit: Emit) =>
  Effect.gen(function* () {
    const observation = yield* TuiObservation;
    const observed = yield* observation.clients;
    emit(AppMessage.ReceivedClients({ observed }));
    return observed.discovery;
  });

const publishSessions = (emit: Emit) =>
  Effect.gen(function* () {
    const observation = yield* TuiObservation;
    const observed = yield* observation.sessions;
    emit(AppMessage.ReceivedSessions({ observed }));
    return observed;
  });

/**
 * Switch `client` to a session. A Workspace target resolves through session
 * ownership first, so a renamed session still receives the client.
 */
const switchClient = (
  emit: Emit,
  client: TmuxClient,
  sessionName: string,
  target?: WorkspaceSessionTarget,
) =>
  Effect.gen(function* () {
    const tmux = yield* TmuxService;
    const observation = yield* TuiObservation;
    const resolved = target ? yield* tmux.resolveSession(target) : undefined;
    if (target && !resolved?.id) return false;
    yield* tmux.switchClientToPane(
      client,
      sessionTarget(resolved?.id ?? sessionName),
    );
    const seq = yield* observation.nextSeq;
    emit(
      AppMessage.SwitchedClient({
        seq,
        client: { ...client, session: resolved?.name ?? sessionName },
      }),
    );
    return true;
  }).pipe(Effect.catch(() => Effect.as(publishClients(emit), false)));

/**
 * Move the attached client off sessions about to stop. Returns false when
 * stopping them could strand or kill the client's terminal.
 */
const switchClientAwayFromSessions = (
  emit: Emit,
  sessionNames: readonly string[],
  targets: readonly WorkspaceSessionTarget[] | undefined,
  activeEntries: readonly LifecycleEntry[],
  projectRegistration?: ProjectRegistration,
) =>
  Effect.gen(function* () {
    const tmux = yield* TmuxService;
    const observation = yield* TuiObservation;
    const [client, observed] = yield* Effect.all(
      [publishClients(emit), publishSessions(emit)],
      { concurrency: 2 },
    );
    // A failed read lists no sessions, which would look like no client is
    // attached to the targets.
    if (observed.failed && client.type !== "none") return false;
    const latestSessions = observed.sessions;
    const excludedFallbacks = new Set<string>();
    for (const entry of activeEntries) {
      if (
        (entry.operation !== "close" && entry.operation !== "down") ||
        entry.worktreePath === undefined
      )
        continue;
      const target = workspaceSessionTarget(entry.repoPath, {
        branch: entry.branch,
        path: entry.worktreePath,
      });
      const owned = findWorkspaceSession(latestSessions, target);
      if (owned) excludedFallbacks.add(owned.name);
      // A session can disappear before discovery reads its ownership.
      const confirmed = entry.shutdownSession;
      if (confirmed?.id && confirmed.server) {
        const listed = latestSessions.find(
          ({ id, server }) =>
            id === confirmed.id && server === confirmed.server,
        );
        if (listed) excludedFallbacks.add(listed.name);
      } else if (!owned && confirmed !== null) {
        excludedFallbacks.add(confirmed?.name ?? workspaceSessionName(target));
      }
    }
    const handoff = resolveSessionsHandoff({
      client,
      excludedFallbacks,
      targetSessions: targets
        ? targets.map(
            (target, index) =>
              findWorkspaceSession(latestSessions, target)?.name ??
              sessionNames[index] ??
              workspaceSessionName(target),
          )
        : sessionNames,
      sessions: latestSessions,
    });
    // Client and session discovery can outlive the registration we checked.
    if (projectRegistration)
      yield* assertProjectRegistration(projectRegistration);
    if (handoff.type === "not-needed") return true;
    if (handoff.type === "blocked" || client.type !== "single") return false;
    if (handoff.type === "detach") {
      return yield* tmux.detachClient(client.client).pipe(
        Effect.andThen(observation.nextSeq),
        Effect.map((seq) => {
          emit(AppMessage.SwitchedClient({ seq, client: null }));
          return true;
        }),
        Effect.catch(() => Effect.as(publishClients(emit), false)),
      );
    }
    return yield* switchClient(emit, client.client, handoff.sessionName);
  }).pipe(Effect.catchDefect(() => Effect.succeed(false)));

const reporterFor = (
  emit: Emit,
  key: string,
  waitSignal: AbortSignal,
): WorkspaceReporter => ({
  waitSignal,
  event: (event) =>
    Effect.sync(() => {
      if (event._tag === "PhaseStarted")
        emit(AppMessage.ChangedLifecyclePhase({ key, phase: event.phase }));
    }),
});

export interface OperationOutcome {
  readonly warnings: readonly string[];
  readonly followUp: LifecycleFollowUp | null;
}

const runRequest = (
  request: OperationRequest,
  key: string,
  emit: Emit,
  reporter: WorkspaceReporter,
) =>
  Effect.gen(function* () {
    const service = yield* WorkspaceService;
    const { entry } = request;
    switch (request.kind) {
      case "up": {
        const result: WorkspaceUpResult = yield* service.up({
          path: request.worktreePath,
          ...(request.profile ? { profile: request.profile } : {}),
          reporter,
        });
        const message = resolveStartActionMessage(result);
        return {
          warnings: message ? [message] : [],
          followUp: handoffFollowUp(
            result.attempts.tmux,
            request.autoSwitch,
            result.sessionName,
            {
              mainRepoPath: entry.repoPath,
              worktreePath: request.worktreePath,
              branch: entry.branch,
            },
            { action: "start", completed: "Started" },
          ),
        } satisfies OperationOutcome;
      }
      case "open": {
        const { result: options } = request;
        const result = yield* service.open({
          branch: options.pr ? undefined : options.branch,
          base: options.base,
          cwd: entry.repoPath || undefined,
          pr: options.pr,
          profile: options.profile,
          existing: options.existing,
          reporter,
        });
        return {
          warnings: result.warnings.map(formatWorkspaceWarning),
          followUp: handoffFollowUp(
            result.attempts.tmux,
            !options.noAttach,
            result.sessionName,
            {
              mainRepoPath: result.mainRepoPath,
              worktreePath: result.worktreePath,
              branch: result.branch,
            },
            { action: "open", completed: "Opened" },
          ),
        } satisfies OperationOutcome;
      }
      case "down": {
        const moved = yield* switchClientAwayFromSessions(
          emit,
          [request.sessionName],
          [
            {
              mainRepoPath: entry.repoPath,
              worktreePath: request.worktreePath,
              branch: entry.branch,
            },
          ],
          request.activeEntries,
        );
        if (!moved)
          return yield* commandError(
            "Cannot safely stop the tmux session because the active client could not be moved away",
          );
        emit(AppMessage.MovedClientAway({ key }));
        const result = yield* service.down({
          path: request.worktreePath,
          reporter,
          ...(request.confirmation
            ? { confirmation: request.confirmation }
            : {}),
        });
        return {
          warnings: result.warnings.map(formatWorkspaceWarning),
          followUp: null,
        } satisfies OperationOutcome;
      }
      case "close": {
        const moved = yield* switchClientAwayFromSessions(
          emit,
          [request.sessionName],
          [
            {
              mainRepoPath: entry.repoPath,
              worktreePath: request.worktreePath,
              branch: entry.branch,
            },
          ],
          request.activeEntries,
        );
        if (!moved)
          return yield* commandError(
            "Cannot safely close the worktree because the active tmux client could not be moved away",
          );
        emit(AppMessage.MovedClientAway({ key }));
        const options = {
          path: request.worktreePath,
          cwd: entry.repoPath,
          reporter,
          ...(request.force ? { force: true } : {}),
          ...(request.confirmation
            ? { confirmation: request.confirmation }
            : {}),
        };
        const result = request.previousClose
          ? yield* service.retryCloseRemoval(request.previousClose, {
              reporter,
            })
          : yield* service.close(options);
        return {
          warnings: result.warnings.map(formatWorkspaceWarning),
          followUp:
            result.status === "blocked_by_changes"
              ? { type: "close-blocked", result }
              : null,
        } satisfies OperationOutcome;
      }
    }
  });

function handoffFollowUp(
  tmux: WorkspaceUpResult["attempts"]["tmux"],
  autoSwitch: boolean,
  sessionName: string,
  target: { mainRepoPath: string; worktreePath: string; branch: string },
  wording: { action: "open" | "start"; completed: "Opened" | "Started" },
): LifecycleFollowUp | null {
  if (!autoSwitch || !tmux.attempted || !tmux.ok) return null;
  return { type: "handoff", sessionName, target, wording };
}

/**
 * Run a lifecycle body, publishing its phases, then validate both outcomes:
 * a failed operation may still have changed Git or tmux state.
 */
export const runLifecycle = <E, R>(
  key: string,
  operation: WorkspaceOperation,
  run: (
    reporter: WorkspaceReporter,
    emit: Emit,
  ) => Effect.Effect<OperationOutcome, E, R>,
) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const waits = yield* WaitCancellations;
      const observation = yield* TuiObservation;
      const signal = yield* waits.register(key);
      const messages: string[] = [];
      const outcome = yield* run(reporterFor(emit, key, signal), emit).pipe(
        Effect.catchCause((cause) => {
          messages.push(failureMessage(cause));
          return Effect.succeed(null);
        }),
      );
      if (outcome) messages.push(...outcome.warnings);
      emit(
        AppMessage.ChangedLifecyclePhase({
          key,
          phase: { _tag: "Validating" },
        }),
      );
      const observed = yield* observation.repositories;
      emit(AppMessage.ReceivedRepos({ observed }));
      if (observed.repos === null)
        messages.push(lifecycleValidationWarning(operation));
      yield* waits.release(key, signal);
      emit(
        AppMessage.FinishedLifecycle({
          key,
          messages,
          validated: observed.repos,
          followUp: outcome?.followUp ?? null,
        }),
      );
    }),
  );

export const runWorkspaceOperation = (key: string, request: OperationRequest) =>
  runLifecycle(key, request.entry.operation, (reporter, emit) =>
    runRequest(request, key, emit, reporter),
  );

/**
 * Switch the client to a started session once the progress row is gone.
 * Switching can detach this terminal immediately, so give the renderer a
 * frame to paint the cleanup first.
 */
export const handOffSession = (
  followUp: Extract<LifecycleFollowUp, { type: "handoff" }>,
  messages: readonly string[],
) =>
  emitting((emit) =>
    Effect.gen(function* () {
      yield* Effect.sleep("50 millis");
      const discovery: TmuxClientDiscovery = yield* publishClients(emit);
      const { sessionName, wording, target } = followUp;
      let failure: string | undefined;
      if (discovery.type === "single") {
        const switched = yield* switchClient(
          emit,
          discovery.client,
          sessionName,
          target,
        );
        if (!switched)
          failure = `${wording.completed} session '${sessionName}', but failed to switch client`;
        yield* publishSessions(emit);
      } else if (discovery.type === "none") {
        failure = "No tmux client found — start tmux in the other pane";
      } else if (discovery.type === "error") {
        failure = `${wording.completed} session '${sessionName}' but failed to query tmux clients to switch`;
      } else {
        failure = `Cannot switch tmux client after ${wording.action} because multiple tmux clients are attached`;
      }
      emit(
        AppMessage.CompletedHandoff({
          messages: failure ? [...messages, failure] : [...messages],
        }),
      );
    }),
  );

/** Space on a Workspace with a session switches the selected client to it. */
export const switchToSession = (
  client: TmuxClient,
  sessionName: string,
  target: WorkspaceSessionTarget,
) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const switched = yield* switchClient(emit, client, sessionName, target);
      emit(
        AppMessage.CompletedSessionSwitch({
          error: switched
            ? null
            : `Failed to switch to tmux session '${sessionName}'`,
        }),
      );
    }),
  );

export const jumpToPane = (
  client: TmuxClient,
  paneId: string,
  report: boolean,
) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const tmux = yield* TmuxService;
      const ok = yield* tmux.switchClientToPane(client, paneId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      yield* publishClients(emit);
      emit(AppMessage.CompletedPaneJump({ ok, report }));
    }),
  );

export const zoomPane = (paneId: string) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const tmux = yield* TmuxService;
      yield* Effect.ignore(tmux.togglePaneZoom(paneId));
      yield* publishSessions(emit);
      emit(AppMessage.CompletedPaneZoom());
    }),
  );

export const killPane = (
  paneId: string,
  attempt: number,
  verify: ((paneId: string) => Effect.Effect<boolean>) | null,
) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const tmux = yield* TmuxService;
      // The cached snapshot can lag a pane restart by a poll interval.
      if (verify && !(yield* verify(paneId))) {
        emit(AppMessage.CompletedPaneKill({ attempt, outcome: "changed" }));
        return;
      }
      const killed = yield* tmux.killPane(paneId).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
      if (killed) yield* publishSessions(emit);
      emit(
        AppMessage.CompletedPaneKill({
          attempt,
          outcome: killed ? "killed" : "failed",
        }),
      );
    }),
  );

const silentConsole: Console.Console = {
  assert: () => {},
  clear: () => {},
  count: () => {},
  countReset: () => {},
  debug: () => {},
  dir: () => {},
  dirxml: () => {},
  error: () => {},
  group: () => {},
  groupCollapsed: () => {},
  groupEnd: () => {},
  info: () => {},
  log: () => {},
  table: () => {},
  time: () => {},
  timeEnd: () => {},
  timeLog: () => {},
  trace: () => {},
  warn: () => {},
};

export const registerProjectPath = (path: string, name: string | undefined) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const observation = yield* TuiObservation;
      const error = yield* registerProject({
        path,
        name,
        forceRename: name !== undefined,
        tolerateConfigErrors: true,
      }).pipe(
        // Registration reports through the CLI console; the terminal belongs
        // to the renderer.
        Effect.provideService(Console.Console, silentConsole),
        Effect.as(null),
        Effect.catchCause((cause) => Effect.succeed(failureMessage(cause))),
      );
      if (error === null) {
        emit(
          AppMessage.ReceivedRepos({
            observed: yield* observation.repositories,
          }),
        );
      }
      emit(AppMessage.CompletedProjectRegistration({ path, error }));
    }),
  );

/**
 * Stop every session of a project, then unregister it. Worktrees stay on
 * disk. Each Workspace shows its own shutdown progress.
 */
export const removeProject = (
  repo: RepoInfo,
  keys: readonly string[],
  activeEntries: readonly LifecycleEntry[],
) =>
  emitting((emit) =>
    Effect.gen(function* () {
      const tmux = yield* TmuxService;
      const service = yield* WorkspaceService;
      const registry = yield* RegistryService;
      const observation = yield* TuiObservation;
      const waits = yield* WaitCancellations;
      const { repoPath, project } = repo;
      const program = Effect.gen(function* () {
        const projectRegistration = { repoPath, id: repo.id };
        yield* assertProjectRegistration(projectRegistration);
        const targets = yield* Effect.forEach(
          repo.worktrees,
          (worktree, index) =>
            Effect.gen(function* () {
              const target = workspaceSessionTarget(repoPath, worktree);
              const session = yield* tmux.resolveSession(target);
              const confirmation = captureWorkspaceConfirmation(
                target,
                session,
              );
              return { worktree, key: keys[index] ?? "", confirmation };
            }),
          { concurrency: 1 },
        );
        const sessionNames = targets.flatMap(({ confirmation }) =>
          confirmation.session ? [confirmation.session.name] : [],
        );
        if (
          !(yield* switchClientAwayFromSessions(
            emit,
            sessionNames,
            undefined,
            activeEntries,
            projectRegistration,
          ))
        )
          return yield* commandError(
            "Cannot safely remove the project because the active tmux client could not be moved away",
          );
        const [stopped, failures] = yield* Effect.partition(
          targets,
          ({ worktree, key, confirmation }) =>
            Effect.acquireUseRelease(
              waits.register(key),
              (signal) =>
                service.down({
                  path: worktree.path,
                  confirmation,
                  projectRegistration,
                  reporter: reporterFor(emit, key, signal),
                }),
              (signal) => waits.release(key, signal),
            ).pipe(
              Effect.mapError((error) => ({
                branch: worktree.branch,
                error: toWctError(error),
              })),
            ),
          { concurrency: "unbounded" },
        );
        if (failures.length > 0)
          return yield* commandError(
            `Failed to stop all sessions for '${project}': ${failures
              .map(({ branch, error }) => `${branch}: ${error.message}`)
              .join("; ")}`,
          );
        if (!(yield* registry.unregister(repoPath, repo.id)))
          return yield* commandError(
            "Project registration changed. Retry removal.",
          );
        const observed = yield* observation.repositories;
        emit(AppMessage.ReceivedRepos({ observed }));
        if (observed.repos === null)
          return yield* commandError(
            "Project was removed from the registry, but validation refresh failed — showing the last known project state",
          );
        return stopped.flatMap((result) =>
          result.warnings.map(formatWorkspaceWarning),
        );
      });
      const outcome = yield* program.pipe(
        Effect.map((warnings) => ({ error: null, warnings })),
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            emit(
              AppMessage.ReceivedRepos({
                observed: yield* observation.repositories,
              }),
            );
            return { error: failureMessage(cause), warnings: [] };
          }),
        ),
      );
      emit(
        AppMessage.CompletedProjectRemoval({
          repoPath,
          keys: [...keys],
          ...outcome,
        }),
      );
    }),
  );
