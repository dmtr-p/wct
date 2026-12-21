import { Schema } from "effect";
import type {
  RegistrationId,
  WorkspaceIdentityKey,
} from "../services/identities";
import { TmuxClient } from "../services/terminal-attachments";
import { TmuxSession } from "../services/tmux";
import type { WorkspaceCloseResult } from "../services/workspace-service";
import type { WorkspaceConfirmation } from "../services/workspace-target";

interface WorkspaceDialogTarget {
  worktreePath: string;
  workspaceKey: WorkspaceIdentityKey;
  repoPath: string;
  branch: string;
  isDetached?: boolean;
  project: string;
}

interface ShutdownDialogTarget extends WorkspaceDialogTarget {
  sessionName: string;
}

export interface AgentCloseAnchor {
  readonly id: string;
  /** Fallback position once shutdown removes the foreground agent. */
  readonly index: number;
}

export type Mode =
  | { type: "Navigate" }
  | { type: "Search" }
  | { type: "Shortcuts" }
  | { type: "OpenModal" }
  | { type: "PrMenu" }
  | { type: "AddProjectModal" }
  | (WorkspaceDialogTarget & { type: "UpModal"; profileNames: string[] })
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
  | (ShutdownDialogTarget & {
      type: "ConfirmDown";
      confirmation?: WorkspaceConfirmation;
    })
  | (ShutdownDialogTarget & {
      type: "ConfirmClose";
      confirmation?: WorkspaceConfirmation;
      agentAnchor?: AgentCloseAnchor;
      changedFiles: number;
    })
  | (ShutdownDialogTarget & {
      type: "ConfirmCloseForce";
      previousClose?: WorkspaceCloseResult;
      agentAnchor?: AgentCloseAnchor;
    })
  | {
      type: "ConfirmRemoveProject";
      registrationId: RegistrationId;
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
  Expanded: (workspaceKey: WorkspaceIdentityKey): Mode => ({
    type: "Expanded",
    workspaceKey,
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
  | DetailItem<
      "pr-fact",
      {
        prKey: string;
        factKey: string;
        tone?: import("./pr-status").PrTone;
        candidate?: import("../services/pr-model").PrFacts;
      }
    >
  | DetailItem<
      "candidate-group",
      { groupKey: string; expanded: boolean; linkOnly?: boolean }
    >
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
