import type { Command, Component } from "effect/ui";
import type {
  CancelAllWaits,
  CancelWait,
  CaptureConfirmation,
  DiscoverClients,
  FetchMergeSnapshot,
  HandOffSession,
  JumpToPane,
  KillPane,
  OpenPrInBrowser,
  RefreshPrs,
  RegisterProject,
  RemoveProject,
  RunWorkspaceOperation,
  ScanRepositories,
  ScanSessions,
  SubmitMerge,
  SwitchToSession,
  UpdatePrRepositories,
  WritePrAssociation,
  ZoomPane,
} from "../commands";
import type { AppMessage } from "../messages";
import type { AppModel } from "../model";

export type AppCommandServices =
  | CancelAllWaits
  | CancelWait
  | CaptureConfirmation
  | DiscoverClients
  | FetchMergeSnapshot
  | HandOffSession
  | JumpToPane
  | KillPane
  | OpenPrInBrowser
  | RefreshPrs
  | RegisterProject
  | RemoveProject
  | RunWorkspaceOperation
  | ScanRepositories
  | ScanSessions
  | SubmitMerge
  | SwitchToSession
  | UpdatePrRepositories
  | WritePrAssociation
  | ZoomPane;

export type AppCommand = Command.Command<
  AppMessage | Component.Noop,
  AppCommandServices
>;

/**
 * The next Model and the Commands to run, as Elm's `(model, Cmd msg)`. The
 * component turns it into a Step once, so handlers compose as plain functions.
 */
export interface Transition {
  readonly model: AppModel;
  readonly commands: readonly AppCommand[];
}

export type MessageTag = AppMessage["_tag"];

export type Handler<K extends MessageTag> = (
  model: AppModel,
  message: Extract<AppMessage, { readonly _tag: K }>,
) => Transition | AppModel;

/** One handler per message tag; modules each provide a slice. */
export type Handlers<K extends MessageTag = MessageTag> = {
  readonly [T in K]: Handler<T>;
};

export function to(model: AppModel, ...commands: AppCommand[]): Transition {
  return { model, commands };
}

export function andThen(
  transition: Transition,
  next: (model: AppModel) => Transition | AppModel,
): Transition {
  const result = next(transition.model);
  return "commands" in result
    ? {
        model: result.model,
        commands: [...transition.commands, ...result.commands],
      }
    : { model: result, commands: transition.commands };
}

/**
 * Accumulates a transition through imperative-style helpers, such as the
 * shared key handlers, without exposing mutation to `update`.
 */
export class TransitionBuilder {
  private current: Transition;
  constructor(model: AppModel) {
    this.current = to(model);
  }
  get model(): AppModel {
    return this.current.model;
  }
  apply(next: (model: AppModel) => Transition | AppModel): void {
    this.current = andThen(this.current, next);
  }
  build(): Transition {
    return this.current;
  }
}
