import { Effect, Layer, Schema, Stream } from "effect";
import { Command } from "effect/ui";
import { toWctError } from "../../errors";
import {
  fetchMergeSnapshot,
  type MergeMethod,
  type MergeSnapshot,
  submitPrMerge,
} from "../../services/pr-merge-service";
import type { PrFacts } from "../../services/pr-model";
import type { WorkspaceSessionTarget } from "../../services/session-identity";
import type { TmuxClient } from "../../services/tmux";
import type { LifecycleEntry } from "../lifecycle";
import { openPrInBrowser } from "../tree-helpers";
import type { RepoInfo } from "../types";
import { AppMessage, type LifecycleFollowUp } from "./messages";
import { opaque } from "./opaque";
import {
  handOffSession,
  jumpToPane,
  killPane,
  type OperationRequest,
  registerProjectPath,
  removeProject,
  runWorkspaceOperation,
  switchToSession,
  zoomPane,
} from "./operations";
import {
  AgentObserver,
  PrHub,
  TuiObservation,
  WaitCancellations,
} from "./services";

/** Provide a body's services once, when the Command's Layer is built. */
const captured = <Args, A, R>(
  body: (args: Args) => Stream.Stream<A, never, R>,
) =>
  Effect.map(
    Effect.context<R>(),
    (context) => (args: Args) =>
      body(args).pipe(Stream.provideContext(context)),
  );

export class ScanRepositories extends Command.Service<ScanRepositories>()(
  "wct/tui/ScanRepositories",
  { success: AppMessage },
) {
  static readonly layer = this.toLayer(
    TuiObservation.useSync(
      (observation) => () =>
        Effect.map(observation.repositories, (observed) =>
          AppMessage.ReceivedRepos({ observed }),
        ),
    ),
  );
}

export class ScanSessions extends Command.Service<ScanSessions>()(
  "wct/tui/ScanSessions",
  { success: AppMessage },
) {
  static readonly layer = this.toLayer(
    TuiObservation.useSync(
      (observation) => () =>
        Effect.map(observation.sessions, (observed) =>
          AppMessage.ReceivedSessions({ observed }),
        ),
    ),
  );
}

export class DiscoverClients extends Command.Service<DiscoverClients>()(
  "wct/tui/DiscoverClients",
  { success: AppMessage },
) {
  static readonly layer = this.toLayer(
    TuiObservation.useSync(
      (observation) => () =>
        Effect.map(observation.clients, (observed) =>
          AppMessage.ReceivedClients({ observed }),
        ),
    ),
  );
}

