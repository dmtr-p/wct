import { Schema } from "effect";
import type { WorkspaceIdentityKey } from "../services/identities";
import { TmuxClient } from "../services/terminal-attachments";
import { TmuxSession } from "../services/tmux";
export type Mode =
  | { type: "Navigate" }
  | { type: "Search" }
  | { type: "Shortcuts" }
  | { type: "OpenModal" }
  | { type: "PrMenu" }
  | { type: "AddProjectModal" }
  | {
      type: "UpModal";
      worktreePath: string;
      workspaceKey: WorkspaceIdentityKey;
      repoPath: string;
      branch: string;
      project: string;
      profileNames: string[];
    }
  | { type: "Expanded"; workspaceKey: WorkspaceIdentityKey }
  | {
      type: "ConfirmKill";
      paneId: string;
      label: string;
      workspaceKey: WorkspaceIdentityKey;
    }
  | {
      type: "ConfirmAgentKill";
      itemId: string;
      paneId: string;
      generation: string;
      label: string;
    }
  | {
      type: "ConfirmDown";
      confirmation?: import("../services/workspace-target").WorkspaceConfirmation;
      sessionName: string;
      branch: string;
      worktreePath: string;
      workspaceKey: WorkspaceIdentityKey;
      repoPath: string;
      project: string;
    }
  | {
      type: "ConfirmClose";
      confirmation?: import("../services/workspace-target").WorkspaceConfirmation;
      agentItemId?: string;
      sessionName: string;
      branch: string;
      worktreePath: string;
      workspaceKey: WorkspaceIdentityKey;
      repoPath: string;
      project: string;
      changedFiles: number;
    }
  | {
      type: "ConfirmCloseForce";
      previousClose?: import("../services/workspace-service").WorkspaceCloseResult;
      agentItemId?: string;
      sessionName: string;
      branch: string;
      worktreePath: string;
      workspaceKey: WorkspaceIdentityKey;
      repoPath: string;
      project: string;
    }
  | {
      type: "ConfirmRemoveProject";
      repoPath: string;
      project: string;
    };

export const Mode = {
  Navigate: { type: "Navigate" } as Mode,
  Search: { type: "Search" } as Mode,
  Shortcuts: { type: "Shortcuts" } as Mode,
  OpenModal: { type: "OpenModal" } as Mode,
  PrMenu: { type: "PrMenu" } as Mode,
  AddProjectModal: { type: "AddProjectModal" } as Mode,
  UpModal: ({
    worktreePath,
    workspaceKey,
    repoPath,
    branch,
    project,
    profileNames,
  }: Omit<Extract<Mode, { type: "UpModal" }>, "type">): Mode => ({
    type: "UpModal",
    worktreePath,
    workspaceKey,
    repoPath,
    branch,
    project,
    profileNames,
  }),
  Expanded: (workspaceKey: WorkspaceIdentityKey): Mode => ({
    type: "Expanded",
    workspaceKey,
  }),
  ConfirmKill: (
    paneId: string,
    label: string,
    workspaceKey: WorkspaceIdentityKey,
  ): Mode => ({
    type: "ConfirmKill",
    paneId,
    label,
    workspaceKey,
  }),
  ConfirmAgentKill: (
    itemId: string,
    paneId: string,
    generation: string,
    label: string,
  ): Mode => ({ type: "ConfirmAgentKill", itemId, paneId, generation, label }),
  ConfirmDown: ({
    sessionName,
    branch,
    worktreePath,
    workspaceKey,
    repoPath,
    project,
  }: Omit<Extract<Mode, { type: "ConfirmDown" }>, "type">): Mode => ({
    type: "ConfirmDown",
    sessionName,
    branch,
    worktreePath,
    workspaceKey,
    repoPath,
    project,
  }),
  ConfirmClose: (
    sessionName: string,
    branch: string,
    worktreePath: string,
    workspaceKey: WorkspaceIdentityKey,
    repoPath: string,
    project: string,
    changedFiles: number,
    agentItemId?: string,
  ): Mode => ({
    type: "ConfirmClose",
    sessionName,
    branch,
    worktreePath,
    workspaceKey,
    repoPath,
    project,
    changedFiles,
    ...(agentItemId ? { agentItemId } : {}),
  }),
  ConfirmCloseForce: (
    sessionName: string,
    branch: string,
    worktreePath: string,
    workspaceKey: WorkspaceIdentityKey,
    repoPath: string,
    project: string,
    agentItemId?: string,
  ): Mode => ({
    type: "ConfirmCloseForce",
    ...(agentItemId ? { agentItemId } : {}),
    sessionName,
    branch,
    worktreePath,
    workspaceKey,
    repoPath,
    project,
  }),
  ConfirmRemoveProject: (repoPath: string, project: string): Mode => ({
    type: "ConfirmRemoveProject",
    repoPath,
    project,
  }),
};

export type TreeItem =
  | { type: "repo"; repoIndex: number }
  | { type: "worktree"; repoIndex: number; worktreeIndex: number }
  | DetailItem<
      "pr",
      {
        prKey: string;
        presentation: import("./pr-status").PrPresentation;
        pr: import("../services/pr-model").PrFacts;
        expanded: boolean;
      }
    >
  | DetailItem<"pr-title", { prKey: string }>
  | DetailItem<"pr-fact", { prKey: string; factKey: string }>
  | DetailItem<"candidate-group", { groupKey: string; expanded: boolean }>
  | DetailItem<
      "candidate",
      { groupKey: string; pr: import("../services/pr-model").PrFacts }
    >
  | DetailItem<"pane-header">
  | DetailItem<
      "pane",
      {
        paneId: string;
        zoomed?: boolean;
        active?: boolean;
        window: string;
        paneIndex: number;
        command: string;
        agent?: import("../services/agent-model").AgentObservation;
      }
    >;

export type DetailKind =
  | "pr"
  | "pr-title"
  | "pr-fact"
  | "candidate-group"
  | "candidate"
  | "pane-header"
  | "pane";

type DetailItem<
  TKind extends DetailKind,
  TMeta = undefined,
> = TMeta extends undefined
  ? {
      type: "detail";
      repoIndex: number;
      worktreeIndex: number;
      detailKind: TKind;
      label: string;
      activation?: DetailActivation;
    }
  : {
      type: "detail";
      repoIndex: number;
      worktreeIndex: number;
      detailKind: TKind;
      label: string;
      activation?: DetailActivation;
      meta: TMeta;
    };

export type { TmuxPaneInfo as PaneInfo } from "../services/tmux";

export type {
  RepoInfo,
  WorktreeInfo,
} from "../services/local-observation-service";

export const TmuxSessionInfo = Schema.Struct({
  ...TmuxSession.fields,
  windows: Schema.optional(Schema.Finite),
});
export type TmuxSessionInfo = typeof TmuxSessionInfo.Type;

export type TmuxSwitchResult = boolean | "inactive";

export const TmuxClientDiscovery = Schema.Union([
  Schema.Struct({ type: Schema.Literal("none") }),
  Schema.Struct({ type: Schema.Literal("single"), client: TmuxClient }),
  Schema.Struct({ type: Schema.Literal("multiple") }),
  Schema.Struct({ type: Schema.Literal("error") }),
]);
export type TmuxClientDiscovery = typeof TmuxClientDiscovery.Type;

/** Plain-data intent for activating a detail row; `update` turns it into a Command. */
export type DetailActivation =
  | { type: "open-pr"; repoPath: string; number: number; url?: string }
  | { type: "jump-pane"; paneId: string };
