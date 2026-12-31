import { basename } from "node:path";
import type {
  AgentObservation,
  AgentState,
} from "../../../src/services/agent-model";
import { RegistrationId } from "../../../src/services/identities";
import type { PrFacts } from "../../../src/services/pr-model";
import {
  formatSessionName,
  workspaceSessionTarget,
} from "../../../src/services/session-identity";
import type { TmuxPaneInfo } from "../../../src/services/tmux";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import {
  type LifecycleEntry,
  workspaceIdentityKey,
} from "../../../src/tui/lifecycle";
import type { RepoInfo } from "../../../src/tui/types";
import { verifiedSession } from "../../helpers/session-projections";
import { tmuxClient } from "../../helpers/tmux-client";
import { loaded, send } from "./fixtures";

export const ROOT = "/tmp/wct-agents-test";

export function project(name: string, paths?: readonly string[]): RepoInfo {
  const repoPath = `${ROOT}/${name}`;
  return {
    id: RegistrationId(name),
    project: name,
    repoPath,
    profileNames: [],
    worktrees: (paths ?? [`${repoPath}/${name}-branch`]).map((path) => ({
      branch: paths ? "(detached)" : basename(path),
      isDetached: Boolean(paths),
      path,
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    })),
  };
}

export function observation(
  paneId: string,
  state: AgentState = "working",
  generation = `generation-${paneId}`,
): AgentObservation {
  return {
    agent: paneId === "%2" ? "codex" : "claude",
    generation,
    state,
    freshness: "fresh",
    reason: "test",
    observedAt: 0,
  };
}

export function pane(paneId: string, title: string): TmuxPaneInfo {
  return {
    paneId,
    paneIndex: Number(paneId.slice(1)) || 0,
    command: paneId === "%2" ? "codex" : "claude",
    window: "agent-window",
    title,
    zoomed: false,
    active: true,
  };
}

/** Agents keyed by the live session names of `basename(worktree path)`. */
export interface AgentFixture {
  readonly repos: RepoInfo[];
  readonly panes: Record<string, TmuxPaneInfo[]>;
  readonly observations: Map<string, AgentObservation>;
  readonly memberships: Record<string, string[]>;
}

export function defaultFixture(): AgentFixture {
  return {
    repos: ["alpha", "beta", "empty"].map((name) => project(name)),
    panes: {
      "alpha-branch": [
        pane("%1", "Add agents view toggle | wct"),
        pane("%2", "Fix navigation"),
      ],
      "beta-branch": [pane("%3", "Review changes")],
    },
    observations: new Map([
      ["%1", observation("%1", "blocked")],
      ["%2", observation("%2", "idle")],
      ["%3", observation("%3", "working")],
    ]),
    memberships: { "alpha-branch": ["%1", "%2"], "beta-branch": ["%3"] },
  };
}

export function withAgentPr(model: AppModel, pr: PrFacts): AppModel {
  const key = workspaceIdentityKey(`${ROOT}/beta`, "beta-branch");
  return {
    ...model,
    pr: {
      ...model.pr,
      associations: new Map([
        [
          key,
          {
            pr,
            candidates: [],
            newerOpenPr: null,
            fetchedAt: 1,
            lastError: null,
          },
        ],
      ]),
    },
  };
}

export function agentSnapshot(fixture: AgentFixture) {
  return {
    observations: fixture.observations,
    memberships: new Map(
      Object.entries(fixture.memberships).map(([name, ids]) => [
        name,
        new Set(ids),
      ]),
    ),
  };
}

function sessionsFor(fixture: AgentFixture) {
  const names = new Set([
    ...Object.keys(fixture.panes),
    ...Object.keys(fixture.memberships),
  ]);
  return fixture.repos.flatMap((repo) =>
    repo.worktrees.flatMap((worktree) => {
      const target = workspaceSessionTarget(repo.repoPath, worktree);
      return names.has(formatSessionName(basename(worktree.path)))
        ? [verifiedSession(target)]
        : [];
    }),
  );
}

export const CLIENT = tmuxClient("sidebar", "/dev/tty-test");

export function agentModel(
  fixture: AgentFixture = defaultFixture(),
  options: { width?: number; height?: number; client?: boolean } = {},
): AppModel {
  const model = loaded(fixture.repos, {
    sessions: sessionsFor(fixture),
    panes: new Map(Object.entries(fixture.panes)),
    sessionsSeq: 1,
    agents: agentSnapshot(fixture),
    client: options.client === false ? null : CLIENT,
    clientSeq: 1,
  });
  return send(
    model,
    AppMessage.ResizedTerminal({
      width: options.width ?? 80,
      height: options.height ?? 24,
    }),
  ).model;
}

let observedAt = 0;
/** A new agent observation, as the observer publishes about once a second. */
export function observed(fixture: AgentFixture): AppMessage {
  observedAt += 1;
  return AppMessage.ObservedAgents({
    observation: { snapshot: agentSnapshot(fixture), now: observedAt },
  });
}

let reposSeq = 10;
export function receivedRepos(repos: RepoInfo[]): AppMessage {
  reposSeq += 1;
  return AppMessage.ReceivedRepos({ observed: { seq: reposSeq, repos } });
}

let sessionsSeq = 10;
export function receivedSessions(fixture: AgentFixture): AppMessage {
  sessionsSeq += 1;
  return AppMessage.ReceivedSessions({
    observed: {
      seq: sessionsSeq,
      sessions: sessionsFor(fixture),
      panes: new Map(Object.entries(fixture.panes)),
      failed: false,
    },
  });
}

export function waitingEntries(
  repoPath: string,
  count: number,
): Map<ReturnType<typeof workspaceIdentityKey>, LifecycleEntry> {
  const lifecycle = new Map<
    ReturnType<typeof workspaceIdentityKey>,
    LifecycleEntry
  >();
  for (let i = 0; i < count; i++) {
    const branch = `waiting-${i}`;
    lifecycle.set(workspaceIdentityKey(repoPath, branch), {
      repoPath,
      project: "alpha",
      branch,
      operation: "open",
      phase: { _tag: "Waiting", mainRepoPath: repoPath, branch },
    });
  }
  return lifecycle;
}

/** The selected agent's pane, or undefined when nothing is selected. */
export function selectedPane(model: AppModel): string | undefined {
  const view = derive(model).agentView;
  return view.items[view.selectedIndex]?.paneId;
}

export function agentIndex(model: AppModel, paneId: string, nth = 0): number {
  const view = derive(model).agentView;
  const matches = view.items.flatMap((item, index) =>
    item.paneId === paneId ? [index] : [],
  );
  const index = matches[nth];
  if (index === undefined) throw new Error(`No agent ${paneId}`);
  return index;
}
