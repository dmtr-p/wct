import { describe, expect, test } from "vitest";
import {
  classifyAgent,
  reconcileAgent,
} from "../../../src/services/agent-model";
import {
  type WorkspaceIdentityKey,
  worktreeIdentityKey,
} from "../../../src/services/identities";
import {
  workspaceSessionName,
  type WorkspaceSessionTarget,
} from "../../../src/services/session-identity";
import type { WorkspaceCloseResult } from "../../../src/services/workspace-service";
import { agentPrLabel, buildAgentList } from "../../../src/tui/agent-view";
import { workspaceAgentSummaries } from "../../../src/tui/agents";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import type { OperationRequest } from "../../../src/tui/app/operations";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
import { buildTreeItems, buildTreeRows } from "../../../src/tui/tree-helpers";
import { prFacts } from "../../helpers/pr";
import {
  type AgentFixture,
  agentIndex,
  agentModel,
  defaultFixture,
  observation,
  observed,
  pane,
  project,
  receivedRepos,
  receivedSessions,
  ROOT,
  selectedPane,
  waitingEntries,
  withAgentPr,
} from "./agents-fixtures";
import { commandArgs, commandNames, key, rested, send } from "./fixtures";

const RUN = "wct/tui/RunWorkspaceOperation";
const JUMP = "wct/tui/JumpToPane";
const KILL = "wct/tui/KillPane";
const ALPHA = `${ROOT}/alpha`;
const BETA = `${ROOT}/beta`;

function agents(model = agentModel()): AppModel {
  return send(model, key("g")).model;
}

function jumpTarget(transition: ReturnType<typeof send>) {
  return commandArgs<{ paneId: string }>(transition, JUMP).paneId;
}

function completedJump(jump: ReturnType<typeof send>, ok: boolean) {
  const { agentTarget } = commandArgs<{ agentTarget: WorkspaceSessionTarget }>(
    jump,
    JUMP,
  );
  return AppMessage.CompletedPaneJump({
    outcome: ok ? "switched" : "failed",
    agentTarget,
  });
}

function agentClick(model: AppModel, paneId: string, at: number) {
  const item = derive(model).agentView.items[agentIndex(model, paneId)];
  if (!item) throw new Error(`missing agent ${paneId}`);
  return AppMessage.ClickedAgentRow({ itemId: item.id, at });
}

function confirmationRows(model: AppModel) {
  const { rows } = derive(model).agentView;
  return rows.flatMap((row, index) =>
    row.kind === "confirmation" ? [index] : [],
  );
}

function statusRow(model: AppModel, itemIndex: number) {
  return derive(model).agentView.rows.findIndex(
    (row) =>
      row.kind === "agent" &&
      row.itemIndex === itemIndex &&
      row.part === "status",
  );
}

/** A fixture with `paneId` gone or running a new foreground generation. */
function changed(
  fixture: AgentFixture,
  paneId: string,
  change: "exits" | "is replaced",
): AgentFixture {
  const observations = new Map(fixture.observations);
  if (change === "exits") observations.delete(paneId);
  else observations.set(paneId, observation(paneId, "working", "replacement"));
  return { ...fixture, observations };
}

