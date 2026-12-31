import { describe, expect, test } from "vitest";
import {
  RegistrationId,
  type WorkspaceIdentityKey,
  worktreeIdentityKey,
} from "../../../src/services/identities";
import type { WorkspaceCloseResult } from "../../../src/services/workspace-service";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import type { OperationRequest } from "../../../src/tui/app/operations";
import type { Transition } from "../../../src/tui/app/update/transition";
import {
  type LifecyclePhase,
  lifecyclePhaseLabel,
  workspaceIdentityKey,
} from "../../../src/tui/lifecycle";
import { isWorktreeEffectivelyExpanded } from "../../../src/tui/tree-helpers";
import type { RepoInfo } from "../../../src/tui/types";
import { prFacts } from "../../helpers/pr";
import { verifiedSession } from "../../helpers/session-projections";
import { tmuxClient } from "../../helpers/tmux-client";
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

const RUN = "wct/tui/RunWorkspaceOperation";
const FEATURE = `${REPO}-feature`;
const featureKey = workspaceIdentityKey(REPO, "feature");
const client = tmuxClient("outside");

function repoAt(
  repoPath: string,
  branches: readonly (
    string | { branch: string; path: string; isDetached?: boolean }
  )[],
  project = "demo",
): RepoInfo {
  return {
    id: RegistrationId(`registration:${repoPath}`),
    repoPath,
    project,
    profileNames: [],
    worktrees: branches.map((entry, index) => {
      const worktree =
        typeof entry === "string"
          ? {
              branch: entry,
              path: index === 0 ? repoPath : `${repoPath}-${entry}`,
            }
          : entry;
      return {
        ...worktree,
        isMainWorktree: index === 0,
        changedFiles: 0,
        sync: { ahead: 0, behind: 0 },
      };
    }),
  };
}

function requestOf(transition: Transition): OperationRequest {
  return commandArgs<{ request: OperationRequest }>(transition, RUN).request;
}

function keyOf(transition: Transition): WorkspaceIdentityKey {
  return commandArgs<{ key: WorkspaceIdentityKey }>(transition, RUN).key;
}

let scanSeq = 100;
function scanned(model: AppModel, repos: RepoInfo[]): AppModel {
  scanSeq += 1;
  return send(
    model,
    AppMessage.ReceivedRepos({ observed: { seq: scanSeq, repos } }),
  ).model;
}

function phase(
  model: AppModel,
  id: WorkspaceIdentityKey,
  next: LifecyclePhase,
): AppModel {
  return send(model, AppMessage.ChangedLifecyclePhase({ key: id, phase: next }))
    .model;
}

function finish(
  model: AppModel,
  id: WorkspaceIdentityKey,
  options: {
    messages?: string[];
    validated?: RepoInfo[] | null;
    followUp?: Parameters<typeof AppMessage.FinishedLifecycle>[0]["followUp"];
  } = {},
): Transition {
  return send(
    model,
    AppMessage.FinishedLifecycle({
      key: id,
      messages: options.messages ?? [],
      validated: options.validated ?? null,
      followUp: options.followUp ?? null,
    }),
  );
}

/** The tree as rows: project names, branches, and lifecycle rows. */
function layout(model: AppModel): string[] {
  const { rows, treeItems, filteredRepos } = derive(model);
  return rows.map((row) => {
    switch (row.kind) {
      case "repo":
        return `[${filteredRepos[treeItems[row.itemIndex]?.repoIndex ?? -1]?.project}]`;
      case "worktree": {
        const item = treeItems[row.itemIndex];
        const repoInfo = item ? filteredRepos[item.repoIndex] : undefined;
        const wt =
          item?.type === "worktree"
            ? repoInfo?.worktrees[item.worktreeIndex]
            : undefined;
        if (!repoInfo || !wt) return "?";
        const expanded = isWorktreeEffectivelyExpanded({
          expandedWorkspaceKeys: model.expandedWorkspaceKeys,
          lifecycle: model.lifecycle,
          repoPath: repoInfo.repoPath,
          branch: wt.branch,
          isDetached: wt.isDetached,
          worktreePath: wt.path,
        });
        return `${expanded ? "▼ " : ""}${wt.branch}`;
      }
      case "pending-workspace":
        return `+ ${row.branch}`;
      case "lifecycle-progress":
        return `└ ${lifecyclePhaseLabel(row.phase)}`;
      case "detail":
      case "detail-pr-cont":
        return `· ${treeItems[row.itemIndex]?.type === "detail" ? "detail" : "?"}`;
      case "confirmation":
      case "repo-empty":
      case "worktree-stats":
        return row.kind;
    }
  });
}

function selected(model: AppModel): string | undefined {
  const { treeItems, filteredRepos } = derive(model);
  const item = treeItems[model.nav.selectedIndex];
  if (!item) return undefined;
  const repoInfo = filteredRepos[item.repoIndex];
  if (item.type === "repo") return `[${repoInfo?.project}]`;
  const wt = repoInfo?.worktrees[item.worktreeIndex];
  return item.type === "worktree" ? wt?.branch : `${wt?.branch}:detail`;
}

