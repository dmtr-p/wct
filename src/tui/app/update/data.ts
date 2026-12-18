import { AGENT_SPINNER } from "../../agent-view";
import { reconcileExpandedWorkspaceKeys } from "../../tree-helpers";
import {
  DiscoverClients,
  RefreshPrs,
  ScanRepositories,
  ScanSessions,
  UpdatePrRepositories,
} from "../commands";
import type { AppModel } from "../model";
import { prStateForRepositories } from "../pr-hydration";
import type {
  AgentObservation,
  ObservedClients,
  ObservedRepos,
  ObservedSessions,
} from "../services";
import { type Handlers, to, type Transition } from "./transition";

const NO_CLIENT = "No tmux client found — start tmux in the other pane";

function refreshAll(model: AppModel): Transition {
  return to(
    model,
    ScanRepositories.make(),
    ScanSessions.make(),
    DiscoverClients.make(),
  );
}

/**
 * A newer published scan wins; repository failures keep the previous tree.
 */
function receivedRepos(model: AppModel, observed: ObservedRepos): Transition {
  if (observed.seq < model.reposSeq || observed.repos === null)
    return to({ ...model, loading: false });
  const repos = observed.repos;
  return to(
    {
      ...model,
      loading: false,
      repos,
      pr: prStateForRepositories(model.pr, repos),
      reposSeq: observed.seq,
      expandedWorkspaceKeys: reconcileExpandedWorkspaceKeys(
        model.expandedWorkspaceKeys,
        repos,
      ),
    },
    UpdatePrRepositories.make({ repos }),
  );
}

/** Failed session discovery clears the session and pane snapshot. */
function receivedSessions(
  model: AppModel,
  observed: ObservedSessions,
): AppModel {
  if (observed.seq < model.sessionsSeq) return model;
  return {
    ...model,
    sessions: observed.sessions,
    panes: observed.panes,
    sessionsSeq: observed.seq,
  };
}

function receivedClients(model: AppModel, observed: ObservedClients): AppModel {
  if (observed.seq < model.clientSeq) return model;
  const next = { ...model, clientSeq: observed.seq };
  switch (observed.discovery.type) {
    case "none":
    case "error":
      return { ...next, client: null, tmuxError: NO_CLIENT };
    case "single":
      return { ...next, client: observed.discovery.client, tmuxError: null };
    case "multiple":
      return { ...next, client: null, tmuxError: null };
  }
}

export const dataHandlers = {
  AdvancedAgentSpinner: (model) => ({
    ...model,
    agentSpinnerFrame: (model.agentSpinnerFrame + 1) % AGENT_SPINNER.length,
  }),
  ResizedTerminal: (model, { width, height }) => ({ ...model, width, height }),
  RequestedRefresh: (model) => refreshAll(model),
  RequestedPrPoll: (model) => to(model, RefreshPrs.make({ kind: "poll" })),
  ReceivedRepos: (model, { observed }) => receivedRepos(model, observed),
  ReceivedSessions: (model, { observed }) => receivedSessions(model, observed),
  ReceivedClients: (model, { observed }) => receivedClients(model, observed),
  // A successful switch or detach supersedes pending client observations.
  SwitchedClient: (model, { seq, client }) =>
    seq < model.clientSeq
      ? model
      : { ...model, client, clientSeq: seq, tmuxError: null },
  ChangedPrState: (model, { state }) => ({
    ...model,
    pr: prStateForRepositories(state, model.repos),
  }),
  ObservedAgents: (model, { observation }) =>
    observedAgents(model, observation),
  // Re-present the last snapshot when an observation outlives freshness.
  AgedAgents: (model, { now }) =>
    now > model.agentsObservedAt ? { ...model, agentsObservedAt: now } : model,
  ExpiredActionError: (model, { id }) =>
    model.actionError?.id === id ? { ...model, actionError: null } : model,
} satisfies Partial<Handlers>;

function observedAgents(
  model: AppModel,
  observation: AgentObservation,
): AppModel {
  return {
    ...model,
    agents: observation.snapshot,
    agentsObservedAt: observation.now,
  };
}
