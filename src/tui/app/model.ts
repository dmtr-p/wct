import type { AgentSnapshot } from "../../services/agent-service";
import { emptyAgentSnapshot } from "../../services/agent-service";
import type { WorkspaceIdentityKey } from "../../services/identities";
import type { TmuxClient, TmuxPaneInfo } from "../../services/tmux";
import type { MouseClickHistory } from "../input/mouse";
import type { LifecycleState } from "../lifecycle";
import type { MergeChoice, PrMenuState } from "../pr-actions";
import {
  initialTreeNavigationState,
  type TreeNavigationState,
} from "../tree-navigation";
import { Mode, type RepoInfo, type TmuxSessionInfo } from "../types";
import { opaque } from "./opaque";
import { emptyPrState, type PrState } from "./services";

export interface AgentNavigationState {
  /** Undefined allows initial selection once agents arrive; null keeps a lost
   * foreground generation deselected until the user selects a row. */
  readonly selection: string | null | undefined;
  readonly scrollOffset: number;
  readonly confirmationReturnOffset: number | null;
  /** Scroll follows the selection only when what it reveals changes, so
   * wheel scrolling can move away from the selected agent. */
  readonly revealKey: string;
}

export interface OpenModalContext {
  readonly instance: number;
  readonly base: string;
  readonly profileNames: string[];
  readonly project: string;
  readonly repoPath: string;
}

/** Where a dialog returns when it closes. Captured when it opens. */
export interface ReturnModes {
  readonly confirmDown: Mode;
  readonly agentKill: Mode;
  readonly confirmClose: Mode;
  readonly removeProject: Mode;
  readonly upModal: Mode;
  readonly search: Mode;
  readonly shortcuts: Mode;
  readonly modal: Mode;
  readonly prMenu: Mode;
}

export interface PrMenuModel {
  readonly state: PrMenuState;
  readonly selected: number;
  /** The merge route awaiting a fresh eligibility check. */
  readonly pendingChoice: MergeChoice | null;
  /** Results for an older request are dropped. */
  readonly token: number;
}

/** What a running Workspace Operation needs when its results arrive. */
export interface OperationContext {
  readonly confirm: Mode | null;
  readonly agentItemId?: string;
  /** The mode a close restored after moving the client. Compared by identity:
   * cancelling another dialog returns this same mode, so the user stayed put. */
  readonly restoredMode?: Mode;
}

export interface AppModel {
  readonly width: number;
  readonly height: number;
  readonly loading: boolean;

  readonly repos: RepoInfo[];
  readonly reposSeq: number;
  readonly sessions: TmuxSessionInfo[];
  readonly panes: ReadonlyMap<string, TmuxPaneInfo[]>;
  readonly sessionsSeq: number;
  readonly client: TmuxClient | null;
  readonly clientSeq: number;
  readonly tmuxError: string | null;
  readonly pr: PrState;
  readonly agents: AgentSnapshot;
  readonly agentsObservedAt: number;

  readonly mode: Mode;
  /** Bumped on every mode change so async results can tell whether the user
   * moved on since they were issued. */
  readonly modeId: number;
  readonly returnModes: ReturnModes;
  readonly agentsView: boolean;
  readonly nav: TreeNavigationState;
  readonly agentNav: AgentNavigationState;
  readonly expandedWorkspaceKeys: Set<WorkspaceIdentityKey>;
  readonly expandedPrKeys: Set<string>;
  readonly searchQuery: string;
  readonly hoveredItem: number | null;
  readonly hoveredAgent: number | null;
  readonly hoveredHeader: "toggle" | "add" | null;
  readonly lastClick: MouseClickHistory | null;
  readonly actionError: {
    readonly id: number;
    readonly message: string;
  } | null;
  readonly prOutcome: string | null;
  readonly prMenu: PrMenuModel | null;
  readonly openModal: OpenModalContext | null;

  readonly lifecycle: LifecycleState;
  readonly operations: Map<string, OperationContext>;
  /** The submitted confirmation whose action still owns the dialog. */
  readonly confirmPending: Mode | null;
  readonly paneKillAttempt: number;
  /** Direct tmux actions, association writes, merges, handoffs, and project
   * changes in flight. Lifecycle entries are counted separately. */
  readonly work: number;
  readonly quitting: boolean;
  readonly quitIssued: boolean;
  /** Messages for stderr after the terminal is restored. */
  readonly reports: string[];
  readonly nextId: number;
}

export const AppModelSchema = opaque<AppModel>("WctTuiModel");

export function initialModel(width: number, height: number): AppModel {
  const navigate = Mode.Navigate;
  return {
    width,
    height,
    loading: true,
    repos: [],
    reposSeq: 0,
    sessions: [],
    panes: new Map(),
    sessionsSeq: 0,
    client: null,
    clientSeq: 0,
    tmuxError: null,
    pr: emptyPrState(),
    agents: emptyAgentSnapshot(),
    agentsObservedAt: 0,
    mode: navigate,
    modeId: 0,
    returnModes: {
      confirmDown: navigate,
      agentKill: navigate,
      confirmClose: navigate,
      removeProject: navigate,
      upModal: navigate,
      search: navigate,
      shortcuts: navigate,
      modal: navigate,
      prMenu: navigate,
    },
    agentsView: false,
    nav: initialTreeNavigationState(),
    agentNav: {
      selection: undefined,
      scrollOffset: 0,
      confirmationReturnOffset: null,
      revealKey: "",
    },
    expandedWorkspaceKeys: new Set(),
    expandedPrKeys: new Set(),
    searchQuery: "",
    hoveredItem: null,
    hoveredAgent: null,
    hoveredHeader: null,
    lastClick: null,
    actionError: null,
    prOutcome: null,
    prMenu: null,
    openModal: null,
    lifecycle: new Map(),
    operations: new Map(),
    confirmPending: null,
    paneKillAttempt: 0,
    work: 0,
    quitting: false,
    quitIssued: false,
    reports: [],
    nextId: 1,
  };
}

/** Change mode and give the new mode a fresh identity. */
export function withMode(model: AppModel, mode: Mode): AppModel {
  return { ...model, mode, modeId: model.modeId + 1 };
}

export function withReturnMode(
  model: AppModel,
  slot: keyof ReturnModes,
  mode: Mode,
): AppModel {
  return { ...model, returnModes: { ...model.returnModes, [slot]: mode } };
}

/**
 * Show an action failure, or report it after exit while the presentation is
 * draining.
 */
export function withError(model: AppModel, message: string): AppModel {
  if (!message) return model;
  if (model.quitting) return withReport(model, message);
  return {
    ...model,
    actionError: { id: model.nextId, message },
    nextId: model.nextId + 1,
  };
}

export function clearError(model: AppModel): AppModel {
  return model.actionError ? { ...model, actionError: null } : model;
}

export function withReport(model: AppModel, message: string): AppModel {
  return { ...model, reports: [...model.reports, message] };
}

export function beginWork(model: AppModel): AppModel {
  return { ...model, work: model.work + 1 };
}

export function endWork(model: AppModel): AppModel {
  return { ...model, work: Math.max(0, model.work - 1) };
}