function closeResult(
  path: string,
  status: WorkspaceCloseResult["status"],
): WorkspaceCloseResult {
  return {
    operation: "close",
    worktreePath: path,
    sessionName: path.split("/").at(-1) ?? "",
    existed: true,
    status,
    attempts: {
      down: { attempted: false, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
      remove: {
        attempted: true,
        ok: true,
        value: {
          _tag: status === "removed" ? "Removed" : "BlockedByChanges",
          path,
        },
      },
    },
    warnings: [],
  };
}

function onlyLifecycleKey(model: AppModel): WorkspaceIdentityKey {
  const [entry] = model.lifecycle.keys();
  if (!entry) throw new Error("no lifecycle entry");
  return entry;
}

/** Twelve agents in one Workspace, for viewport tests. */
function manyAgents(): AgentFixture {
  const ids = Array.from({ length: 12 }, (_, i) => `%${i}`);
  return {
    repos: [project("alpha")],
    panes: { "alpha-branch": ids.map((id, i) => pane(id, `Task ${i}`)) },
    observations: new Map(ids.map((id) => [id, observation(id)])),
    memberships: { "alpha-branch": ids },
  };
}

describe("agents view navigation", () => {
  test("keeps pane order within a branch across all agent states", () => {
    const fixture = manyAgents();
    fixture.observations.set("%1", observation("%1", "unknown"));
    fixture.observations.set("%2", observation("%2", "idle"));
    fixture.observations.set("%3", observation("%3", "blocked"));

    const { items, rows } = derive(agents(agentModel(fixture))).agentView;
    expect(rows).toHaveLength(25);
    expect(rows[0]?.kind).toBe("workspace");
    expect(rows.slice(1).every((row) => row.kind === "agent")).toBe(true);
    expect(items.slice(0, 4).map((item) => item.state)).toEqual([
      "working",
      "unknown",
      "idle",
      "blocked",
    ]);
  });

  test("a blocked agent in a later project leaves earlier groups in place", () => {
    const fixture = defaultFixture();
    fixture.observations.set("%1", observation("%1", "working"));
    fixture.observations.set("%2", observation("%2", "working"));
    fixture.observations.set("%3", observation("%3", "blocked"));
    const { items, rows } = derive(agents(agentModel(fixture))).agentView;
    expect(items.map((item) => item.paneId)).toEqual(["%1", "%2", "%3"]);
    expect(rows[0]).toMatchObject({
      kind: "workspace",
      workspace: { project: "alpha" },
    });
    expect(rows[5]).toMatchObject({
      kind: "workspace",
      workspace: { project: "beta" },
    });
  });

  test("jumps to the selected pane under a shared header and ignores Worktree actions", () => {
    const view = agents();
    expect(view.agentsView).toBe(true);
    const derived = derive(view).agentView;
    expect(derived.items.map((item) => item.paneId)).toEqual([
      "%1",
      "%2",
      "%3",
    ]);
    expect(derived.items.map((item) => item.project)).toEqual([
      "alpha",
      "alpha",
      "beta",
    ]);
    expect(derived.rows).toHaveLength(8);
    expect(selectedPane(view)).toBe("%1");

    expect(jumpTarget(send(view, key("enter")))).toBe("%1");
    const second = send(view, key("down"));
    expect(jumpTarget(send(second.model, key("space")))).toBe("%2");

    for (const name of ["d", "u", "o", "backspace", "s", "p"]) {
      const ignored = send(second.model, key(name));
      expect(ignored.commands).toEqual([]);
      expect(ignored.model.mode.type).toBe("Navigate");
    }
  });

  test("status changes leave agents, selection, and confirmation on the same rows", () => {
    const fixture = defaultFixture();
    const confirming = send(agents(), key("down"), key("x")).model;
    fixture.observations.set("%1", observation("%1", "working"));
    fixture.observations.set("%3", observation("%3", "blocked"));
    const refreshed = send(confirming, observed(fixture)).model;
    const view = derive(refreshed).agentView;
    expect(view.items.map((item) => [item.paneId, item.state])).toEqual([
      ["%1", "working"],
      ["%2", "idle"],
      ["%3", "blocked"],
    ]);
    expect(selectedPane(refreshed)).toBe("%2");
    expect(confirmationRows(refreshed)).toEqual(confirmationRows(confirming));
  });

  test("PR clicks open only the associated PR and leave the pane selection alone", () => {
    const pr = prFacts({ number: 128 });
    const view = withAgentPr(agents(), pr);
    const click = AppMessage.ClickedAgentPr({
      workspaceKey: workspaceIdentityKey(BETA, "beta-branch"),
      prKey: "owner/repo#128",
    });
    const opened = send(view, click);
    expect(selectedPane(opened.model)).toBe("%1");
    expect(commandNames(opened)).toEqual(["wct/tui/OpenPrInBrowser"]);
    expect(commandArgs(opened, "wct/tui/OpenPrInBrowser")).toEqual({
      repoPath: BETA,
      number: 128,
      url: pr.url,
    });
    expect(send(view, key("x"), click).commands).toEqual([]);
    expect(
      send(withAgentPr(view, prFacts({ number: 129 })), click).commands,
    ).toEqual([]);
  });

  test("Home, End, and page keys move the agent selection", () => {
    const view = agents();
    expect(selectedPane(send(view, key("end")).model)).toBe("%3");
    expect(selectedPane(send(view, key("end"), key("home")).model)).toBe("%1");
    expect(selectedPane(send(view, key("j")).model)).toBe("%2");
    expect(selectedPane(send(view, key("j"), key("k")).model)).toBe("%1");
    expect(selectedPane(send(view, key("pagedown")).model)).toBe("%3");
  });

  test("reports a missing tmux client when jumping", () => {
    const view = agents(agentModel(defaultFixture(), { client: false }));
    const jumped = send(view, key("enter"));
    expect(jumped.commands).toEqual([]);
    expect(jumped.model.actionError?.message).toBe("No tmux client selected");
  });

  test("a failed jump reports the error and ends the tracked work", () => {
    const jump = send(agents(), key("enter"));
    expect(jump.model.work).toBe(1);
    const failed = send(jump.model, completedJump(jump, false)).model;
    expect(failed.work).toBe(0);
    expect(failed.actionError?.message).toBe("Could not switch to agent pane");
  });

  test("selection follows its pane across refreshes and empty projects disappear", () => {
    const fixture = defaultFixture();
    const selected = send(agents(), key("down")).model;
    expect(selectedPane(selected)).toBe("%2");

    const refreshed: AgentFixture = {
      ...fixture,
      panes: { "alpha-branch": [pane("%2", "Renamed task")] },
      observations: new Map([
        ["%2", { ...observation("%2", "unknown"), freshness: "unavailable" }],
        ["%3", observation("%3", "idle")],
      ]),
    };
    const next = send(
      selected,
      receivedSessions(refreshed),
      observed(refreshed),
    ).model;
    const view = derive(next).agentView;
    expect(view.items[view.selectedIndex]).toMatchObject({
      paneId: "%2",
      title: "Renamed task",
    });
    expect(jumpTarget(send(next, key("enter")))).toBe("%2");

    const empty = { ...fixture, observations: new Map() };
    const gone = send(next, observed(empty)).model;
    expect(derive(gone).agentView.rows).toEqual([]);
    expect(send(gone, key("enter")).commands).toEqual([]);
  });

  test.each(["exits", "is replaced"] as const)(
    "clears the selection when the selected agent %s until a row is selected again",
    (change) => {
      const fixture = defaultFixture();
      const selected = send(agents(), key("down")).model;
      const lost = send(
        selected,
        observed(changed(fixture, "%2", change)),
      ).model;
      expect(lost.agentNav.selection).toBeNull();
      expect(derive(lost).agentView.selectedIndex).toBe(-1);
      for (const name of ["enter", "space", "x", "c"]) {
        const ignored = send(lost, key(name));
        expect(ignored.commands).toEqual([]);
        expect(ignored.model.mode.type).toBe("Navigate");
      }
      const later = send(lost, observed(changed(fixture, "%2", change))).model;
      expect(derive(later).agentView.selectedIndex).toBe(-1);

      const reselected = send(later, key("down")).model;
      expect(selectedPane(reselected)).toBe("%1");

      const target = change === "exits" ? "%3" : "%2";
      const clicked = send(
        reselected,
        agentClick(reselected, target, 1_000),
        key("x"),
      ).model;
      expect(clicked.mode).toMatchObject({
        type: "ConfirmAgentKill",
        paneId: target,
      });
    },
  );

  test("selects the first arrival but keeps a cleared selection empty when agents return", () => {
    const fixture = defaultFixture();
    const empty = { ...fixture, observations: new Map() };
    const start = agents(agentModel(empty));
    expect(derive(start).agentView.selectedIndex).toBe(-1);

    const arrived = send(start, observed(fixture)).model;
    expect(selectedPane(arrived)).toBe("%1");

    const returned = send(arrived, observed(empty), observed(fixture)).model;
    expect(derive(returned).agentView.selectedIndex).toBe(-1);
    for (const name of ["enter", "space", "x", "c"])
      expect(send(returned, key(name)).commands).toEqual([]);
  });
});

describe("agent PR menu", () => {
  const pr = prFacts({ number: 128, headRefName: "beta-branch" });
  const FETCH = "wct/tui/FetchMergeSnapshot";

  function menuFor(model: AppModel) {
    return send(model, key("end"), key("p"));
  }

  function review(opened: ReturnType<typeof menuFor>) {
    const reviewing = send(
      opened.model,
      AppMessage.LoadedMergeSnapshot({
        token: commandArgs<{ token: number }>(opened, FETCH).token,
        snapshot: {
          pr,
          queueRequired: false,
          methods: ["SQUASH"],
          configurationError: null,
        },
        error: null,
      }),
      key("enter"),
    ).model;
    return rested(reviewing);
  }

  /** Rows directly above and below the dialog. */
  function around(model: AppModel) {
    const { rows } = derive(model).agentView;
    const dialog = confirmationRows(model);
    return [rows[(dialog[0] ?? 0) - 1], rows[(dialog.at(-1) ?? 0) + 1]];
  }

  test("p opens the selected agent's PR actions under its Workspace header", () => {
    const view = withAgentPr(agents(), pr);
    const opened = menuFor(view);
    expect(commandNames(opened)).toEqual([FETCH]);
    expect(opened.model.mode.type).toBe("PrMenu");
    expect(opened.model.prMenu?.state.target).toMatchObject({
      kind: "pr",
      repoPath: BETA,
      branch: "beta-branch",
      pr: { number: 128 },
    });
    expect(around(opened.model)).toMatchObject([
      { kind: "workspace", workspace: { branch: "beta-branch" } },
      { kind: "agent", part: "title" },
    ]);
    const closed = send(opened.model, key("escape")).model;
    expect(closed.mode.type).toBe("Navigate");
    expect(closed.prMenu).toBeNull();
    expect(selectedPane(closed)).toBe("%3");
    expect(confirmationRows(closed)).toEqual([]);
  });

  test("scrolling cannot bypass the merge double-click guard", () => {
    const confirming = review(menuFor(withAgentPr(agents(), pr)));
    const actions = send(confirming, key("escape")).model;
    const index = actions.prMenu?.selected ?? -1;
    const scrolled = send(
      actions,
      AppMessage.ClickedPrMenuOption({ index }),
      AppMessage.ScrolledAgents({ delta: 1 }),
    ).model;
    const confirm = AppMessage.ClickedPrMenuAction({ target: "confirm" });
    expect(commandNames(send(scrolled, confirm))).toEqual([]);
    expect(commandNames(send(rested(scrolled), confirm))).toEqual([
      "wct/tui/SubmitMerge",
    ]);
  });

  test("merges from the menu and reports the outcome", () => {
    const confirming = review(menuFor(withAgentPr(agents(), pr)));
    expect(confirming.prMenu?.state.screen).toBe("confirm");
    const submitted = send(confirming, key("enter"));
    const { token } = commandArgs<{ token: number }>(
      submitted,
      "wct/tui/SubmitMerge",
    );
    const done = send(
      submitted.model,
      AppMessage.CompletedMerge({
        token,
        repoPath: BETA,
        outcome: "PR #128 merged",
        error: null,
      }),
    ).model;
    expect(done.agentsView).toBe(true);
    expect(done.prMenu).toBeNull();
    expect(done.prOutcome).toBe("PR #128 merged");
  });

  test("unlinked candidates can be chosen from the Agents view", () => {
    const linked = withAgentPr(agents(), pr);
    const associations = new Map(
      [...linked.pr.associations].map(([id, entry]) => [
        id,
        { ...entry, pr: null, candidates: [pr] },
      ]),
    );
    const opened = menuFor({ ...linked, pr: { ...linked.pr, associations } });
    expect(opened.commands).toEqual([]);
    expect(opened.model.prMenu?.state.target.kind).toBe("group");
    expect(
      commandArgs(
        send(rested(send(opened.model, key("enter")).model), key("enter")),
        "wct/tui/WritePrAssociation",
      ),
    ).toMatchObject({
      write: { type: "set", repoPath: BETA, branch: "beta-branch", pr },
    });
  });

  test("the menu keeps its header after the agent exits", () => {
    const opened = menuFor(withAgentPr(agents(), pr)).model;
    const exited = send(
      opened,
      observed(changed(defaultFixture(), "%3", "exits")),
    ).model;
    expect(exited.mode.type).toBe("PrMenu");
    expect(around(exited)[0]).toMatchObject({
      kind: "workspace",
      workspace: { branch: "beta-branch", pr: { number: 128 } },
    });
    const closed = send(exited, key("escape")).model;
    expect(
      derive(closed).agentView.rows.some(
        (row) =>
          row.kind === "workspace" && row.workspace.branch === "beta-branch",
      ),
    ).toBe(false);
  });

  test("a retained header shows current PR facts", () => {
    const opened = menuFor(withAgentPr(agents(), pr)).model;
    const exited = send(
      opened,
      observed(changed(defaultFixture(), "%3", "exits")),
    ).model;
    const merged = withAgentPr(exited, { ...pr, state: "MERGED" });
    expect(around(merged)[0]).toMatchObject({
      workspace: { pr: { state: "MERGED" } },
    });
  });

  test("a retained header drops a PR that Refresh finds unlinked", () => {
    const linked = withAgentPr(agents(), pr);
    const opened = menuFor(linked).model;
    const exited = send(
      opened,
      observed(changed(defaultFixture(), "%3", "exits")),
      key("down"),
      key("down"),
      key("enter"),
    ).model;
    expect(exited.prMenu?.state).toMatchObject({ refreshing: true });
    expect(around(exited)[0]).toMatchObject({ workspace: { pr } });
    const unlinked = send(
      exited,
      AppMessage.CompletedPrMenuRefresh({
        token: exited.prMenu?.token ?? -1,
        state: { ...linked.pr, associations: new Map() },
      }),
    ).model;
    expect(around(unlinked)[0]).toMatchObject({ kind: "workspace" });
    expect(around(unlinked)[0]).not.toHaveProperty("workspace.pr");
  });

  test("closing returns to an independently scrolled list", () => {
    const base = agentModel(manyAgents(), { height: 12 });
    const associations = new Map([
      [
        workspaceIdentityKey(ALPHA, "alpha-branch"),
        {
          pr,
          candidates: [],
          newerOpenPr: null,
          fetchedAt: 1,
          lastError: null,
        },
      ],
    ]);
    const scrolled = send(
      agents({ ...base, pr: { ...base.pr, associations } }),
      AppMessage.ScrolledAgents({ delta: 8 }),
    ).model;
    expect(scrolled.agentNav.scrollOffset).toBe(8);
    const opened = send(scrolled, key("p")).model;
    expect(opened.agentNav.scrollOffset).toBe(0);
    const closed = send(opened, key("escape")).model;
    expect(closed.agentNav.scrollOffset).toBe(8);
    expect(selectedPane(closed)).toBe("%0");
  });

  test("a removed checkout closes the menu unless a merge is in flight", () => {
    const confirming = review(menuFor(withAgentPr(agents(), pr)));
    const remaining = receivedRepos([project("alpha")]);
    expect(send(confirming, remaining).model.prMenu).toBeNull();
    const submitting = send(confirming, key("enter"), remaining).model;
    expect(submitting.prMenu?.state.screen).toBe("submitting");
    expect(confirmationRows(submitting).length).toBeGreaterThan(0);
  });
});

describe("agent pane kill", () => {
  test("x confirms below the agent; cancel keeps the selection and confirm kills it", () => {
    const selected = send(agents(), key("down")).model;
    const confirming = send(selected, key("x")).model;
    expect(confirming.mode).toMatchObject({
      type: "ConfirmAgentKill",
      paneId: "%2",
      generation: "generation-%2",
      label: "alpha-branch · Fix navigation",
    });
    const rows = confirmationRows(confirming);
    expect(rows[0]).toBe(statusRow(confirming, 1) + 1);
    const betaRow = derive(confirming).agentView.rows.findIndex(
      (row) => row.kind === "agent" && row.itemIndex === 2,
    );
    expect(betaRow).toBeGreaterThan(rows.at(-1) ?? Infinity);

    // The dialog keeps the view and the selection.
    const ignored = send(confirming, key("g"), key("down"), key("space"));
    expect(ignored.commands).toEqual([]);
    expect(ignored.model.agentsView).toBe(true);
    expect(ignored.model.mode.type).toBe("ConfirmAgentKill");

    const cancelled = send(confirming, key("escape")).model;
    expect(cancelled.mode.type).toBe("Navigate");
    expect(selectedPane(cancelled)).toBe("%2");

    const submitted = send(cancelled, key("x"), key("enter"));
    expect(commandNames(submitted)).toEqual([KILL]);
    expect(
      commandArgs<{ paneId: string; verify: { generation: string } }>(
        submitted,
        KILL,
      ),
    ).toMatchObject({ paneId: "%2", verify: { generation: "generation-%2" } });

    const { attempt } = commandArgs<{ attempt: number }>(submitted, KILL);
    const killed = send(
      submitted.model,
      AppMessage.CompletedPaneKill({ attempt, outcome: "killed" }),
    ).model;
    expect(killed.mode.type).toBe("Navigate");
    expect(killed.agentsView).toBe(true);
    expect(killed.confirmPending).toBeNull();
    expect(killed.work).toBe(0);
  });

  test("mouse cancel and confirm act on the agent confirmation", () => {
    const confirming = send(agents(), key("down"), key("x")).model;
    const cancelled = send(confirming, AppMessage.ClickedCancelConfirm());
    expect(cancelled.commands).toEqual([]);
    expect(cancelled.model.mode.type).toBe("Navigate");
    const confirmed = send(
      cancelled.model,
      key("x"),
      AppMessage.ClickedConfirm(),
    );
    expect(commandNames(confirmed)).toEqual([KILL]);
    expect(commandArgs<{ paneId: string }>(confirmed, KILL).paneId).toBe("%2");
  });

  test("a pending kill keeps its confirmation and ignores duplicates; a failure allows retry", () => {
    const submitted = send(agents(), key("x"), key("enter"));
    const first = commandArgs<{ attempt: number }>(submitted, KILL).attempt;
    const repeated = send(submitted.model, key("enter"), key("escape"));
    expect(repeated.commands).toEqual([]);
    expect(repeated.model.mode.type).toBe("ConfirmAgentKill");

    // A completion for an older attempt is ignored.
    const stale = send(
      repeated.model,
      AppMessage.CompletedPaneKill({ attempt: first - 1, outcome: "failed" }),
    ).model;
    expect(stale.mode.type).toBe("ConfirmAgentKill");
    expect(stale.confirmPending).toBe(stale.mode);
    expect(stale.actionError).toBeNull();

    const failed = send(
      repeated.model,
      AppMessage.CompletedPaneKill({ attempt: first, outcome: "failed" }),
    ).model;
    expect(failed.actionError?.message).toBe("Failed to kill pane");
    expect(failed.mode.type).toBe("ConfirmAgentKill");
    expect(failed.confirmPending).toBeNull();
    expect(failed.work).toBe(0);

    const retried = send(failed, key("enter"));
    expect(commandNames(retried)).toEqual([KILL]);
    expect(commandArgs<{ attempt: number }>(retried, KILL).attempt).toBe(
      first + 1,
    );
  });

  test("a kill whose live generation check fails cancels without killing", () => {
    const submitted = send(agents(), key("down"), key("x"), key("enter"));
    const { attempt } = commandArgs<{ attempt: number }>(submitted, KILL);
    const changedPane = send(
      submitted.model,
      AppMessage.CompletedPaneKill({ attempt, outcome: "changed" }),
    ).model;
    expect(changedPane.mode.type).toBe("Navigate");
    expect(changedPane.actionError?.message).toBe(
      "Agent pane changed or could not be verified",
    );
  });

  test.each(["exits", "is replaced"] as const)(
    "the confirmation closes if its agent %s",
    (change) => {
      const confirming = send(agents(), key("x")).model;
      const next = send(
        confirming,
        observed(changed(defaultFixture(), "%1", change)),
      );
      expect(next.commands).toEqual([]);
      expect(next.model.mode.type).toBe("Navigate");
      expect(send(next.model, key("enter")).commands).toEqual([]);
    },
  );

  test.each(["exits", "is replaced"] as const)(
    "a failed pending kill dismisses the confirmation when its agent %s",
    (change) => {
      const fixture = changed(defaultFixture(), "%1", change);
      const submitted = send(agents(), key("x"), key("enter"));
      const { attempt } = commandArgs<{ attempt: number }>(submitted, KILL);
      // The pending kill owns its dialog through the refresh.
      const refreshed = send(submitted.model, observed(fixture)).model;
      expect(refreshed.mode.type).toBe("ConfirmAgentKill");

      const failed = send(
        refreshed,
        AppMessage.CompletedPaneKill({ attempt, outcome: "failed" }),
      ).model;
      expect(failed.actionError?.message).toBe("Failed to kill pane");
      expect(failed.mode.type).toBe("Navigate");
      expect(failed.agentNav.selection).toBeNull();
      expect(send(failed, key("enter")).commands).toEqual([]);
      const firstPane = change === "exits" ? "%2" : "%1";
      expect(jumpTarget(send(failed, key("down"), key("enter")))).toBe(
        firstPane,
      );
    },
  );

  test("a linked pane's confirmation stays with the selected project's occurrence", () => {
    const fixture: AgentFixture = {
      ...defaultFixture(),
      panes: {
        "alpha-branch": [pane("%1", "Shared agent")],
        "beta-branch": [pane("%1", "Shared agent")],
      },
      observations: new Map([["%1", observation("%1")]]),
      memberships: { "alpha-branch": ["%1"], "beta-branch": ["%1"] },
    };
    const view = agents(agentModel(fixture));
    expect(derive(view).agentView.items.map((item) => item.paneId)).toEqual([
      "%1",
      "%1",
    ]);
    const confirming = send(view, key("down"), key("x")).model;
    expect(confirming.mode).toMatchObject({
      label: "beta-branch · Shared agent",
    });
    const underBeta = (model: AppModel) =>
      expect(confirmationRows(model)[0]).toBe(
        statusRow(model, agentIndex(model, "%1", 1)) + 1,
      );
    underBeta(confirming);

    const reordered = send(
      confirming,
      receivedRepos([...fixture.repos].reverse()),
    ).model;
    // Beta now comes first, and the dialog moved with its occurrence.
    expect(confirmationRows(reordered)[0]).toBe(
      statusRow(reordered, agentIndex(reordered, "%1", 0)) + 1,
    );
    expect(derive(reordered).agentView.items[0]?.repoPath).toBe(BETA);

    const cancelled = send(reordered, key("escape")).model;
    const selected = derive(cancelled).agentView;
    expect(selected.items[selected.selectedIndex]?.repoPath).toBe(BETA);

    const submitted = send(cancelled, key("x"), key("enter"));
    expect(commandArgs<{ paneId: string }>(submitted, KILL).paneId).toBe("%1");
  });
});

describe("agent Workspace close", () => {
  const BETA_PATH = `${BETA}/beta-branch`;

  test.each(["Agents", "Worktrees"])(
    "a close from %s cannot claim the Workspace until its last agent jump finishes",
    (view) => {
      const first = send(agents(), key("enter"));
      const second = send(first.model, key("down"), key("space"));
      const model =
        view === "Agents"
          ? second.model
          : send(second.model, key("g"), key("down")).model;
      const blocked = send(model, key("c"), key("enter"));
      expect(blocked.commands).toEqual([]);
      expect(blocked.model.lifecycle.size).toBe(0);
      expect(blocked.model.confirmPending).toBeNull();
      expect(blocked.model.mode).toMatchObject({
        type: "ConfirmClose",
        repoPath: ALPHA,
      });
      expect(blocked.model.actionError?.message).toContain(
        "retry after the jump",
      );

      const retry = send(
        blocked.model,
        completedJump(second, true),
        key("enter"),
      );
      expect(retry.commands).toEqual([]);
      expect(retry.model.work).toBe(1);
      const closed = send(
        retry.model,
        completedJump(first, false),
        key("enter"),
      );
      expect(commandNames(closed)).toEqual([RUN]);
      expect(closed.model.work).toBe(0);
      expect(closed.model.actionError).toBeNull();
    },
  );

  test("a pending jump only blocks the destination checkout", () => {
    const fixture: AgentFixture = {
      ...defaultFixture(),
      repos: [project("alpha", [`${ALPHA}/one`, `${ALPHA}/two`])],
      memberships: { one: ["%1"], two: ["%2"] },
    };
    const jump = send(agents(agentModel(fixture)), key("enter"));
    const close = send(jump.model, key("down"), key("c"), key("enter"));
    expect(commandArgs(close, RUN)).toMatchObject({
      request: { kind: "close", worktreePath: `${ALPHA}/two` },
    });
  });

  test.each(["keyboard", "mouse"] as const)(
    "%s close targets the selected agent's Workspace and keeps the Worktrees selection",
    (input) => {
      const worktrees = send(agentModel(), key("down")).model;
      const view = send(worktrees, key("g"), key("end")).model;
      expect(selectedPane(view)).toBe("%3");

      const confirming = send(view, key("c")).model;
      expect(confirming.mode).toMatchObject({
        type: "ConfirmClose",
        branch: "beta-branch",
        repoPath: BETA,
      });
      expect(confirmationRows(confirming)[0]).toBe(
        statusRow(confirming, 2) + 1,
      );
      const cancel =
        input === "keyboard"
          ? key("escape")
          : AppMessage.ClickedCancelConfirm();
      const cancelled = send(confirming, cancel);
      expect(cancelled.commands).toEqual([]);
      expect(cancelled.model.mode.type).toBe("Navigate");
      expect(selectedPane(cancelled.model)).toBe("%3");

      const confirm =
        input === "keyboard" ? key("enter") : AppMessage.ClickedConfirm();
      const submitted = send(cancelled.model, key("c"), confirm);
      expect(commandNames(submitted)).toEqual([RUN]);
      const { request } = commandArgs<{ request: OperationRequest }>(
        submitted,
        RUN,
      );
      expect(request).toMatchObject({
        kind: "close",
        worktreePath: BETA_PATH,
        force: false,
        entry: { repoPath: BETA, branch: "beta-branch" },
      });

      const moved = send(
        submitted.model,
        AppMessage.MovedClientAway({ key: onlyLifecycleKey(submitted.model) }),
      ).model;
      expect(moved.mode.type).toBe("Navigate");
      expect(moved.agentsView).toBe(true);
      expect(moved.nav.selectedIndex).toBe(worktrees.nav.selectedIndex);
    },
  );

  test.each(["cancel", "confirm"] as const)(
    "can %s a force close after shutdown removes every agent",
    (action) => {
      const fixture = defaultFixture();
      const submitted = send(
        agents(),
        key("end"),
        key("c"),
        key("enter"),
      ).model;
      const id = onlyLifecycleKey(submitted);
      const moved = send(
        submitted,
        AppMessage.MovedClientAway({ key: id }),
      ).model;
      // A second close of the same Workspace is refused while it runs.
      const again = send(moved, key("c"));
      expect(again.commands).toEqual([]);
      expect(again.model.actionError?.message).toContain("is busy");

      const noAgents = { ...fixture, observations: new Map() };
      const blocked = send(
        moved,
        observed(noAgents),
        AppMessage.FinishedLifecycle({
          key: id,
          messages: [],
          validated: null,
          followUp: {
            type: "close-blocked",
            result: closeResult(BETA_PATH, "blocked_by_changes"),
          },
        }),
      ).model;
      expect(blocked.mode).toMatchObject({
        type: "ConfirmCloseForce",
        branch: "beta-branch",
      });
      expect(derive(blocked).agentView.rows[0]).toMatchObject({
        kind: "workspace",
        workspace: { project: "beta", branch: "beta-branch" },
      });
      expect(confirmationRows(blocked)[0]).toBe(1);

      if (action === "cancel") {
        const cancelled = send(blocked, key("escape"));
        expect(cancelled.commands).toEqual([]);
        expect(derive(cancelled.model).agentView.rows).toEqual([]);
        expect(cancelled.model.mode.type).toBe("Navigate");
        return;
      }
      const forced = send(blocked, key("enter"));
      expect(commandNames(forced)).toEqual([RUN]);
      expect(
        commandArgs<{ request: OperationRequest }>(forced, RUN).request,
      ).toMatchObject({
        kind: "close",
        force: true,
        worktreePath: BETA_PATH,
      });
    },
  );

  test("a linked agent's close keeps the selected project's Workspace across reordering and filtering", () => {
    const fixture: AgentFixture = {
      ...defaultFixture(),
      observations: new Map([["%1", observation("%1")]]),
      memberships: { "alpha-branch": ["%1"], "beta-branch": ["%1"] },
    };
    const filtered = send(
      agentModel(fixture),
      key("/"),
      AppMessage.UpdatedSearch({ value: "alpha" }),
      key("enter"),
    ).model;
    const confirming = send(filtered, key("g"), key("end"), key("c")).model;
    const reordered = send(
      confirming,
      receivedRepos([...fixture.repos].reverse()),
    ).model;
    expect(reordered.mode).toMatchObject({
      type: "ConfirmClose",
      branch: "beta-branch",
    });
    const submitted = send(reordered, key("enter"));
    expect(
      commandArgs<{ request: OperationRequest }>(submitted, RUN).request,
    ).toMatchObject({
      worktreePath: BETA_PATH,
      entry: { repoPath: BETA },
    });
  });

  test("a close stays under its original checkout when the pane moves within a project", () => {
    const fixture: AgentFixture = {
      ...defaultFixture(),
      repos: [project("alpha", [`${ALPHA}/one`, `${ALPHA}/two`])],
      memberships: { one: ["%1"], two: [] },
    };
    const confirming = send(agents(agentModel(fixture)), key("c")).model;
    const moved = send(
      confirming,
      observed({ ...fixture, memberships: { one: [], two: ["%1"] } }),
    ).model;
    expect(selectedPane(moved)).toBe("%1");
    expect(derive(moved).agentView.rows[0]).toMatchObject({
      kind: "workspace",
      workspace: { worktreePath: `${ALPHA}/one` },
    });
    expect(confirmationRows(moved)[0]).toBe(1);
    const submitted = send(moved, key("enter"));
    expect(commandArgs(submitted, RUN)).toMatchObject({
      request: { worktreePath: `${ALPHA}/one` },
    });
    expect(confirmationRows(submitted.model)[0]).toBe(2);
  });

  test("dismisses an agent close when its Workspace disappears before confirmation", () => {
    const confirming = send(agents(), key("c")).model;
    expect(confirming.mode.type).toBe("ConfirmClose");
    const [alpha, ...rest] = defaultFixture().repos;
    if (!alpha) throw new Error("missing alpha");
    const removed = send(
      confirming,
      receivedRepos([{ ...alpha, worktrees: [] }, ...rest]),
    ).model;
    expect(removed.mode.type).toBe("Navigate");
    expect(send(removed, key("enter")).commands).toEqual([]);
  });

  test("an empty closing checkout follows the current project and worktree order", () => {
    const fixture = defaultFixture();
    const beta = project("beta");
    const later = {
      branch: "another",
      path: `${BETA}/another`,
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    };
    fixture.repos[1] = { ...beta, worktrees: [...beta.worktrees, later] };
    fixture.memberships.another = ["%4"];
    fixture.memberships["empty-branch"] = ["%5"];
    fixture.observations.set("%4", observation("%4"));
    fixture.observations.set("%5", observation("%5"));
    const submitted = send(
      agents(agentModel(fixture)),
      key("down"),
      key("down"),
      key("c"),
      key("enter"),
    ).model;
    const id = onlyLifecycleKey(submitted);
    const branches = (model: AppModel) =>
      derive(model).agentView.rows.flatMap((row) =>
        row.kind === "workspace" ? [row.workspace.branch] : [],
      );
    const remaining = new Map(fixture.observations);
    for (const paneId of ["%1", "%2", "%3"]) remaining.delete(paneId);
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      observed({ ...fixture, observations: remaining }),
    ).model;
    expect(branches(closing)).toEqual([
      "beta-branch",
      "another",
      "empty-branch",
    ]);
    const refreshed = send(
      closing,
      observed(changed(fixture, "%3", "exits")),
      receivedRepos([
        project("empty"),
        { ...beta, worktrees: [later, ...beta.worktrees] },
        project("alpha"),
      ]),
    ).model;
    expect(branches(refreshed)).toEqual([
      "empty-branch",
      "another",
      "beta-branch",
      "alpha-branch",
    ]);
  });

  test.each(["keyboard", "mouse"] as const)(
    "%s view changes invalidate a pending close's force confirmation",
    (input) => {
      const submitted = send(
        agentModel(),
        key("down"),
        key("c"),
        key("enter"),
      ).model;
      const id = onlyLifecycleKey(submitted);
      let model = send(
        submitted,
        AppMessage.MovedClientAway({ key: id }),
      ).model;
      for (let index = 0; index < 3; index += 1)
        model = send(
          model,
          input === "keyboard" ? key("g") : AppMessage.ClickedViewToggle(),
        ).model;
      expect(model.agentsView).toBe(true);
      const finished = send(
        model,
        AppMessage.FinishedLifecycle({
          key: id,
          messages: [],
          validated: null,
          followUp: {
            type: "close-blocked",
            result: closeResult(`${ALPHA}/alpha-branch`, "blocked_by_changes"),
          },
        }),
      ).model;
      expect(finished.mode.type).toBe("Navigate");
      expect(finished.actionError?.message).toContain("uncommitted changes");
      expect(jumpTarget(send(finished, key("enter")))).toBe("%1");
    },
  );

  test("inline close progress frees one row and leaves Escape for waiting Workspaces", () => {
    const base = agents();
    const submitted = send(base, key("c"), key("enter")).model;
    const id = onlyLifecycleKey(submitted);
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
    ).model;
    const view = derive(closing).agentView;
    expect(view.viewportRows).toBe(derive(base).agentView.viewportRows);
    expect(view.rows.length).toBe(derive(base).agentView.rows.length - 1);
    expect(view.rows.slice(0, 2)).toMatchObject([
      { kind: "workspace", workspace: { project: "alpha" } },
      {
        kind: "closeProgress",
        itemIndex: 0,
        entry: { phase: { _tag: "Preparing" } },
      },
    ]);
    expect(send(closing, key("escape")).commands).toEqual([]);

    const lifecycle = new Map([
      ...closing.lifecycle,
      ...waitingEntries(BETA, 1),
    ]);
    const mixed = { ...closing, lifecycle };
    const progress = derive(mixed).agentView.shownProgress;
    expect(progress.map((entry) => entry.branch)).toEqual(["waiting-0"]);
    const escaped = send(mixed, key("escape"));
    expect(
      commandArgs<{ key: string }>(escaped, "wct/tui/CancelWait").key,
    ).toBe(workspaceIdentityKey(BETA, "waiting-0"));
  });

  test("shows a cross-process close wait and Escape cancels its acquisition", () => {
    const submitted = send(agents(), key("c"), key("enter")).model;
    const id = onlyLifecycleKey(submitted);
    const waiting = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: {
          _tag: "Waiting",
          mainRepoPath: ALPHA,
          branch: "alpha-branch",
        },
      }),
    ).model;
    const view = derive(waiting).agentView;
    expect(view.shownProgress).toEqual([]);
    expect(view.rows[1]).toMatchObject({
      kind: "closeProgress",
      entry: { phase: { _tag: "Waiting" } },
    });
    expect(view.cancellationTarget?.branch).toBe("alpha-branch");

    const escaped = send(waiting, key("escape"));
    expect(commandNames(escaped)).toEqual(["wct/tui/CancelWait"]);
    expect(
      commandArgs<{ key: string }>(escaped, "wct/tui/CancelWait").key,
    ).toBe(id);

    const finished = send(
      escaped.model,
      AppMessage.FinishedLifecycle({
        key: id,
        messages: ["Cancelled waiting for Workspace ownership"],
        validated: null,
        followUp: null,
      }),
    ).model;
    expect(derive(finished).agentView.rows[1]).toMatchObject({
      kind: "agent",
      part: "title",
    });
  });

  test("Escape only cancels visible waits even when the selected closing pane scrolls away", () => {
    const submitted = send(
      agents(agentModel(manyAgents(), { width: 32, height: 8 })),
      key("c"),
      key("enter"),
    ).model;
    const id = onlyLifecycleKey(submitted);
    const waiting = send(
      submitted,
      AppMessage.MovedClientAway({ key: id }),
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: { _tag: "Waiting", mainRepoPath: ALPHA, branch: "alpha-branch" },
      }),
    ).model;
    const hidden = send(waiting, AppMessage.ScrolledAgents({ delta: 2 })).model;
    expect(selectedPane(hidden)).toBe("%0");
    expect(derive(hidden).agentView.cancellationTarget).toBeUndefined();
    expect(send(hidden, key("escape")).commands).toEqual([]);
    const pinned = {
      ...hidden,
      lifecycle: new Map([...hidden.lifecycle, ...waitingEntries(BETA, 1)]),
    };
    const cancelKey = (model: AppModel) =>
      commandArgs<{ key: string }>(
        send(model, key("escape")),
        "wct/tui/CancelWait",
      ).key;
    expect(cancelKey(pinned)).toBe(workspaceIdentityKey(BETA, "waiting-0"));
    const visible = send(
      pinned,
      AppMessage.ScrolledAgents({ delta: -2 }),
    ).model;
    expect(cancelKey(visible)).toBe(id);
  });

  test("a closing session blocks jumps to all its panes while other sessions stay accessible", () => {
    const submitted = send(agents(), key("c"), key("enter")).model;
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: onlyLifecycleKey(submitted) }),
    ).model;
    const sibling = send(closing, key("down")).model;
    expect(selectedPane(sibling)).toBe("%2");
    for (const model of [closing, sibling]) {
      for (const name of ["enter", "space"]) {
        const jump = send(model, key(name));
        expect(jump.commands).toEqual([]);
        expect(jump.model.actionError?.message).toContain(
          "'alpha-branch' is busy",
        );
      }
    }
    const clicked = send(
      closing,
      agentClick(closing, "%2", 1_000),
      agentClick(closing, "%2", 1_100),
    );
    expect(selectedPane(clicked.model)).toBe("%2");
    expect(clicked.commands).toEqual([]);
    expect(clicked.model.actionError?.message).toContain(
      "'alpha-branch' is busy",
    );
    expect(jumpTarget(send(clicked.model, key("end"), key("enter")))).toBe(
      "%3",
    );
  });

  test("a linked pane in another project targets only that project's session during close", () => {
    const fixture = defaultFixture();
    fixture.memberships["beta-branch"] = ["%1"];
    const submitted = send(
      agents(agentModel(fixture)),
      key("c"),
      key("enter"),
    ).model;
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: onlyLifecycleKey(submitted) }),
    ).model;
    expect(send(closing, key("enter")).commands).toEqual([]);
    const jump = send(closing, key("end"), key("enter"));
    expect(commandArgs(jump, JUMP)).toMatchObject({
      paneId: "%1",
      agentTarget: {
        mainRepoPath: BETA,
        worktreePath: BETA_PATH,
        branch: "beta-branch",
      },
    });
  });

  test("queued double-clicks cannot jump back to a closing pane", () => {
    const view = send(agents(), key("end")).model;
    const submitted = send(view, key("c"), key("enter")).model;
    const closing = send(
      submitted,
      AppMessage.MovedClientAway({ key: onlyLifecycleKey(submitted) }),
      key("home"),
      agentClick(view, "%3", 1_000),
      agentClick(view, "%3", 1_100),
    );
    expect(closing.commands).toEqual([]);
    expect(selectedPane(closing.model)).toBe("%1");
  });
});

