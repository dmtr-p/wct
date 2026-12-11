import { describe, expect, test } from "vitest";
import type { WorkspaceIdentityKey } from "../../../src/services/identities";
import type { MergeSnapshot } from "../../../src/services/pr-merge-service";
import type { WorkspaceCloseResult } from "../../../src/services/workspace-service";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import type { OperationRequest } from "../../../src/tui/app/operations";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
import { prMenuOptions } from "../../../src/tui/pr-actions";
import { worktreeExpansionKey } from "../../../src/tui/tree-helpers";
import { prFacts } from "../../helpers/pr";
import {
  commandArgs,
  commandNames,
  key,
  keys,
  loaded,
  REPO,
  repo,
  send,
} from "./fixtures";

const FEATURE = `${REPO}-feature`;
const featureKey = worktreeExpansionKey(REPO, "feature", FEATURE);
const RUN = "wct/tui/RunWorkspaceOperation";

function selectFeature(model = loaded()): AppModel {
  return send(model, ...keys("down", "down")).model;
}

function runKey(model: AppModel): WorkspaceIdentityKey {
  const [entry] = model.lifecycle.keys();
  if (!entry) throw new Error("no lifecycle entry");
  return entry;
}

describe("navigation", () => {
  test("arrows move the selection and expand or collapse a Workspace", () => {
    const selected = selectFeature();
    expect(selected.nav.selectedIndex).toBe(2);

    const expanded = send(selected, key("right")).model;
    expect(expanded.mode).toEqual({
      type: "Expanded",
      workspaceKey: featureKey,
    });
    expect(expanded.expandedWorkspaceKeys.has(featureKey)).toBe(true);

    const collapsed = send(expanded, key("left")).model;
    expect(collapsed.expandedWorkspaceKeys.size).toBe(0);
    // Expanded mode without an expanded Workspace falls back to Navigate.
    expect(collapsed.mode.type).toBe("Navigate");
  });

  test("search filters Workspaces and Escape restores the full tree", () => {
    const searching = send(loaded(), key("/")).model;
    expect(searching.mode.type).toBe("Search");
    const filtered = send(
      searching,
      AppMessage.UpdatedSearch({ value: "feat" }),
    ).model;
    expect(
      derive(filtered).filteredRepos[0]?.worktrees.map((wt) => wt.branch),
    ).toEqual(["feature"]);
    const cancelled = send(filtered, key("escape")).model;
    expect(cancelled.mode.type).toBe("Navigate");
    expect(cancelled.searchQuery).toBe("");
  });

  test("an older scan cannot replace a newer one, and a failed scan keeps the tree", () => {
    const model = loaded([repo()], { reposSeq: 5 });
    const older = send(
      model,
      AppMessage.ReceivedRepos({ observed: { seq: 4, repos: [] } }),
    ).model;
    expect(older.repos).toBe(model.repos);
    const failed = send(
      model,
      AppMessage.ReceivedRepos({ observed: { seq: 6, repos: null } }),
    ).model;
    expect(failed.repos).toBe(model.repos);
    const newer = send(
      model,
      AppMessage.ReceivedRepos({
        observed: { seq: 6, repos: [repo(["main"])] },
      }),
    );
    expect(newer.model.repos[0]?.worktrees).toHaveLength(1);
    expect(commandNames(newer)).toContain("wct/tui/UpdatePrRepositories");
  });
});

