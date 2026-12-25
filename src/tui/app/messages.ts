import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import { WorkspaceIdentityKeySchema } from "../../services/identities";
import { RepoInfo } from "../../services/local-observation-service";
import { MergeSnapshot } from "../../services/pr-merge-service";
import { WorkspaceSessionTarget } from "../../services/session-identity";
import { TmuxClient } from "../../services/terminal-attachments";
import { WorkspaceCloseResult } from "../../services/workspace-service";
import { WorkspaceConfirmation } from "../../services/workspace-target";
import { LifecyclePhase } from "../lifecycle";
import { OpenModalResult } from "../modals/OpenModal";
import {
  AgentObservation,
  ObservedClients,
  ObservedRepos,
  ObservedSessions,
  PrState,
} from "./services";

/** What a finished Workspace Operation still needs after its entry ends. */
export const LifecycleFollowUp = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("handoff"),
    sessionName: Schema.String,
    target: WorkspaceSessionTarget,
    wording: Schema.Struct({
      action: Schema.Literals(["open", "start"]),
      completed: Schema.Literals(["Opened", "Started"]),
    }),
  }),
  Schema.Struct({
    type: Schema.Literal("close-blocked"),
    result: WorkspaceCloseResult,
  }),
]);
export type LifecycleFollowUp = typeof LifecycleFollowUp.Type;

export const AppMessage = UiSchema.TaggedEnum({
  // Terminal
  ResizedTerminal: { width: Schema.Int, height: Schema.Int },
  PressedKey: { key: Schema.String, ctrl: Schema.Boolean },
  AdvancedAgentSpinner: {},

  // Mouse
  ClickedTreeRow: {
    itemIndex: Schema.Int,
    rowIndex: Schema.Int,
    at: Schema.Int,
  },
  HoveredTreeRow: { itemIndex: Schema.NullOr(Schema.Int) },
  ScrolledTree: { delta: Schema.Int },
  ClickedAgentRow: { itemId: Schema.String, at: Schema.Int },
  ClickedAgentPr: {
    workspaceKey: WorkspaceIdentityKeySchema,
    prKey: Schema.String,
  },
  HoveredAgentRow: {
    itemId: Schema.NullOr(Schema.String),
    pr: Schema.optional(Schema.Boolean),
  },
  ScrolledAgents: { delta: Schema.Int },
  HoveredHeader: { target: Schema.NullOr(Schema.Literals(["toggle", "add"])) },
  ClickedViewToggle: {},
  ClickedAddProject: {},
  HoveredConfirmAction: {
    target: Schema.NullOr(Schema.Literals(["confirm", "cancel"])),
  },
  ClickedConfirm: {},
  ClickedCancelConfirm: {},
  /** An option index or an action. */
  HoveredPrMenu: {
    target: Schema.NullOr(
      Schema.Union([Schema.Int, Schema.Literals(["confirm", "cancel"])]),
    ),
  },
  ClickedPrMenuAction: {
    target: Schema.Literals(["confirm", "cancel"]),
  },
  ResumedPrMenuInput: { id: Schema.Int },
  ClickedPrMenuOption: { index: Schema.Int },
  ClickedCloseShortcuts: {},
  UpdatedSearch: { value: Schema.String },

  // Observation
  RequestedRefresh: {},
  RequestedPrPoll: {},
  ReceivedRepos: { observed: ObservedRepos },
  ReceivedSessions: { observed: ObservedSessions },
  ReceivedClients: { observed: ObservedClients },
  SwitchedClient: {
    seq: Schema.Int,
    client: Schema.NullOr(TmuxClient),
  },
  ChangedPrState: { state: PrState },
  /** Carries the state it produced, which can arrive before `ChangedPrState`. */
  CompletedPrMenuRefresh: {
    token: Schema.Int,
    state: Schema.NullOr(PrState),
  },
  ObservedAgents: { observation: AgentObservation },
  AgedAgents: { now: Schema.Int },
  ExpiredActionError: { id: Schema.Int },
  CapturedConfirmation: {
    modeId: Schema.Int,
    confirmation: Schema.NullOr(WorkspaceConfirmation),
    error: Schema.NullOr(Schema.String),
  },

  // Workspace Operations
  ChangedLifecyclePhase: {
    key: WorkspaceIdentityKeySchema,
    phase: LifecyclePhase,
  },
  MovedClientAway: { key: WorkspaceIdentityKeySchema },
  FinishedLifecycle: {
    key: WorkspaceIdentityKeySchema,
    messages: Schema.Array(Schema.String),
    validated: Schema.NullOr(Schema.mutable(Schema.Array(RepoInfo))),
    followUp: Schema.NullOr(LifecycleFollowUp),
  },
  CompletedHandoff: { messages: Schema.Array(Schema.String) },
  CompletedSessionSwitch: { error: Schema.NullOr(Schema.String) },
  CompletedPaneJump: {
    outcome: Schema.Literals(["switched", "failed", "timeout"]),
    agentTarget: Schema.optional(WorkspaceSessionTarget),
  },
  CompletedPaneZoom: {},
  CompletedPrOpen: { error: Schema.NullOr(Schema.String) },
  CompletedPaneKill: {
    attempt: Schema.Int,
    outcome: Schema.Literals(["killed", "failed", "changed"]),
  },
  CompletedProjectRegistration: {
    path: Schema.String,
    error: Schema.NullOr(Schema.String),
  },
  CompletedProjectRemoval: {
    repoPath: Schema.String,
    keys: Schema.Array(WorkspaceIdentityKeySchema),
    error: Schema.NullOr(Schema.String),
    warnings: Schema.Array(Schema.String),
  },

  // Modals
  SubmittedOpenModal: { result: OpenModalResult },
  CancelledOpenModal: {},
  RequestedOpenModalPrRefresh: {
    full: Schema.Boolean,
    more: Schema.optional(Schema.Boolean),
  },
  SubmittedUpModal: {
    profile: Schema.optional(Schema.String),
    autoSwitch: Schema.Boolean,
  },
  CancelledUpModal: {},
  SubmittedAddProjectModal: {
    path: Schema.String,
    name: Schema.String,
    nameManuallyEdited: Schema.Boolean,
  },
  CancelledAddProjectModal: {},

  // PR actions
  LoadedMergeSnapshot: {
    token: Schema.Int,
    snapshot: Schema.NullOr(MergeSnapshot),
    error: Schema.NullOr(Schema.String),
  },
  VerifiedMerge: { token: Schema.Int },
  CompletedMerge: {
    changed: Schema.optional(MergeSnapshot),
    token: Schema.Int,
    repoPath: Schema.String,
    outcome: Schema.NullOr(Schema.String),
    error: Schema.NullOr(Schema.String),
  },
  CompletedAssociationWrite: {
    outcome: Schema.String,
    error: Schema.NullOr(Schema.String),
  },
});

export type AppMessage = typeof AppMessage.Type;

/** Report the root's after-exit messages to the host. */
export const AppEvents = UiSchema.TaggedEnum({
  Reported: { message: Schema.String },
});
export type AppEvents = typeof AppEvents.Type;