export class RunWorkspaceOperation extends Command.Service<RunWorkspaceOperation>()(
  "wct/tui/RunWorkspaceOperation",
  {
    args: {
      key: Schema.String,
      request: opaque<OperationRequest>("OperationRequest"),
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(({ key, request }: { key: string; request: OperationRequest }) =>
      runWorkspaceOperation(key, request),
    ),
  );
}

export class HandOffSession extends Command.Service<HandOffSession>()(
  "wct/tui/HandOffSession",
  {
    args: {
      followUp:
        opaque<Extract<LifecycleFollowUp, { type: "handoff" }>>(
          "HandoffFollowUp",
        ),
      messages: Schema.Array(Schema.String),
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(
      ({
        followUp,
        messages,
      }: {
        followUp: Extract<LifecycleFollowUp, { type: "handoff" }>;
        messages: readonly string[];
      }) => handOffSession(followUp, messages),
    ),
  );
}

export class SwitchToSession extends Command.Service<SwitchToSession>()(
  "wct/tui/SwitchToSession",
  {
    args: {
      client: opaque<TmuxClient>("TmuxClient"),
      sessionName: Schema.String,
      target: opaque<WorkspaceSessionTarget>("WorkspaceSessionTarget"),
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(
      ({
        client,
        sessionName,
        target,
      }: {
        client: TmuxClient;
        sessionName: string;
        target: WorkspaceSessionTarget;
      }) => switchToSession(client, sessionName, target),
    ),
  );
}

export class JumpToPane extends Command.Service<JumpToPane>()(
  "wct/tui/JumpToPane",
  {
    args: {
      client: opaque<TmuxClient>("TmuxClient"),
      paneId: Schema.String,
      report: Schema.Boolean,
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(
      ({
        client,
        paneId,
        report,
      }: {
        client: TmuxClient;
        paneId: string;
        report: boolean;
      }) => jumpToPane(client, paneId, report),
    ),
  );
}

export class ZoomPane extends Command.Service<ZoomPane>()("wct/tui/ZoomPane", {
  args: { paneId: Schema.String },
  success: AppMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    captured(({ paneId }: { paneId: string }) => zoomPane(paneId)),
  );
}

export interface KillVerification {
  readonly repos: readonly RepoInfo[];
  readonly generation: string;
}

export class KillPane extends Command.Service<KillPane>()("wct/tui/KillPane", {
  args: {
    paneId: Schema.String,
    attempt: Schema.Int,
    verify: Schema.NullOr(opaque<KillVerification>("KillVerification")),
  },
  success: AppMessage,
  stream: true,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const observer = yield* AgentObserver;
      return yield* captured(
        ({
          paneId,
          attempt,
          verify,
        }: {
          paneId: string;
          attempt: number;
          verify: KillVerification | null;
        }) =>
          killPane(
            paneId,
            attempt,
            verify
              ? (id) =>
                  observer.verifyGeneration(verify.repos, id, verify.generation)
              : null,
          ),
      );
    }),
  );
}

export class RegisterProject extends Command.Service<RegisterProject>()(
  "wct/tui/RegisterProject",
  {
    args: { path: Schema.String, name: Schema.optional(Schema.String) },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(({ path, name }: { path: string; name?: string | undefined }) =>
      registerProjectPath(path, name),
    ),
  );
}

export class RemoveProject extends Command.Service<RemoveProject>()(
  "wct/tui/RemoveProject",
  {
    args: {
      repo: opaque<RepoInfo>("RepoInfo"),
      keys: Schema.Array(Schema.String),
      activeEntries: opaque<readonly LifecycleEntry[]>("LifecycleEntries"),
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(
      ({
        repo,
        keys,
        activeEntries,
      }: {
        repo: RepoInfo;
        keys: readonly string[];
        activeEntries: readonly LifecycleEntry[];
      }) => removeProject(repo, keys, activeEntries),
    ),
  );
}

export class CancelWait extends Command.Service<CancelWait>()(
  "wct/tui/CancelWait",
  { args: { key: Schema.String } },
) {
  static readonly layer = this.toLayer(
    WaitCancellations.useSync(
      (waits) =>
        ({ key }) =>
          waits.cancel(key),
    ),
  );
}

export class CancelAllWaits extends Command.Service<CancelAllWaits>()(
  "wct/tui/CancelAllWaits",
) {
  static readonly layer = this.toLayer(
    WaitCancellations.useSync((waits) => () => waits.cancelAll),
  );
}

export class UpdatePrRepositories extends Command.Service<UpdatePrRepositories>()(
  "wct/tui/UpdatePrRepositories",
  { args: { repos: opaque<readonly RepoInfo[]>("Repos") }, mode: "switch" },
) {
  static readonly layer = this.toLayer(
    PrHub.useSync(
      (hub) =>
        ({ repos }) =>
          hub.updateRepositories(repos),
    ),
  );
}

export class RefreshPrs extends Command.Service<RefreshPrs>()(
  "wct/tui/RefreshPrs",
  {
    args: {
      kind: Schema.Literals(["poll", "manual", "action"]),
      repoPath: Schema.optional(Schema.String),
    },
  },
) {
  static readonly layer = this.toLayer(
    PrHub.useSync(
      (hub) =>
        ({ kind, repoPath }) =>
          hub.refresh(kind, repoPath),
    ),
  );
}

export type AssociationWrite =
  | {
      readonly type: "set";
      readonly repoPath: string;
      readonly branch: string;
      readonly pr: PrFacts;
    }
  | {
      readonly type: "clear";
      readonly repoPath: string;
      readonly branch: string;
    };

export class WritePrAssociation extends Command.Service<WritePrAssociation>()(
  "wct/tui/WritePrAssociation",
  {
    args: {
      write: opaque<AssociationWrite>("AssociationWrite"),
      outcome: Schema.String,
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    PrHub.useSync(
      (hub) =>
        ({ write, outcome }) =>
          (write.type === "set"
            ? hub.setExplicit(write.repoPath, write.branch, write.pr)
            : hub.clearExplicit(write.repoPath, write.branch)
          ).pipe(
            Effect.match({
              onSuccess: () =>
                AppMessage.CompletedAssociationWrite({ outcome, error: null }),
              onFailure: (error) =>
                AppMessage.CompletedAssociationWrite({
                  outcome,
                  error: String(error),
                }),
            }),
          ),
    ),
  );
}

export class FetchMergeSnapshot extends Command.Service<FetchMergeSnapshot>()(
  "wct/tui/FetchMergeSnapshot",
  {
    args: {
      token: Schema.Int,
      purpose: Schema.Literals(["load", "confirm"]),
      repoPath: Schema.String,
      baseRepository: Schema.String,
      number: Schema.Int,
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.context<Effect.Services<ReturnType<typeof fetchMergeSnapshot>>>(),
      (context) =>
        ({
          token,
          purpose,
          repoPath,
          baseRepository,
          number,
        }: {
          token: number;
          purpose: "load" | "confirm";
          repoPath: string;
          baseRepository: string;
          number: number;
        }) =>
          fetchMergeSnapshot(repoPath, baseRepository, number).pipe(
            Effect.provideContext(context),
            Effect.match({
              onSuccess: (snapshot) => ({ snapshot, error: null }),
              onFailure: (error) => ({
                snapshot: null,
                error: toWctError(error).message,
              }),
            }),
            Effect.map(({ snapshot, error }) =>
              purpose === "load"
                ? AppMessage.LoadedMergeSnapshot({ token, snapshot, error })
                : AppMessage.CheckedMergeConfirmation({
                    token,
                    snapshot,
                    error,
                  }),
            ),
          ),
    ),
  );
}

export class SubmitMerge extends Command.Service<SubmitMerge>()(
  "wct/tui/SubmitMerge",
  {
    args: {
      token: Schema.Int,
      repoPath: Schema.String,
      snapshot: opaque<MergeSnapshot>("MergeSnapshot"),
      method: Schema.optional(Schema.Literals(["SQUASH", "REBASE", "MERGE"])),
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.context<Effect.Services<ReturnType<typeof submitPrMerge>>>(),
      (context) =>
        ({
          token,
          repoPath,
          snapshot,
          method,
        }: {
          token: number;
          repoPath: string;
          snapshot: MergeSnapshot;
          method?: MergeMethod | undefined;
        }) =>
          submitPrMerge(repoPath, snapshot, method).pipe(
            Effect.provideContext(context),
            Effect.match({
              onSuccess: (result) =>
                AppMessage.CompletedMerge({
                  token,
                  repoPath,
                  outcome: `PR #${snapshot.pr.number} ${result}`,
                  error: null,
                }),
              onFailure: (error) =>
                AppMessage.CompletedMerge({
                  token,
                  repoPath,
                  outcome: null,
                  error: toWctError(error).message,
                }),
            }),
          ),
    ),
  );
}

export class OpenPrInBrowser extends Command.Service<OpenPrInBrowser>()(
  "wct/tui/OpenPrInBrowser",
  {
    args: {
      repoPath: Schema.String,
      number: Schema.Int,
      url: Schema.optional(Schema.String),
    },
  },
) {
  static readonly layer = this.toLayer(({ repoPath, number, url }) =>
    Effect.sync(() => openPrInBrowser(repoPath, number, url)),
  );
}

export const CommandsLayer = Layer.mergeAll(
  ScanRepositories.layer,
  ScanSessions.layer,
  DiscoverClients.layer,
  RunWorkspaceOperation.layer,
  HandOffSession.layer,
  SwitchToSession.layer,
  JumpToPane.layer,
  ZoomPane.layer,
  KillPane.layer,
  RegisterProject.layer,
  RemoveProject.layer,
  CancelWait.layer,
  CancelAllWaits.layer,
  UpdatePrRepositories.layer,
  RefreshPrs.layer,
  WritePrAssociation.layer,
  FetchMergeSnapshot.layer,
  SubmitMerge.layer,
  OpenPrInBrowser.layer,
);