describe("Workspace Operations", () => {
  test("Space starts a session and a second start is refused while it runs", () => {
    const started = send(selectFeature(), key("space"));
    expect(commandNames(started)).toEqual([RUN]);
    const request = commandArgs<{ request: OperationRequest }>(
      started,
      RUN,
    ).request;
    expect(request.kind).toBe("up");
    const [entry] = started.model.lifecycle.values();
    expect(entry).toMatchObject({ operation: "up", branch: "feature" });

    const again = send(started.model, key("space"));
    expect(again.commands).toEqual([]);
    expect(again.model.actionError?.message).toBe(
      "'feature' is busy (Preparing Workspace…)",
    );
  });

  test("phases update the entry and finishing releases it with its messages", () => {
    const started = send(selectFeature(), key("space")).model;
    const id = runKey(started);
    const copying = send(
      started,
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: { _tag: "CopyingFiles" },
      }),
    ).model;
    expect(copying.lifecycle.get(id)?.phase._tag).toBe("CopyingFiles");

    const finished = send(
      copying,
      AppMessage.FinishedLifecycle({
        key: id,
        messages: ["setup warning"],
        validated: null,
        followUp: null,
      }),
    ).model;
    expect(finished.lifecycle.size).toBe(0);
    expect(finished.actionError?.message).toBe("setup warning");

    // A late phase after teardown cannot resurrect the entry.
    const late = send(
      finished,
      AppMessage.ChangedLifecyclePhase({
        key: id,
        phase: { _tag: "RunningSetup", name: "late" },
      }),
    ).model;
    expect(late.lifecycle.size).toBe(0);
  });

  test("a started session hands the client off after the entry ends", () => {
    const started = send(selectFeature(), key("space")).model;
    const handoff = send(
      started,
      AppMessage.FinishedLifecycle({
        key: runKey(started),
        messages: [],
        validated: null,
        followUp: {
          type: "handoff",
          sessionName: "demo-feature",
          target: {
            mainRepoPath: REPO,
            worktreePath: FEATURE,
            branch: "feature",
          },
          wording: { action: "start", completed: "Started" },
        },
      }),
    );
    expect(commandNames(handoff)).toEqual([
      "wct/tui/ScanSessions",
      "wct/tui/DiscoverClients",
      "wct/tui/HandOffSession",
    ]);
    expect(handoff.model.lifecycle.size).toBe(0);
    expect(handoff.model.work).toBe(1);
    const done = send(
      handoff.model,
      AppMessage.CompletedHandoff({ messages: ["switch failed"] }),
    ).model;
    expect(done.work).toBe(0);
    expect(done.actionError?.message).toBe("switch failed");
  });

  test("a confirmed close owns its dialog until the client moves away", () => {
    const confirming = send(selectFeature(), key("c")).model;
    expect(confirming.mode.type).toBe("ConfirmClose");

    const submitted = send(confirming, key("enter"));
    expect(commandNames(submitted)).toEqual([RUN]);
    expect(submitted.model.confirmPending).toBe(submitted.model.mode);

    // Escape cannot make the running close look cancelled.
    const escaped = send(submitted.model, key("escape")).model;
    expect(escaped.mode.type).toBe("ConfirmClose");

    const moved = send(
      escaped,
      AppMessage.MovedClientAway({ key: runKey(escaped) }),
    ).model;
    expect(moved.mode.type).toBe("Navigate");
    expect(moved.confirmPending).toBeNull();
    expect(moved.lifecycle.size).toBe(1);
  });

  test("a close blocked by changes asks for force only if the user stayed put", () => {
    const blocked = { status: "blocked_by_changes" } as WorkspaceCloseResult;
    const moved = (() => {
      const submitted = send(selectFeature(), key("c"), key("enter")).model;
      return send(
        submitted,
        AppMessage.MovedClientAway({ key: runKey(submitted) }),
      ).model;
    })();
    const finish = (model: AppModel) =>
      send(
        model,
        AppMessage.FinishedLifecycle({
          key: runKey(model),
          messages: [],
          validated: null,
          followUp: { type: "close-blocked", result: blocked },
        }),
      ).model;

    const forced = finish(moved);
    expect(forced.mode).toMatchObject({
      type: "ConfirmCloseForce",
      branch: "feature",
      previousClose: blocked,
    });

    const searching = send(moved, key("/")).model;
    const deferred = finish(searching);
    expect(deferred.mode.type).toBe("Search");
    expect(deferred.actionError?.message).toBe(
      "Worktree 'feature' has uncommitted changes — press c to close it with force",
    );
  });

  test("removing a project claims every Workspace until it completes", () => {
    const confirming = send(loaded(), key("delete")).model;
    expect(confirming.mode.type).toBe("ConfirmRemoveProject");
    const submitted = send(confirming, key("enter"));
    expect(commandNames(submitted)).toEqual(["wct/tui/RemoveProject"]);
    expect(submitted.model.lifecycle.size).toBe(2);
    expect(send(submitted.model, key("escape")).model.mode.type).toBe(
      "ConfirmRemoveProject",
    );
    const { keys: claimed } = commandArgs<{ keys: string[] }>(
      submitted,
      "wct/tui/RemoveProject",
    );
    const done = send(
      submitted.model,
      AppMessage.CompletedProjectRemoval({
        repoPath: REPO,
        keys: claimed,
        error: null,
        warnings: [],
      }),
    ).model;
    expect(done.lifecycle.size).toBe(0);
    expect(done.mode.type).toBe("Navigate");
    expect(done.work).toBe(0);
  });
});