describe("agents viewport", () => {
  test("wheel input preserves PR hover until the list actually scrolls", () => {
    const model = agents(
      withAgentPr(agentModel(defaultFixture(), { height: 8 }), prFacts()),
    );
    const end = send(model, key("end")).model;
    const target = derive(end).agentView.items.at(-1);
    if (!target?.pr) throw new Error("missing agent PR");
    const hover = { itemId: target.id, pr: true };
    const clamped = send(
      end,
      AppMessage.HoveredAgentRow(hover),
      AppMessage.ScrolledAgents({ delta: 1 }),
    ).model;
    expect(clamped.hoveredAgent).toEqual(hover);
    const moved = send(clamped, AppMessage.ScrolledAgents({ delta: -1 })).model;
    expect(moved.hoveredAgent).toBeNull();
  });

  test("wheel position survives status changes, pane exits, and spinner updates", () => {
    const model = agents(agentModel(manyAgents(), { height: 8 }));
    const scrolled = send(
      model,
      AppMessage.ScrolledAgents({ delta: 15 }),
    ).model;
    const fixture = manyAgents();
    fixture.observations.set("%11", observation("%11", "blocked"));
    const refreshed = send(scrolled, observed(fixture)).model;
    expect(derive(refreshed).agentView.selectedIndex).toBe(0);
    expect(refreshed.agentNav.scrollOffset).toBe(15);
    const updated = send(
      refreshed,
      observed(changed(fixture, "%10", "exits")),
      AppMessage.AdvancedAgentSpinner(),
    ).model;
    expect(updated.agentNav.scrollOffset).toBe(15);
    expect(selectedPane(updated)).toBe("%0");
    expect(send(updated, key("down")).model.agentNav.scrollOffset).toBe(0);
  });

  test.each(["x", "c"])(
    "canceling %s reveals the selected pane after it changes position",
    (action) => {
      const model = agents(agentModel(manyAgents(), { height: 10 }));
      const confirming = send(model, key("end"), key(action)).model;
      expect(confirmationRows(confirming).length).toBeGreaterThan(0);
      const fixture = manyAgents();
      fixture.memberships["alpha-branch"]?.reverse();
      const reordered = send(confirming, observed(fixture)).model;
      const cancelled = send(reordered, key("escape")).model;
      expect(cancelled.agentNav.scrollOffset).toBe(0);
      expect(selectedPane(cancelled)).toBe("%11");
      expect(jumpTarget(send(cancelled, key("enter")))).toBe("%11");
    },
  );

  test("waits filling the viewport block hidden-agent actions but Escape still cancels", () => {
    const base = agents(agentModel(defaultFixture(), { height: 10 }));
    const rows = derive(base).agentView.viewportRows;
    const lifecycle = waitingEntries(ALPHA, rows);
    const blocked = send({ ...base, lifecycle }, key("down")).model;
    expect(derive(blocked).agentView.viewportRows).toBe(0);
    for (const name of ["enter", "space", "x", "c"]) {
      const ignored = send(blocked, key(name));
      expect(ignored.commands).toEqual([]);
      expect(ignored.model.mode.type).toBe("Navigate");
    }
    const escaped = send(blocked, key("escape"));
    expect(
      commandArgs<{ key: string }>(escaped, "wct/tui/CancelWait").key,
    ).toBe(workspaceIdentityKey(ALPHA, "waiting-0"));

    const cleared = { ...blocked, lifecycle: new Map() };
    expect(commandNames(send(cleared, key("enter")))).toEqual([JUMP]);
  });

  test("waiting rows leave room for an active confirmation", () => {
    const base = agents(agentModel(defaultFixture(), { height: 10 }));
    // Waits that arrive after the dialog opened.
    const confirming = send(
      { ...send(base, key("x")).model, lifecycle: waitingEntries(ALPHA, 12) },
      AppMessage.HoveredAgentRow({ itemId: null }),
    ).model;
    const view = derive(confirming).agentView;
    const confirmation = confirmationRows(confirming);
    expect(confirmation.length).toBeGreaterThan(0);
    expect(view.shownProgress.length).toBeLessThan(12);
    expect(view.viewportRows).toBeGreaterThanOrEqual(confirmation.length);
    expect(confirmation[0]).toBeGreaterThanOrEqual(view.offset);
    expect(confirmation.at(-1)).toBeLessThan(view.offset + view.viewportRows);
  });

  test("keyboard reveals offscreen agents and wheel scrolling keeps the selection", () => {
    const model = agents(agentModel(manyAgents(), { width: 32, height: 8 }));
    const end = send(model, key("end")).model;
    const view = derive(end).agentView;
    expect(selectedPane(end)).toBe("%11");
    const selectedRow = statusRow(end, view.selectedIndex);
    expect(selectedRow).toBeLessThan(view.offset + view.viewportRows);
    expect(selectedRow - 1).toBeGreaterThanOrEqual(view.offset);
    expect(selectedPane(send(model, key("pagedown")).model)).toBe("%3");

    const scrolled = send(end, AppMessage.ScrolledAgents({ delta: -1 })).model;
    expect(scrolled.agentNav.scrollOffset).toBe(view.offset - 1);
    // A routine observation keeps the wheel position.
    const polled = send(scrolled, observed(manyAgents())).model;
    expect(polled.agentNav.scrollOffset).toBe(view.offset - 1);
    expect(jumpTarget(send(polled, key("enter")))).toBe("%11");

    const home = send(polled, key("home")).model;
    expect(selectedPane(home)).toBe("%0");
    expect(home.agentNav.scrollOffset).toBe(0);
  });

  test("an inline kill confirmation scrolls into view and cancel restores the viewport", () => {
    const model = agents(agentModel(manyAgents(), { width: 32, height: 10 }));
    const end = send(model, key("end")).model;
    const before = end.agentNav.scrollOffset;
    const confirming = send(end, key("x")).model;
    const view = derive(confirming).agentView;
    const confirmation = confirmationRows(confirming);
    expect(confirmation[0]).toBe(statusRow(confirming, 11) + 1);
    expect(confirmation[0]).toBeGreaterThanOrEqual(view.offset);
    expect(confirmation.at(-1)).toBeLessThan(view.offset + view.viewportRows);

    const cancelled = send(confirming, key("escape")).model;
    expect(cancelled.agentNav.scrollOffset).toBe(before);
    expect(jumpTarget(send(cancelled, key("enter")))).toBe("%11");
  });
});