/** Select a tree item by clicking its first row. */
function select(model: AppModel, itemIndex: number): AppModel {
  const rowIndex = derive(model).rows.findIndex(
    (row) => row.itemIndex === itemIndex,
  );
  return send(model, AppMessage.ClickedTreeRow({ itemIndex, rowIndex, at: 0 }))
    .model;
}

function openFromRepoRow(model: AppModel, branch: string): Transition {
  const opened = send(model, key("o")).model;
  expect(opened.mode.type).toBe("OpenModal");
  return send(
    opened,
    AppMessage.SubmittedOpenModal({
      result: { branch, existing: false, noAttach: false },
    }),
  );
}

function withFeaturePr(repos: RepoInfo[]): AppModel {
  const pr = prFacts({ number: 42, headRefName: "feature" });
  return loaded(repos, {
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
}

const blocked = (path = FEATURE) =>
  ({
    status: "blocked_by_changes",
    worktreePath: path,
  }) as WorkspaceCloseResult;

describe("lifecycle claims", () => {
  test("claims key by repository and checkout, never the project name", () => {
    const one = repoAt("/repos/one", ["main", "feature"]);
    const two = repoAt("/repos/two", ["main", "feature"]);
    // [one] main feature [two] main feature
    const start = (model: AppModel, itemIndex: number) =>
      send(select(model, itemIndex), key("space"));
    const first = start(loaded([one, two]), 2);
    const second = start(first.model, 5);
    const oneKey = keyOf(first);
    const twoKey = keyOf(second);
    expect(oneKey).toBe(
      worktreeIdentityKey("/repos/one", "/repos/one-feature"),
    );
    expect(twoKey).toBe(
      worktreeIdentityKey("/repos/two", "/repos/two-feature"),
    );
    for (const claimed of second.model.lifecycle.keys())
      expect(claimed).not.toContain("demo");

    let model = phase(second.model, oneKey, { _tag: "CopyingFiles" });
    model = phase(model, twoKey, { _tag: "StartingTmuxSession" });
    expect(model.lifecycle.get(oneKey)?.phase._tag).toBe("CopyingFiles");
    expect(model.lifecycle.get(twoKey)?.phase._tag).toBe("StartingTmuxSession");

    // The same Workspace is refused; finishing one leaves the other.
    const again = send(model, key("space"));
    expect(again.commands).toEqual([]);
    expect(again.model.actionError?.message).toBe(
      "'feature' is busy (Starting tmux session…)",
    );
    const done = finish(model, oneKey).model;
    expect([...done.lifecycle.keys()]).toEqual([twoKey]);
    expect(commandNames(start(done, 2))).toEqual([RUN]);
  });

  test("detached checkouts claim and cancel their waits independently", () => {
    const detached = repoAt("/repos/one", [
      "main",
      { branch: "(detached)", isDetached: true, path: "/worktrees/a" },
      { branch: "(detached)", isDetached: true, path: "/worktrees/b" },
    ]);
    const first = send(loaded([detached]), ...keys("down", "down", "space"));
    const second = send(first.model, key("down"), key("space"));
    expect(requestOf(first).entry.isDetached).toBe(true);
    const aKey = keyOf(first);
    const bKey = keyOf(second);
    expect(aKey).not.toBe(bKey);
    expect(second.model.lifecycle.size).toBe(2);

    const waiting = {
      _tag: "Waiting",
      mainRepoPath: "/repos/one",
      branch: "(detached)",
    } as const;
    const model = phase(phase(second.model, aKey, waiting), bKey, waiting);
    expect(selected(model)).toBe("(detached)");
    const cancelled = send(model, key("escape"));
    expect(commandNames(cancelled)).toEqual(["wct/tui/CancelWait"]);
    expect(
      commandArgs<{ key: string }>(cancelled, "wct/tui/CancelWait"),
    ).toEqual({ key: bKey });
  });

  test("a busy Workspace stays selectable, shows progress expanded without details, and refuses actions", () => {
    const repos = [repo(["main", "feature", "zeta"])];
    // Expand feature so its PR detail row is visible.
    const expanded = send(
      withFeaturePr(repos),
      ...keys("down", "down", "right"),
    ).model;
    expect(layout(expanded)).toEqual([
      "[demo]",
      "main",
      "▼ feature",
      "· detail",
      "zeta",
    ]);
    // Collapse again, so the stored preference is "collapsed".
    const collapsed = send(expanded, key("left")).model;
    expect(collapsed.expandedWorkspaceKeys.size).toBe(0);

    const started = send(collapsed, key("space"));
    const id = keyOf(started);
    let model = phase(started.model, id, {
      _tag: "RunningSetup",
      name: "install",
    });
    expect(layout(model)).toEqual([
      "[demo]",
      "main",
      "▼ feature",
      "└ Setup: install…",
      "zeta",
    ]);
    expect(selected(model)).toBe("feature");

    for (const name of ["space", "d", "c", "u", "right", "left"]) {
      const refused = send(model, key(name));
      expect(refused.commands).toEqual([]);
      expect(refused.model.mode.type).toBe("Navigate");
      expect(refused.model.expandedWorkspaceKeys.size).toBe(0);
    }
    expect(send(model, key("d")).model.actionError?.message).toBe(
      "'feature' is busy (Setup: install…)",
    );

    // A double-click during the lifecycle writes no expansion preference.
    const rowIndex = derive(model).rows.findIndex(
      (row) => row.kind === "worktree" && row.itemIndex === 2,
    );
    model = send(
      model,
      AppMessage.ClickedTreeRow({ itemIndex: 2, rowIndex, at: 1000 }),
      AppMessage.ClickedTreeRow({ itemIndex: 2, rowIndex, at: 1100 }),
    ).model;
    expect(model.expandedWorkspaceKeys.size).toBe(0);

    // A poll mid-operation keeps the forced presentation.
    model = scanned(model, repos);
    expect(layout(model)).toContain("└ Setup: install…");

    const failed = finish(model, id, { messages: ["setup failed"] }).model;
    expect(layout(failed)).toEqual(["[demo]", "main", "feature", "zeta"]);
    expect(failed.actionError?.message).toBe("setup failed");
  });

  test("a lifecycle hiding the selected detail row moves the cursor to its Workspace", () => {
    const repos = [repo(["main", "feature", "zeta"])];
    const onPr = send(
      withFeaturePr(repos),
      ...keys("down", "down", "right", "down"),
    ).model;
    expect(selected(onPr)).toBe("feature:detail");

    const closing = send(onPr, key("c"), key("enter"));
    expect(commandNames(closing)).toEqual([RUN]);
    // The confirmation stays anchored below the Workspace until the client
    // moves away.
    expect(
      layout(closing.model).filter((line) => line !== "confirmation"),
    ).toEqual([
      "[demo]",
      "main",
      "▼ feature",
      "└ Preparing Workspace…",
      "zeta",
    ]);
    expect(selected(closing.model)).toBe("feature");
  });
});

describe("Open lifecycle", () => {
  test("shows an inert Pending Workspace until Git discovers the checkout", () => {
    const opened = openFromRepoRow(loaded([repo(["main"])]), "feature/new");
    expect(opened.model.mode.type).toBe("Navigate");
    expect(requestOf(opened)).toMatchObject({
      kind: "open",
      result: { branch: "feature/new" },
    });
    const id = keyOf(opened);
    expect(id).toBe(workspaceIdentityKey(REPO, "feature/new"));
    expect(layout(opened.model)).toEqual([
      "[demo]",
      "main",
      "+ feature/new",
      "└ Preparing Workspace…",
    ]);
    // The pending rows cannot be selected.
    expect(selected(send(opened.model, ...keys("down", "down")).model)).toBe(
      "main",
    );

    const creating = phase(opened.model, id, { _tag: "CreatingWorktree" });
    expect(layout(creating)).toContain("└ Creating worktree…");
    expect(layout(creating)).not.toContain("└ Preparing Workspace…");
  });

  test("validation finding no checkout removes the Pending Workspace and then reports", () => {
    const repos = [repo(["main"])];
    const opened = openFromRepoRow(loaded(repos), "feature/new");
    const id = keyOf(opened);
    let model = phase(opened.model, id, { _tag: "Validating" });
    model = scanned(model, repos);
    expect(layout(model)).toContain("└ Validating Workspace…");
    expect(model.actionError).toBeNull();

    const done = finish(model, id, {
      messages: ["worktree add failed"],
      validated: repos,
    });
    expect(layout(done.model)).toEqual(["[demo]", "main"]);
    expect(done.model.actionError?.message).toBe("worktree add failed");
    expect(done.model.expandedWorkspaceKeys.size).toBe(0);
    expect(commandNames(done)).toEqual([
      "wct/tui/ScanSessions",
      "wct/tui/DiscoverClients",
    ]);
  });

  test("a discovered checkout replaces the Pending Workspace and stays expanded after a failure", () => {
    const opened = openFromRepoRow(loaded([repo(["main"])]), "feature/new");
    const id = keyOf(opened);
    const discovered = [repo(["main", "feature/new"])];
    let model = phase(opened.model, id, { _tag: "CreatingWorktree" });
    // Validation discovers the worktree before the entry ends.
    model = scanned(phase(model, id, { _tag: "Validating" }), discovered);
    expect(layout(model)).toEqual([
      "[demo]",
      "main",
      "▼ feature/new",
      "└ Validating Workspace…",
    ]);

    const done = finish(model, id, {
      messages: ["setup command failed"],
      validated: discovered,
    }).model;
    expect(layout(done)).toEqual(["[demo]", "main", "▼ feature/new"]);
    expect(done.actionError?.message).toBe("setup command failed");
    // The discovered Workspace, unlike the Pending Workspace, is selectable.
    expect(selected(send(done, ...keys("down", "down")).model)).toBe(
      "feature/new",
    );
  });

  test("a successful open expands only the discovered Workspace, and collapsing it sticks", () => {
    const other = repoAt("/repos/other", ["feature/new"]);
    const opened = openFromRepoRow(
      loaded([repo(["main"]), other]),
      "feature/new",
    );
    const discovered = [repo(["main", "feature/new"]), other];
    const model = scanned(opened.model, discovered);
    const done = finish(model, keyOf(opened), { validated: discovered }).model;
    expect(layout(done)).toEqual([
      "[demo]",
      "main",
      "▼ feature/new",
      "[demo]",
      "feature/new",
    ]);

    const collapsed = send(done, ...keys("down", "down", "left")).model;
    expect(selected(collapsed)).toBe("feature/new");
    expect(layout(scanned(collapsed, discovered))).toEqual([
      "[demo]",
      "main",
      "feature/new",
      "[demo]",
      "feature/new",
    ]);
  });

  test("pending and existing checkouts keep one sorted order as Git discovers them", () => {
    const existing = ["main", "feature/existing"];
    let model = loaded([repo(existing)]);
    const alpha = openFromRepoRow(model, "feature/alpha");
    const zulu = openFromRepoRow(alpha.model, "feature/zulu");
    model = zulu.model;
    const order = (current: AppModel) =>
      layout(current).filter((line) => line.includes("feature/"));
    const expected = ["+ feature/alpha", "feature/existing", "+ feature/zulu"];
    expect(order(model)).toEqual(expected);

    // Zulu's checkout appears first; it stays in place, now as a Workspace.
    model = scanned(model, [
      repo(["main", "feature/existing", "feature/zulu"]),
    ]);
    expect(order(model)).toEqual([
      "+ feature/alpha",
      "feature/existing",
      "▼ feature/zulu",
    ]);
    model = finish(model, keyOf(alpha), { messages: ["alpha failed"] }).model;
    model = finish(model, keyOf(zulu), { messages: ["zulu failed"] }).model;
    expect(order(model)).toEqual(["feature/existing", "feature/zulu"]);
  });

  test("Escape cancels a pending Open wait only from the tree", () => {
    const opened = openFromRepoRow(loaded([repo(["main"])]), "feature/waiting");
    const id = keyOf(opened);
    const waiting = phase(opened.model, id, {
      _tag: "Waiting",
      mainRepoPath: REPO,
      branch: "feature/waiting",
    });

    // Escape first closes the shortcuts overlay.
    const shortcuts = send(waiting, key("?")).model;
    expect(shortcuts.mode.type).toBe("Shortcuts");
    const closed = send(shortcuts, key("escape"));
    expect(closed.commands).toEqual([]);
    expect(closed.model.mode.type).toBe("Navigate");

    const cancelled = send(closed.model, key("escape"));
    expect(commandNames(cancelled)).toEqual(["wct/tui/CancelWait"]);
    expect(
      commandArgs<{ key: string }>(cancelled, "wct/tui/CancelWait"),
    ).toEqual({ key: id });
    // The entry stays until its operation reports back.
    expect(cancelled.model.lifecycle.has(id)).toBe(true);
  });

  test("Start and Open hand off after only their own progress is gone, deferring their messages", () => {
    const other = repoAt("/repos/other", ["main"], "beta");
    let model = loaded([repo(["main"]), other], { client });
    const start = send(model, key("down"), key("space"));
    expect(requestOf(start)).toMatchObject({ kind: "up", autoSwitch: true });
    const open = openFromRepoRow(send(start.model, key("down")).model, "main");
    model = open.model;
    const progress = (current: AppModel) =>
      layout(current).filter((line) => line.startsWith("└"));
    expect(progress(model)).toHaveLength(2);

    const handoff = (sessionName: string, mainRepoPath: string) =>
      ({
        type: "handoff",
        sessionName,
        target: {
          mainRepoPath,
          worktreePath: mainRepoPath,
          branch: "main",
        },
        wording: { action: "start", completed: "Started" },
      }) as const;
    const started = finish(model, keyOf(start), {
      messages: ["Optional setup failed: install"],
      followUp: handoff("demo-main", REPO),
    });
    expect(progress(started.model)).toHaveLength(1);
    expect(started.model.actionError).toBeNull();
    expect(commandNames(started)).toEqual([
      "wct/tui/ScanSessions",
      "wct/tui/DiscoverClients",
      "wct/tui/HandOffSession",
    ]);
    expect(
      commandArgs<{ messages: string[] }>(started, "wct/tui/HandOffSession")
        .messages,
    ).toEqual(["Optional setup failed: install"]);

    const opened = finish(started.model, keyOf(open), {
      followUp: handoff("beta-main", "/repos/other"),
    });
    expect(progress(opened.model)).toEqual([]);
    expect(opened.model.work).toBe(2);

    const reported = send(
      opened.model,
      AppMessage.CompletedHandoff({
        messages: [
          "Optional setup failed: install",
          "Started session 'demo-main', but failed to switch client",
        ],
      }),
      AppMessage.CompletedHandoff({ messages: [] }),
    ).model;
    expect(reported.work).toBe(0);
    expect(reported.actionError?.message).toBe(
      "Optional setup failed: install\nStarted session 'demo-main', but failed to switch client",
    );
  });
});

describe("lifecycle viewport reveal", () => {
  const tall = () =>
    repo([
      "main",
      ...Array.from(
        { length: 20 },
        (_, index) => `feature/${String(index).padStart(2, "0")}`,
      ),
    ]);
  const short = (repos: RepoInfo[]) =>
    send(loaded(repos), AppMessage.ResizedTerminal({ width: 80, height: 14 }))
      .model;
  const visible = (model: AppModel) => {
    const { scrollOffset, viewportRows } = derive(model);
    return layout(model).slice(scrollOffset, scrollOffset + viewportRows);
  };

  test("reveals an off-screen lifecycle once, and later phases never move the viewport", () => {
    const before = short([tall()]);
    expect(derive(before).scrollOffset).toBe(0);
    expect(visible(before)).not.toContain("feature/19");

    const opened = openFromRepoRow(before, "feature/new");
    const id = keyOf(opened);
    let model = opened.model;
    const window = visible(model);
    // A minimal nudge: the progress row is the bottom-most visible row.
    expect(window.at(-1)).toBe("└ Preparing Workspace…");
    expect(window.at(-2)).toBe("+ feature/new");
    const revealed = derive(model).scrollOffset;
    expect(revealed).toBeGreaterThan(0);

    model = phase(model, id, { _tag: "CreatingWorktree" });
    expect(derive(model).scrollOffset).toBe(revealed);

    model = send(model, AppMessage.ScrolledTree({ delta: -4 })).model;
    const scrolled = derive(model).scrollOffset;
    expect(scrolled).toBe(revealed - 4);
    model = phase(model, id, { _tag: "RunningSetup", name: "install" });
    expect(derive(model).scrollOffset).toBe(scrolled);

    // A refresh discovers the worktree while setup runs.
    const discovered = [tall()];
    discovered[0]?.worktrees.push({
      branch: "feature/new",
      path: `${REPO}-feature/new`,
      isMainWorktree: false,
      changedFiles: 0,
      sync: { ahead: 0, behind: 0 },
    });
    model = scanned(model, discovered);
    expect(derive(model).scrollOffset).toBe(scrolled);
    model = finish(model, id, { validated: discovered }).model;
    expect(derive(model).scrollOffset).toBe(scrolled);
    expect(layout(model).some((line) => line.startsWith("└"))).toBe(false);
  });

  test("a lifecycle that starts in view leaves the viewport alone", () => {
    let model = short([tall()]);
    model = send(model, AppMessage.ScrolledTree({ delta: 4 })).model;
    expect(derive(model).scrollOffset).toBe(4);
    const rowIndex = 7;
    const itemIndex = derive(model).rows[rowIndex]?.itemIndex;
    if (typeof itemIndex !== "number") throw new Error("no item row");
    model = send(
      model,
      AppMessage.ClickedTreeRow({ itemIndex, rowIndex, at: 0 }),
      key("u"),
    ).model;
    expect(model.mode.type).toBe("UpModal");
    const started = send(
      model,
      AppMessage.SubmittedUpModal({ autoSwitch: false }),
    );
    expect(commandNames(started)).toEqual([RUN]);
    expect(derive(started.model).scrollOffset).toBe(4);
    expect(visible(started.model)).toContain("└ Preparing Workspace…");
  });

  test("a lifecycle hidden by the active search renders nothing and moves nothing", () => {
    const opened = openFromRepoRow(short([tall()]), "feature/new");
    const searching = send(
      opened.model,
      key("/"),
      AppMessage.UpdatedSearch({ value: "zzz-no-match" }),
    ).model;
    expect(layout(searching)).toEqual([]);
    const after = phase(searching, keyOf(opened), {
      _tag: "CreatingWorktree",
    });
    expect(layout(after)).toEqual([]);
    expect(after.nav).toEqual(searching.nav);
  });
});

describe("close lifecycle", () => {
  function blockedForce(model: AppModel): AppModel {
    const submitted = send(model, key("c"), key("enter"));
    const moved = send(
      submitted.model,
      AppMessage.MovedClientAway({ key: keyOf(submitted) }),
    ).model;
    return finish(moved, keyOf(submitted), {
      followUp: { type: "close-blocked", result: blocked() },
    }).model;
  }

  test.each(["normal", "force"] as const)(
    "cancelling the %s confirmation leaves the Workspace selected and closable",
    (kind) => {
      const start = send(loaded(), ...keys("down", "down")).model;
      const confirming =
        kind === "normal" ? send(start, key("c")).model : blockedForce(start);
      expect(confirming.mode.type).toBe(
        kind === "normal" ? "ConfirmClose" : "ConfirmCloseForce",
      );
      expect(confirming.lifecycle.size).toBe(0);

      const cancelled = send(confirming, key("escape"));
      expect(cancelled.commands).toEqual([]);
      expect(cancelled.model.mode.type).toBe("Navigate");
      expect(selected(cancelled.model)).toBe("feature");
      expect(send(cancelled.model, key("c")).model.mode.type).toBe(
        "ConfirmClose",
      );
    },
  );

  test("confirming force retries the blocked removal as a new lifecycle", () => {
    const force = blockedForce(send(loaded(), ...keys("down", "down")).model);
    const retried = send(force, key("enter"));
    expect(commandNames(retried)).toEqual([RUN]);
    expect(requestOf(retried)).toMatchObject({
      kind: "close",
      force: true,
      previousClose: blocked(),
    });
    expect(layout(retried.model)).toContain("└ Preparing Workspace…");
  });

  test("closes of distinct Workspaces run together; a blocked earlier close only reports", () => {
    const repos = [repo(["main", "feature", "zeta"])];
    const first = send(loaded(repos), ...keys("down", "down", "c", "enter"));
    const firstKey = keyOf(first);
    let model = send(
      first.model,
      AppMessage.MovedClientAway({ key: firstKey }),
    ).model;

    const second = send(model, key("down"), key("c"));
    expect(second.model.mode).toMatchObject({
      type: "ConfirmClose",
      branch: "zeta",
    });
    const confirmed = send(second.model, key("enter"));
    expect(commandNames(confirmed)).toEqual([RUN]);
    const secondKey = keyOf(confirmed);
    model = phase(confirmed.model, secondKey, { _tag: "RemovingWorktree" });
    expect(model.lifecycle.size).toBe(2);

    model = finish(model, firstKey, {
      followUp: { type: "close-blocked", result: blocked() },
    }).model;
    expect(model.mode).toMatchObject({ type: "ConfirmClose", branch: "zeta" });
    expect(model.actionError?.message).toBe(
      "Worktree 'feature' has uncommitted changes — press c to close it with force",
    );
    expect(layout(model)).toContain("└ Removing worktree…");

    const remaining = [repo(["main", "feature"])];
    model = scanned(model, remaining);
    model = send(model, AppMessage.MovedClientAway({ key: secondKey })).model;
    model = finish(model, secondKey, { validated: remaining }).model;
    expect(model.lifecycle.size).toBe(0);
    expect(layout(model)).toEqual(["[demo]", "main", "feature"]);
  });

  test("a blocked close offers force after the user cancels another confirmation", () => {
    const repos = [repo(["main", "feature", "zeta"])];
    const first = send(loaded(repos), ...keys("down", "down", "c", "enter"));
    let model = send(
      first.model,
      AppMessage.MovedClientAway({ key: keyOf(first) }),
    ).model;
    model = send(model, ...keys("down", "c", "escape")).model;
    expect(model.mode.type).toBe("Navigate");

    model = finish(model, keyOf(first), {
      followUp: { type: "close-blocked", result: blocked() },
    }).model;
    expect(model.mode).toMatchObject({
      type: "ConfirmCloseForce",
      branch: "feature",
    });
  });

  test("down confirmation returns to the Expanded Workspace once the client moves", () => {
    const expanded = send(loaded(), ...keys("down", "down", "right")).model;
    const confirming = send(expanded, key("d")).model;
    expect(confirming.mode).toMatchObject({
      type: "ConfirmDown",
      branch: "feature",
      worktreePath: FEATURE,
    });
    expect(confirming.returnModes.confirmDown).toEqual({
      type: "Expanded",
      workspaceKey: featureKey,
    });
    expect(send(loaded(), key("d")).model.mode.type).toBe("Navigate");

    const submitted = send(confirming, key("enter"));
    expect(requestOf(submitted)).toMatchObject({
      kind: "down",
      worktreePath: FEATURE,
    });
    const moved = send(
      submitted.model,
      AppMessage.MovedClientAway({ key: keyOf(submitted) }),
    ).model;
    expect(moved.mode).toEqual({ type: "Expanded", workspaceKey: featureKey });
    expect(moved.confirmPending).toBeNull();
    expect(selected(moved)).toBe("feature");
  });
});

describe("Space", () => {
  const withSession = (overrides: Partial<AppModel> = {}) =>
    loaded([repo()], {
      sessions: [
        verifiedSession({
          mainRepoPath: REPO,
          worktreePath: FEATURE,
          branch: "feature",
        }),
      ],
      ...overrides,
    });

  test("switches to an existing session only with a client", () => {
    const noClient = send(withSession(), ...keys("down", "down", "space"));
    expect(noClient.commands).toEqual([]);
    expect(noClient.model.lifecycle.size).toBe(0);

    const switched = send(
      withSession({ client }),
      ...keys("down", "down", "space"),
    );
    expect(commandNames(switched)).toEqual(["wct/tui/SwitchToSession"]);
    expect(
      commandArgs<{ target: unknown }>(switched, "wct/tui/SwitchToSession")
        .target,
    ).toEqual({ mainRepoPath: REPO, worktreePath: FEATURE, branch: "feature" });
    expect(switched.model.work).toBe(1);
    const failed = send(
      switched.model,
      AppMessage.CompletedSessionSwitch({ error: "switch failed" }),
    ).model;
    expect(failed.work).toBe(0);
    expect(failed.actionError?.message).toBe("switch failed");
  });

  test("starts a Workspace without a session, switching only when a client exists", () => {
    const alone = send(loaded(), ...keys("down", "down", "space"));
    expect(requestOf(alone)).toMatchObject({
      kind: "up",
      worktreePath: FEATURE,
      autoSwitch: false,
    });
    const attached = send(
      loaded([repo()], { client }),
      ...keys("down", "down", "space"),
    );
    expect(requestOf(attached)).toMatchObject({ autoSwitch: true });
  });
});

describe("modal preparation", () => {
  test("Open captures the selection's base and return mode", () => {
    const configured = repo();
    const base = { ...configured, profileNames: ["dev", "ci"] };
    const expanded = send(
      loaded([base]),
      ...keys("down", "down", "right"),
    ).model;
    const opened = send(expanded, key("o")).model;
    expect(opened.mode.type).toBe("OpenModal");
    expect(opened.openModal).toMatchObject({
      base: "feature",
      profileNames: ["dev", "ci"],
      project: "demo",
      repoPath: REPO,
    });
    expect(opened.returnModes.modal).toEqual({
      type: "Expanded",
      workspaceKey: featureKey,
    });
    expect(send(opened, AppMessage.CancelledOpenModal()).model.mode).toEqual({
      type: "Expanded",
      workspaceKey: featureKey,
    });

    // A repository row has no branch to base on.
    expect(send(loaded([base]), key("o")).model.openModal?.base).toBe("");
    // A configured base wins from either row.
    const upstream = { ...base, baseBranch: "upstream/main" };
    for (const at of [[], ["down", "down"]])
      expect(
        send(loaded([upstream]), ...keys(...at), key("o")).model.openModal
          ?.base,
      ).toBe("upstream/main");
  });

  test("Up captures the Workspace and return mode, and submits with the chosen options", () => {
    const slashed = {
      ...repo(),
      project: "myorg/webapp",
      profileNames: ["dev"],
    };
    expect(send(loaded([slashed]), key("u")).model.mode.type).toBe("Navigate");

    const expanded = send(
      loaded([slashed]),
      ...keys("down", "down", "right"),
    ).model;
    const opened = send(expanded, key("u")).model;
    expect(opened.mode).toMatchObject({
      type: "UpModal",
      worktreePath: FEATURE,
      workspaceKey: featureKey,
      repoPath: REPO,
      branch: "feature",
      project: "myorg/webapp",
      profileNames: ["dev"],
    });
    const submitted = send(
      opened,
      AppMessage.SubmittedUpModal({ profile: "dev", autoSwitch: true }),
    );
    expect(submitted.model.mode).toEqual({
      type: "Expanded",
      workspaceKey: featureKey,
    });
    expect(requestOf(submitted)).toMatchObject({
      kind: "up",
      worktreePath: FEATURE,
      profile: "dev",
      autoSwitch: true,
    });
    expect(keyOf(submitted)).toBe(worktreeIdentityKey(REPO, FEATURE));

    // A late submission after the modal closed does nothing.
    expect(
      send(submitted.model, AppMessage.SubmittedUpModal({ autoSwitch: false }))
        .commands,
    ).toEqual([]);
  });

  test("Up refuses a Workspace under an active lifecycle", () => {
    const started = send(loaded(), ...keys("down", "down", "space"));
    const busy = phase(started.model, keyOf(started), {
      _tag: "RunningSetup",
      name: "install",
    });
    const refused = send(busy, key("u")).model;
    expect(refused.mode.type).toBe("Navigate");
    expect(refused.actionError?.message).toBe(
      "'feature' is busy (Setup: install…)",
    );
  });

  test("Add Project registers with a name only when it was edited", () => {
    const expanded = send(loaded(), ...keys("down", "down", "right")).model;
    const opened = send(expanded, key("a")).model;
    expect(opened.mode.type).toBe("AddProjectModal");

    const submit = (nameManuallyEdited: boolean) =>
      send(
        opened,
        AppMessage.SubmittedAddProjectModal({
          path: "/home/user/proj",
          name: "proj",
          nameManuallyEdited,
        }),
      );
    const derived = submit(false);
    expect(derived.model.mode).toEqual({
      type: "Expanded",
      workspaceKey: featureKey,
    });
    expect(commandArgs<object>(derived, "wct/tui/RegisterProject")).toEqual({
      path: "/home/user/proj",
    });
    expect(
      commandArgs<object>(submit(true), "wct/tui/RegisterProject"),
    ).toEqual({ path: "/home/user/proj", name: "proj" });
    // A second Submit press delivered after the modal closed registers nothing.
    expect(
      send(
        derived.model,
        AppMessage.SubmittedAddProjectModal({
          path: "/home/user/proj",
          name: "proj",
          nameManuallyEdited: false,
        }),
      ).commands,
    ).toEqual([]);

    const failed = send(
      derived.model,
      AppMessage.CompletedProjectRegistration({
        path: "/home/user/proj",
        error: "already registered",
      }),
    ).model;
    expect(failed.work).toBe(0);
    expect(failed.actionError?.message).toBe("already registered");
  });
});

describe("project removal", () => {
  test("refuses while any of the project's Workspaces is busy, even when filtered out", () => {
    const started = send(loaded(), ...keys("down", "down", "space"));
    const searching = send(
      started.model,
      key("/"),
      AppMessage.UpdatedSearch({ value: "main" }),
      key("enter"),
    ).model;
    expect(layout(searching)).toEqual(["[demo]", "main"]);
    const refused = send(searching, key("up"), key("delete"));
    expect(refused.model.mode.type).toBe("Navigate");
    expect(refused.model.actionError?.message).toBe(
      "'feature' is busy (Preparing Workspace…)",
    );
  });

  test("shows removal progress if a scan drops the last project before completion", () => {
    const submitted = send(loaded(), key("delete"), key("enter"));
    const missing = scanned(submitted.model, []);
    expect(derive(missing).removalStatus).toBe("Removing project demo…");
    const { keys: claims } = commandArgs<{ keys: WorkspaceIdentityKey[] }>(
      submitted,
      "wct/tui/RemoveProject",
    );
    const done = send(
      missing,
      AppMessage.CompletedProjectRemoval({
        repoPath: REPO,
        keys: claims,
        error: null,
        warnings: [],
      }),
    ).model;
    expect(derive(done).removalStatus).toBeNull();
    expect(done.mode.type).toBe("Navigate");
    expect(derive(done).viewportRows).toBe(derive(missing).viewportRows + 1);
  });

  test("replacement invalidates an unsubmitted removal but keeps a submitted wait cancellable", () => {
    const replacement = { ...repo(), id: RegistrationId("new") };
    const dialog = send(loaded(), key("delete")).model;
    expect(scanned(dialog, [replacement]).mode.type).toBe("Navigate");
    const submitted = send(dialog, key("enter"));
    const { keys: claims } = commandArgs<{ keys: WorkspaceIdentityKey[] }>(
      submitted,
      "wct/tui/RemoveProject",
    );
    const [first] = claims;
    if (!first) throw new Error("no claim");
    const waiting = phase(submitted.model, first, {
      _tag: "Waiting",
      mainRepoPath: REPO,
      branch: "main",
    });
    const missing = scanned(waiting, []);
    expect(derive(missing).removalStatus).toBe(
      "Esc cancels wait · Removing project demo…",
    );
    expect(derive(missing).viewportRows).toBe(derive(waiting).viewportRows - 1);
    expect(commandNames(send(missing, key("escape")))).toEqual([
      "wct/tui/CancelWait",
    ]);
    const refreshed = scanned(missing, [replacement]);
    expect(derive(refreshed).removalStatus).toBeNull();
    expect(refreshed.mode).toBe(dialog.mode);
    expect(refreshed.confirmPending).toBe(dialog.mode);
    expect(derive(refreshed).confirmationAnchorItemIndex).toBe(0);
    expect(commandNames(send(refreshed, key("escape")))).toEqual([
      "wct/tui/CancelWait",
    ]);
    const completed = AppMessage.CompletedProjectRemoval({
      repoPath: REPO,
      keys: claims,
      error: "Registration changed",
      warnings: [],
    });
    const done = send(refreshed, completed).model;
    expect(done.mode.type).toBe("Navigate");
    expect(done.confirmPending).toBeNull();
    expect(done.lifecycle.size).toBe(0);
    expect(done.work).toBe(0);
    const newer = send(loaded([replacement]), key("delete")).model.mode;
    const moved = send(
      { ...refreshed, mode: newer, confirmPending: null },
      completed,
    ).model;
    expect(moved.mode).toBe(newer);
  });

  test("Escape cancels a pending removal's wait but neither Escape nor a click dismisses it", () => {
    const submitted = send(loaded(), key("delete"), key("enter"));
    const [mainKey] = commandArgs<{ keys: WorkspaceIdentityKey[] }>(
      submitted,
      "wct/tui/RemoveProject",
    ).keys;
    if (!mainKey) throw new Error("no claim");
    expect(
      send(submitted.model, AppMessage.ClickedCancelConfirm()).commands,
    ).toEqual([]);

    const waiting = phase(submitted.model, mainKey, {
      _tag: "Waiting",
      mainRepoPath: REPO,
      branch: "main",
    });
    for (const cancel of [key("escape"), AppMessage.ClickedCancelConfirm()]) {
      const cancelled = send(waiting, cancel);
      expect(commandNames(cancelled)).toEqual(["wct/tui/CancelWait"]);
      expect(cancelled.model.mode.type).toBe("ConfirmRemoveProject");
    }
  });
});

describe("quit", () => {
  test("quit waits through validation and the follow-up handoff", () => {
    const started = send(
      loaded([repo()], { client }),
      ...keys("down", "down", "space"),
    );
    const quitting = send(started.model, key("q")).model;
    const validating = phase(quitting, keyOf(started), { _tag: "Validating" });

    const handoff = finish(validating, keyOf(started), {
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
    });
    expect(handoff.model.lifecycle.size).toBe(0);
    expect(commandNames(handoff)).toEqual([
      "wct/tui/ScanSessions",
      "wct/tui/DiscoverClients",
      "wct/tui/HandOffSession",
    ]);

    const done = send(
      handoff.model,
      AppMessage.CompletedHandoff({
        messages: [
          "Started session 'demo-feature', but failed to switch client",
        ],
      }),
    );
    expect(commandNames(done)).toEqual(["OpenTuiCommand.quit"]);
    expect(done.model.reports).toEqual([
      "Started session 'demo-feature', but failed to switch client",
    ]);
  });

  test("quit drains direct work and refuses new mutations", () => {
    const opened = send(loaded(), key("a")).model;
    const registering = send(
      opened,
      AppMessage.SubmittedAddProjectModal({
        path: "/home/user/proj",
        name: "proj",
        nameManuallyEdited: false,
      }),
    ).model;
    const quitting = send(registering, key("q"));
    expect(commandNames(quitting)).toEqual(["wct/tui/CancelAllWaits"]);
    // Repeated quit and further mutations issue nothing.
    expect(send(quitting.model, key("q")).commands).toEqual([]);
    expect(
      send(
        send(quitting.model, key("a")).model,
        AppMessage.SubmittedAddProjectModal({
          path: "/other",
          name: "other",
          nameManuallyEdited: false,
        }),
      ).commands,
    ).toEqual([]);

    const done = send(
      quitting.model,
      AppMessage.CompletedProjectRegistration({
        path: "/home/user/proj",
        error: null,
      }),
    );
    expect(commandNames(done)).toEqual(["OpenTuiCommand.quit"]);
    expect(done.model.reports).toEqual([
      "Registered project at '/home/user/proj'",
    ]);
  });
});