describe("quit", () => {
  test("quit drains active work, then reports its messages after exit", () => {
    const started = send(selectFeature(), key("space")).model;
    const quitting = send(started, key("q"));
    expect(quitting.model.quitting).toBe(true);
    expect(commandNames(quitting)).toEqual(["wct/tui/CancelAllWaits"]);

    // Input stops accepting new actions while draining.
    expect(send(quitting.model, key("space")).commands).toEqual([]);

    const finished = send(
      quitting.model,
      AppMessage.FinishedLifecycle({
        key: runKey(quitting.model),
        messages: ["Cancelled waiting"],
        validated: null,
        followUp: null,
      }),
    );
    expect(commandNames(finished)).toEqual([
      "wct/tui/ScanSessions",
      "wct/tui/DiscoverClients",
      "OpenTuiCommand.quit",
    ]);
    expect(finished.model.reports).toEqual(["Cancelled waiting"]);
    expect(finished.model.actionError).toBeNull();
  });

  test("quit from a force confirmation reports the retained worktree", () => {
    const model = loaded([repo()], {
      mode: {
        type: "ConfirmCloseForce",
        sessionName: "demo-feature",
        branch: "feature",
        worktreePath: FEATURE,
        workspaceKey: featureKey,
        repoPath: REPO,
        project: "demo",
      },
    });
    const quit = send(model, key("c", { ctrl: true }));
    expect(commandNames(quit)).toEqual([
      "wct/tui/CancelAllWaits",
      "OpenTuiCommand.quit",
    ]);
    expect(quit.model.reports[0]).toContain("retained");
  });
});

function mergeSnapshot(): MergeSnapshot {
  return {
    pr: prFacts({ number: 7, baseRepository: "owner/repo" }),
    queueRequired: false,
    methods: ["SQUASH"],
    configurationError: null,
  };
}

function withPr(): AppModel {
  const pr = prFacts({ number: 7, headRefName: "feature" });
  const model = loaded([repo()], {
    pr: {
      associations: new Map([
        [
          workspaceIdentityKey(REPO, "feature"),
          {
            pr,
            candidates: [],
            newerOpenPr: null,
            fetchedAt: 1,
            lastError: null,
          },
        ],
      ]),
      openPrs: new Map(),
      errors: new Map(),
      refreshing: new Set(),
    },
  });
  // Expand the Workspace and select its PR row.
  return send(model, ...keys("down", "down", "right", "down")).model;
}

