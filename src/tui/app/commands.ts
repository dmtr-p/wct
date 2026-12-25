import { Effect, Layer, Option, Schema, Stream } from "effect";
import { Command } from "effect/ui";
import { toWctError } from "../../errors";
import {
  GitHubService,
  requireGitHubRemote,
} from "../../services/github-service";
import {
  RegistrationIdSchema,
  type WorkspaceIdentityKey,
  WorkspaceIdentityKeySchema,
} from "../../services/identities";
import { RepoInfo } from "../../services/local-observation-service";
import { ClearPrTarget } from "../../services/pr-cache-service";
import {
  makeMergeMenuLookup,
  MergeMethod,
  MergeSnapshot,
  submitPrMerge,
} from "../../services/pr-merge-service";
import { PrFacts } from "../../services/pr-model";
import { RefreshKind } from "../../services/pr-refresh-service";
import {
  WorkspaceSession,
  WorkspaceSessionTarget,
} from "../../services/session-identity";
import { TmuxClient } from "../../services/terminal-attachments";
import { captureWorkspaceConfirmation } from "../../services/workspace-target";
import { LifecycleEntry } from "../lifecycle";
import { AppMessage, LifecycleFollowUp } from "./messages";
import {
  emitting,
  handOffSession,
  jumpToPane,
  killPane,
  OperationRequest,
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
      key: WorkspaceIdentityKeySchema,
      request: OperationRequest,
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(
      ({
        key,
        request,
      }: {
        key: WorkspaceIdentityKey;
        request: OperationRequest;
      }) => runWorkspaceOperation(key, request),
    ),
  );
}

const HandoffFollowUp = LifecycleFollowUp.members[0];

export class HandOffSession extends Command.Service<HandOffSession>()(
  "wct/tui/HandOffSession",
  {
    args: {
      followUp: HandoffFollowUp,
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
      client: TmuxClient,
      sessionName: Schema.String,
      target: WorkspaceSessionTarget,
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
      client: TmuxClient,
      paneId: Schema.String,
      agentTarget: Schema.optional(WorkspaceSessionTarget),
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
        agentTarget,
      }: {
        client: TmuxClient;
        paneId: string;
        agentTarget?: WorkspaceSessionTarget;
      }) => jumpToPane(client, paneId, agentTarget),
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

export const KillVerification = Schema.Struct({
  repos: Schema.Array(RepoInfo),
  generation: Schema.String,
});
export type KillVerification = typeof KillVerification.Type;

export class KillPane extends Command.Service<KillPane>()("wct/tui/KillPane", {
  args: {
    paneId: Schema.String,
    attempt: Schema.Int,
    verify: Schema.NullOr(KillVerification),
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
      repo: RepoInfo,
      keys: Schema.Array(WorkspaceIdentityKeySchema),
      activeEntries: Schema.Array(LifecycleEntry),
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
        keys: readonly WorkspaceIdentityKey[];
        activeEntries: readonly LifecycleEntry[];
      }) => removeProject(repo, keys, activeEntries),
    ),
  );
}

export class CancelWait extends Command.Service<CancelWait>()(
  "wct/tui/CancelWait",
  { args: { key: WorkspaceIdentityKeySchema } },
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
  { args: { repos: Schema.Array(RepoInfo) }, mode: "switch" },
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
      kind: RefreshKind,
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

/** Refresh a repository for an open PR menu, which waits for the result. */
export class RefreshPrMenu extends Command.Service<RefreshPrMenu>()(
  "wct/tui/RefreshPrMenu",
  {
    args: { token: Schema.Int, repoPath: Schema.String },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    PrHub.useSync(
      (hub) =>
        ({ token, repoPath }) =>
          hub.refresh("action", repoPath).pipe(
            Effect.andThen(Stream.runHead(hub.state)),
            Effect.map((state) =>
              AppMessage.CompletedPrMenuRefresh({
                token,
                state: Option.getOrNull(state),
              }),
            ),
          ),
    ),
  );
}

export const AssociationWrite = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("set"),
    registrationId: RegistrationIdSchema,
    repoPath: Schema.String,
    branch: Schema.String,
    pr: PrFacts,
  }),
  Schema.Struct({
    type: Schema.Literal("clear"),
    target: ClearPrTarget,
    repoPath: Schema.String,
    branch: Schema.String,
  }),
]);
export type AssociationWrite = typeof AssociationWrite.Type;