describe("quit with agent actions in flight", () => {
  test.each(["kill", "jump"] as const)(
    "Ctrl+C drains a pending agent %s before exit",
    (action) => {
      const pending =
        action === "kill"
          ? send(agents(), key("x"), key("enter"))
          : send(agents(), key("enter"));
      expect(commandNames(pending)).toEqual([action === "kill" ? KILL : JUMP]);
      const quitting = send(
        pending.model,
        key("c", { ctrl: true }),
        key("c", { ctrl: true }),
      );
      expect(commandNames(quitting)).toEqual(["wct/tui/CancelAllWaits"]);
      const done = send(
        quitting.model,
        action === "kill"
          ? AppMessage.CompletedPaneKill({
              attempt: commandArgs<{ attempt: number }>(pending, KILL).attempt,
              outcome: "killed",
            })
          : completedJump(pending, true),
      );
      expect(commandNames(done)).toEqual(["OpenTuiCommand.quit"]);
      expect(done.model.reports).toEqual([]);
    },
  );
});

describe("agents view mouse and header", () => {
  test("a queued click follows the rendered agent through a reorder and ignores a replacement", () => {
    const view = agents();
    const click = agentClick(view, "%2", 1_000);
    const fixture = defaultFixture();
    const reordered = send(
      view,
      receivedRepos([...fixture.repos].reverse()),
    ).model;
    expect(agentIndex(reordered, "%2")).toBe(2);
    const clicked = send(reordered, click).model;
    expect(selectedPane(clicked)).toBe("%2");
    expect(jumpTarget(send(clicked, key("enter")))).toBe("%2");
    expect(send(clicked, key("x")).model.mode).toMatchObject({ paneId: "%2" });
    const replaced = send(
      view,
      observed(changed(fixture, "%2", "is replaced")),
      click,
    );
    expect(replaced.commands).toEqual([]);
    expect(selectedPane(replaced.model)).toBe("%1");
  });

  test("header targets toggle the view and open Add Project; modals suspend the agents view", () => {
    const view = send(agentModel(), AppMessage.ClickedViewToggle()).model;
    expect(view.agentsView).toBe(true);

    const statusClick = (model: AppModel, at: number) =>
      send(model, agentClick(model, "%2", at));
    const first = statusClick(view, 1_000);
    expect(first.commands).toEqual([]);
    expect(selectedPane(first.model)).toBe("%2");
    expect(jumpTarget(statusClick(first.model, 1_100))).toBe("%2");

    const adding = send(view, AppMessage.ClickedAddProject()).model;
    expect(adding.mode.type).toBe("AddProjectModal");
    const suspended = send(
      adding,
      key("g"),
      key("enter"),
      agentClick(view, "%1", 2_000),
      agentClick(view, "%1", 2_050),
    );
    expect(suspended.commands).toEqual([]);
    expect(suspended.model.agentsView).toBe(true);

    const closed = send(
      suspended.model,
      AppMessage.CancelledAddProjectModal(),
    ).model;
    expect(closed.mode.type).toBe("Navigate");
    expect(send(closed, AppMessage.ClickedViewToggle()).model.agentsView).toBe(
      false,
    );
  });

  test("a keypress between clicks breaks a double-click", () => {
    const view = agents();
    const broken = send(
      view,
      agentClick(view, "%1", 1_000),
      key("down"),
      key("up"),
      agentClick(view, "%1", 1_050),
    );
    expect(broken.commands).toEqual([]);
  });

  test("a wheel scroll between clicks breaks a double-click", () => {
    const view = agents(agentModel(manyAgents(), { width: 32, height: 8 }));
    const broken = send(
      view,
      agentClick(view, "%0", 1_000),
      AppMessage.ScrolledAgents({ delta: 0 }),
      agentClick(view, "%0", 1_050),
    );
    expect(broken.commands).toEqual([]);
  });
});

