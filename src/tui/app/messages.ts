import { Schema } from "effect";
import { UiSchema } from "effect/ui";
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

const KeyFields = {
  key: Schema.String,
  sequence: Schema.String,
  ctrl: Schema.Boolean,
  shift: Schema.Boolean,
  meta: Schema.Boolean,
  editable: Schema.Boolean,
};

export const AppMessage = UiSchema.TaggedEnum({
  // Terminal
  ResizedTerminal: { width: Schema.Int, height: Schema.Int },
  PressedKey: KeyFields,

  // Mouse
  ClickedTreeRow: {
    itemIndex: Schema.Int,
    rowIndex: Schema.Int,
    at: Schema.Int,
  },
  HoveredTreeRow: { itemIndex: Schema.NullOr(Schema.Int) },
  ScrolledTree: { delta: Schema.Int },
  ClickedAgentRow: { itemIndex: Schema.Int, at: Schema.Int },
  HoveredAgentRow: { itemIndex: Schema.NullOr(Schema.Int) },
  ScrolledAgents: { delta: Schema.Int },
  HoveredHeader: { target: Schema.NullOr(Schema.Literals(["toggle", "add"])) },
  ClickedViewToggle: {},
  ClickedAddProject: {},
  ClickedConfirm: {},
  ClickedCancelConfirm: {},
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
    key: Schema.String,
    phase: LifecyclePhase,
  },
  MovedClientAway: { key: Schema.String },
  FinishedLifecycle: {
    key: Schema.String,
    messages: Schema.Array(Schema.String),
    validated: Schema.NullOr(Schema.mutable(Schema.Array(RepoInfo))),
    followUp: Schema.NullOr(LifecycleFollowUp),
  },
  CompletedHandoff: { messages: Schema.Array(Schema.String) },
  CompletedSessionSwitch: { error: Schema.NullOr(Schema.String) },
  CompletedPaneJump: { ok: Schema.Boolean, report: Schema.Boolean },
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
    keys: Schema.Array(Schema.String),
    error: Schema.NullOr(Schema.String),
    warnings: Schema.Array(Schema.String),
  },

  // Modals
  SubmittedOpenModal: { result: OpenModalResult },
  CancelledOpenModal: {},
  RequestedOpenModalPrRefresh: { full: Schema.Boolean },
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
  CheckedMergeConfirmation: {
    token: Schema.Int,
    snapshot: Schema.NullOr(MergeSnapshot),
    error: Schema.NullOr(Schema.String),
  },
  CompletedMerge: {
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