describe("PR actions", () => {
  test("opens on a PR row and ignores results for an older request", () => {
    const model = withPr();
    expect(derive(model).treeItems[model.nav.selectedIndex]).toMatchObject({
      type: "detail",
      detailKind: "pr",
    });
    const opened = send(model, key("p"));
    expect(opened.model.mode.type).toBe("PrMenu");
    expect(commandNames(opened)).toEqual(["wct/tui/FetchMergeSnapshot"]);
    const { token } = commandArgs<{ token: number }>(
      opened,
      "wct/tui/FetchMergeSnapshot",
    );

    const stale = send(
      opened.model,
      AppMessage.LoadedMergeSnapshot({
        token: token - 1,
        snapshot: mergeSnapshot(),
        error: null,
      }),
    ).model;
    expect(stale.prMenu?.state).toMatchObject({
      mergeCheck: { status: "refreshing" },
    });

    const ready = send(
      opened.model,
      AppMessage.LoadedMergeSnapshot({
        token,
        snapshot: mergeSnapshot(),
        error: null,
      }),
    ).model;
    const options = ready.prMenu ? prMenuOptions(ready.prMenu.state) : [];
    expect(options.map((option) => option.id)).toContain("merge");
  });

  test("merging rechecks eligibility, confirms, and reports the outcome", () => {
    const opened = send(withPr(), key("p"));
    const loaded = send(
      opened.model,
      AppMessage.LoadedMergeSnapshot({
        token: commandArgs<{ token: number }>(
          opened,
          "wct/tui/FetchMergeSnapshot",
        ).token,
        snapshot: mergeSnapshot(),
        error: null,
      }),
    ).model;
    const menu = loaded.prMenu;
    if (!menu) throw new Error("menu closed");
    const mergeIndex = prMenuOptions(menu.state).findIndex(
      (option) => option.id === "merge",
    );
    const checking = send(
      loaded,
      AppMessage.ClickedPrMenuOption({ index: mergeIndex }),
    );
    const check = commandArgs<{ token: number; purpose: string }>(
      checking,
      "wct/tui/FetchMergeSnapshot",
    );
    expect(check.purpose).toBe("confirm");

    const confirming = send(
      checking.model,
      AppMessage.CheckedMergeConfirmation({
        token: check.token,
        snapshot: mergeSnapshot(),
        error: null,
      }),
    ).model;
    expect(confirming.prMenu?.state.screen).toBe("confirm");

    const confirmIndex = confirming.prMenu
      ? prMenuOptions(confirming.prMenu.state).findIndex(
          (option) => option.id === "confirm",
        )
      : -1;
    const submitting = send(
      confirming,
      AppMessage.ClickedPrMenuOption({ index: confirmIndex }),
    );
    expect(commandNames(submitting)).toEqual(["wct/tui/SubmitMerge"]);
    expect(submitting.model.prMenu?.state.screen).toBe("submitting");
    // Escape cannot dismiss a submission in flight.
    expect(send(submitting.model, key("escape")).model.prMenu).not.toBeNull();

    const done = send(
      submitting.model,
      AppMessage.CompletedMerge({
        token: commandArgs<{ token: number }>(submitting, "wct/tui/SubmitMerge")
          .token,
        repoPath: REPO,
        outcome: "PR #7 merged",
        error: null,
      }),
    );
    expect(done.model.prMenu).toBeNull();
    expect(done.model.prOutcome).toBe("PR #7 merged");
    expect(done.model.mode.type).toBe("Expanded");
    expect(commandNames(done)).toEqual(["wct/tui/RefreshPrs"]);
  });

  test("changed eligibility returns to actions with a notice", () => {
    const opened = send(withPr(), key("p"));
    const token = commandArgs<{ token: number }>(
      opened,
      "wct/tui/FetchMergeSnapshot",
    ).token;
    const ready = send(
      opened.model,
      AppMessage.LoadedMergeSnapshot({
        token,
        snapshot: mergeSnapshot(),
        error: null,
      }),
    ).model;
    const mergeIndex = ready.prMenu
      ? prMenuOptions(ready.prMenu.state).findIndex((o) => o.id === "merge")
      : -1;
    const checking = send(
      ready,
      AppMessage.ClickedPrMenuOption({ index: mergeIndex }),
    );
    const changed = send(
      checking.model,
      AppMessage.CheckedMergeConfirmation({
        token: commandArgs<{ token: number }>(
          checking,
          "wct/tui/FetchMergeSnapshot",
        ).token,
        snapshot: { ...mergeSnapshot(), queueRequired: true },
        error: null,
      }),
    );
    expect(changed.model.prMenu?.state).toMatchObject({
      screen: "actions",
      notice: "PR eligibility or routing changed; choose the action again",
    });
    expect(commandNames(changed)).toEqual(["wct/tui/RefreshPrs"]);
  });
});

describe("agents view", () => {
  test("g toggles views and keeps the Worktrees selection", () => {
    const selected = selectFeature();
    const agents = send(selected, key("g")).model;
    expect(agents.agentsView).toBe(true);
    const back = send(agents, key("g")).model;
    expect(back.agentsView).toBe(false);
    expect(back.nav.selectedIndex).toBe(selected.nav.selectedIndex);
  });
});