describe("agent presentation", () => {
  test.each([
    ["OPEN", false, "↗", "\uf407", "green"],
    ["OPEN", true, "◌", "\uf4dd", "muted"],
    ["MERGED", false, "✓", "\uf419", "mauve"],
    ["CLOSED", true, "×", "\uf4dc", "red"],
  ] as const)(
    "PR %s with draft=%s has a distinct symbol and tone",
    (state, isDraft, symbol, glyph, tone) => {
      const pr = prFacts({ state, isDraft });
      expect(agentPrLabel(pr, false)).toEqual({ text: `${symbol} #42`, tone });
      expect(agentPrLabel(pr, true)).toEqual({ text: `${glyph} #42`, tone });
    },
  );

  test("detached checkouts sharing a folder name are labelled by path", () => {
    const paths = ["/work/first/scratch", "/work/second/scratch"];
    const repo = project("alpha", paths);
    const fixture: AgentFixture = {
      repos: [repo],
      panes: { scratch: [pane("%2", "Fix navigation")] },
      observations: new Map([["%2", observation("%2")]]),
      memberships: { scratch: ["%2"] },
    };
    const view = agents(agentModel(fixture));
    expect(derive(view).detachedPaths.has(paths[0] ?? "")).toBe(true);
    const confirming = send(view, key("x")).model;
    expect(confirming.mode).toMatchObject({
      label: "/work/first/scratch (detached) · Fix navigation",
    });
  });

  test("agent summaries distinguish detached checkouts in one repository", () => {
    const agent = reconcileAgent(
      undefined,
      "codex",
      "g",
      classifyAgent("codex", "", "⠋ busy"),
      0,
    );
    const repo = project("repo", ["/work/workspace", "/work/other-session"]);
    const summaries = workspaceAgentSummaries([repo], {
      observations: new Map([["%1", agent]]),
      memberships: new Map([
        [
          workspaceSessionName({
            mainRepoPath: repo.repoPath,
            worktreePath: "/work/workspace",
            branch: "",
          }),
          new Set(["%1"]),
        ],
      ]),
    });
    expect(
      summaries.get(worktreeIdentityKey(repo.repoPath, "/work/workspace")),
    ).toBe("1 working");
    expect(
      summaries.get(worktreeIdentityKey(repo.repoPath, "/work/other-session")),
    ).toBe("");
  });

  test("a pane detail row keeps its pane identity, jump activation, and one row", () => {
    const agent = observation("%1");
    const repo = project("repo");
    const worktree = repo.worktrees[0];
    if (!worktree) throw new Error("missing worktree");
    const expanded = new Set([
      workspaceIdentityKey(repo.repoPath, worktree.branch),
    ]);
    const items = buildTreeItems({
      repos: [repo],
      expandedWorkspaceKeys: expanded,
      prData: new Map(),
      agents: new Map([["%1", agent]]),
      panes: new Map([
        [
          workspaceSessionName({
            mainRepoPath: repo.repoPath,
            worktreePath: worktree.path,
            branch: worktree.branch,
          }),
          [{ ...pane("%1", "task"), window: "main" }],
        ],
      ]),
    });
    const detail = items.find(
      (item) => item.type === "detail" && item.detailKind === "pane",
    );
    if (detail?.type !== "detail" || detail.detailKind !== "pane")
      throw new Error("Missing pane");
    expect(detail.meta.paneId).toBe("%1");
    expect(detail.meta.agent).toBe(agent);
    expect(detail.activation).toEqual({ type: "jump-pane", paneId: "%1" });
    const rows = buildTreeRows({
      items,
      repos: [repo],
      maxWidth: 40,
      expandedWorkspaceKeys: expanded,
    });
    expect(
      rows.filter((row) => row.itemIndex === items.indexOf(detail)),
    ).toHaveLength(1);
  });

  test("deduplicates linked panes per project and keeps duplicate project names distinct", () => {
    const a = {
      ...project("same-name"),
      repoPath: "/a",
      worktrees: ["one", "two"].map((branch) => ({
        branch,
        path: `/a/${branch}`,
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      })),
    };
    const b = {
      ...a,
      repoPath: "/b",
      worktrees: a.worktrees.map((wt) => ({
        ...wt,
        path: wt.path.replace("/a", "/b"),
      })),
    };
    const sessionOf = (repoPath: string, branch: string) =>
      workspaceSessionName({
        mainRepoPath: repoPath,
        worktreePath: `${repoPath}/${branch}`,
        branch,
      });
    const list = buildAgentList(
      [a, b],
      {
        observations: new Map([
          ["%1", observation("%1")],
          ["%outside", observation("%outside")],
        ]),
        memberships: new Map([
          [sessionOf("/a", "one"), new Set(["%1", "%shell"])],
          [sessionOf("/a", "two"), new Set(["%1"])],
          [sessionOf("/b", "one"), new Set(["%1"])],
        ]),
      },
      new Map([[sessionOf("/a", "one"), [pane("%1", " Task\nname ")]]]),
    );
    expect(list.items.map((item) => item.paneId)).toEqual(["%1", "%1"]);
    expect(list.items[0]?.title).toBe("Task name");
    expect(new Set(list.items.map((item) => item.id)).size).toBe(2);
    expect(list.items.map((item) => item.repoPath)).toEqual(["/a", "/b"]);
    expect(list.rows.filter((row) => row.kind === "workspace")).toHaveLength(2);
  });

  test("agent pane titles replace C0, DEL, and C1 control characters", () => {
    const repo = project("p");
    const worktree = repo.worktrees[0];
    if (!worktree) throw new Error("missing worktree");
    const session = workspaceSessionName({
      mainRepoPath: repo.repoPath,
      worktreePath: worktree.path,
      branch: worktree.branch,
    });
    const list = buildAgentList(
      [repo],
      {
        observations: new Map([["%1", observation("%1")]]),
        memberships: new Map([[session, new Set(["%1"])]]),
      },
      new Map([[session, [pane("%1", "a\x1b]8;;x\x07b\x7fc\x9b31md\tz")]]]),
    );
    expect(list.items[0]?.title).toBe(
      "a\uFFFD]8;;x\uFFFDb\uFFFDc\uFFFD31md\uFFFDz",
    );
  });
});