export class WritePrAssociation extends Command.Service<WritePrAssociation>()(
  "wct/tui/WritePrAssociation",
  {
    args: {
      write: AssociationWrite,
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
            ? hub.setExplicit(
                write.repoPath,
                write.branch,
                write.pr,
                write.registrationId,
              )
            : hub.clearExplicit(write.repoPath, write.branch, write.target)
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
      repoPath: Schema.String,
      pr: PrFacts,
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    Effect.map(
      Effect.all([makeMergeMenuLookup, GitHubService], { concurrency: 1 }),
      ([lookup, github]) =>
        ({
          token,
          repoPath,
          pr,
        }: {
          token: number;
          repoPath: string;
          pr: PrFacts;
        }) =>
          requireGitHubRemote(github, repoPath).pipe(
            Effect.andThen(() => lookup(repoPath, pr)),
            Effect.match({
              onSuccess: (snapshot) =>
                AppMessage.LoadedMergeSnapshot({
                  token,
                  snapshot,
                  error: null,
                }),
              onFailure: (error) =>
                AppMessage.LoadedMergeSnapshot({
                  token,
                  snapshot: null,
                  error: toWctError(error).message,
                }),
            }),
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
      snapshot: MergeSnapshot,
      method: Schema.optional(MergeMethod),
    },
    success: AppMessage,
    stream: true,
  },
) {
  static readonly layer = this.toLayer(
    captured(
      ({
        token,
        repoPath,
        snapshot,
        method,
      }: {
        token: number;
        repoPath: string;
        snapshot: MergeSnapshot;
        method?: MergeMethod;
      }) =>
        emitting((emit) => {
          let changed: MergeSnapshot | undefined;
          const submit = () =>
            submitPrMerge(repoPath, snapshot, method, (phase, current) => {
              if (phase === "verified")
                emit(AppMessage.VerifiedMerge({ token }));
              else changed = current;
            });
          return GitHubService.use((github) =>
            requireGitHubRemote(github, repoPath),
          ).pipe(
            Effect.andThen(submit),
            Effect.match({
              onSuccess: (result) =>
                emit(
                  AppMessage.CompletedMerge({
                    token,
                    repoPath,
                    outcome: `PR #${snapshot.pr.number} ${result}`,
                    error: null,
                  }),
                ),
              onFailure: (error) =>
                emit(
                  AppMessage.CompletedMerge({
                    token,
                    repoPath,
                    outcome: null,
                    error: toWctError(error).message,
                    changed,
                  }),
                ),
            }),
          );
        }),
    ),
  );
}

/** Records what a confirmation dialog confirms, for revalidation on submit. */
export class CaptureConfirmation extends Command.Service<CaptureConfirmation>()(
  "wct/tui/CaptureConfirmation",
  {
    args: {
      modeId: Schema.Int,
      target: WorkspaceSessionTarget,
      session: Schema.NullOr(WorkspaceSession),
    },
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(({ modeId, target, session }) =>
    Effect.try({
      try: () => captureWorkspaceConfirmation(target, session),
      catch: (error) => toWctError(error),
    }).pipe(
      Effect.match({
        onSuccess: (confirmation) =>
          AppMessage.CapturedConfirmation({
            modeId,
            confirmation,
            error: null,
          }),
        onFailure: (error) =>
          AppMessage.CapturedConfirmation({
            modeId,
            confirmation: null,
            error: error.message,
          }),
      }),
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
    success: AppMessage,
  },
) {
  static readonly layer = this.toLayer(
    GitHubService.useSync(
      (github) =>
        ({
          repoPath,
          number,
          url,
        }: {
          repoPath: string;
          number: number;
          url?: string | undefined;
        }) =>
          (url ? Effect.void : requireGitHubRemote(github, repoPath)).pipe(
            Effect.andThen(() => github.openPrInBrowser(repoPath, number, url)),
            Effect.match({
              onSuccess: () => AppMessage.CompletedPrOpen({ error: null }),
              onFailure: (error) =>
                AppMessage.CompletedPrOpen({ error: error.message }),
            }),
          ),
    ),
  );
}

export const CommandsLayer = Layer.mergeAll(
  CaptureConfirmation.layer,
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
  RefreshPrMenu.layer,
  WritePrAssociation.layer,
  FetchMergeSnapshot.layer,
  SubmitMerge.layer,
  OpenPrInBrowser.layer,
);
