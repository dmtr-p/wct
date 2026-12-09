import { Schema } from "effect";
import { UiSchema } from "effect/ui";
import type { MergeSnapshot } from "../../services/pr-merge-service";
import type { TmuxClient } from "../../services/tmux";
import type { WorkspaceCloseResult } from "../../services/workspace-service";
import type { LifecyclePhase } from "../lifecycle";
import type { OpenModalResult } from "../modals/OpenModal";
import type { RepoInfo } from "../types";
import { opaque } from "./opaque";
import type {
  AgentObservation,
  ObservedClients,
  ObservedRepos,
  ObservedSessions,
  PrState,
} from "./services";

/** What a finished Workspace Operation still needs after its entry ends. */
export type LifecycleFollowUp =
  | {
      readonly type: "handoff";
      readonly sessionName: string;
      readonly target: {
        mainRepoPath: string;
        worktreePath: string;
        branch: string;
      };
      readonly wording: {
        readonly action: "open" | "start";
        readonly completed: "Opened" | "Started";
      };
    }
  | { readonly type: "close-blocked"; readonly result: WorkspaceCloseResult };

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
  ReceivedRepos: { observed: opaque<ObservedRepos>("ObservedRepos") },
  ReceivedSessions: { observed: opaque<ObservedSessions>("ObservedSessions") },
  ReceivedClients: { observed: opaque<ObservedClients>("ObservedClients") },
  SwitchedClient: {
    seq: Schema.Int,
    client: Schema.NullOr(opaque<TmuxClient>("TmuxClient")),
  },
  ChangedPrState: { state: opaque<PrState>("PrState") },
  ObservedAgents: { observation: opaque<AgentObservation>("AgentObservation") },
  AgedAgents: { now: Schema.Int },
  ExpiredActionError: { id: Schema.Int },

  // Workspace Operations
  ChangedLifecyclePhase: {
    key: Schema.String,
    phase: opaque<LifecyclePhase>("LifecyclePhase"),
  },
  MovedClientAway: { key: Schema.String },
  FinishedLifecycle: {
    key: Schema.String,
    messages: Schema.Array(Schema.String),
    validated: Schema.NullOr(opaque<RepoInfo[]>("Repos")),
    followUp: Schema.NullOr(opaque<LifecycleFollowUp>("LifecycleFollowUp")),
  },
  CompletedHandoff: { messages: Schema.Array(Schema.String) },
  CompletedSessionSwitch: { error: Schema.NullOr(Schema.String) },
  CompletedPaneJump: { ok: Schema.Boolean, report: Schema.Boolean },
  CompletedPaneZoom: {},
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
  SubmittedOpenModal: { result: opaque<OpenModalResult>("OpenModalResult") },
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
    snapshot: Schema.NullOr(opaque<MergeSnapshot>("MergeSnapshot")),
    error: Schema.NullOr(Schema.String),
  },
  CheckedMergeConfirmation: {
    token: Schema.Int,
    snapshot: Schema.NullOr(opaque<MergeSnapshot>("MergeSnapshot")),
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
