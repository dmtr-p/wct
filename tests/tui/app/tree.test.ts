import { describe, expect, test } from "vitest";
import {
  RegistrationId,
  worktreeIdentityKey,
} from "../../../src/services/identities";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import { update } from "../../../src/tui/app/update";
import { copyFor } from "../../../src/tui/confirm";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
import { worktreeLabel } from "../../../src/tui/tree-helpers";
import { Mode, type RepoInfo } from "../../../src/tui/types";
import {
  clampListScrollOffset,
  scrollToRevealListItem,
} from "../../../src/tui/utils/list-scroll";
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

const BRANCH = "feature/shared";
const A = "/tmp/wct-tree/a";
const B = "/tmp/wct-tree/b";

function project(
  repoPath: string,
  id: string,
  branches: readonly string[],
  name = "org/shared",
): RepoInfo {
  return {
    id: RegistrationId(id),
    repoPath,
    project: name,
    profileNames: [],
    worktrees: branches.map((branch, index) => ({
      branch,
      path: `${repoPath}-wt-${index}`,
      isMainWorktree: false,
      changedFiles: 0,
      sync: { ahead: 0, behind: 0 },
    })),
  };
}

/** Two registrations whose display names and branches collide. */
const twins = (name = "org/shared") => [
  project(A, "repo-a", [BRANCH], name),
  project(B, "repo-b", [BRANCH], name),
];
const keyA = workspaceIdentityKey(A, BRANCH);
const keyB = workspaceIdentityKey(B, BRANCH);

let seq = 10;
const scanned = (repos: RepoInfo[]) =>
  AppMessage.ReceivedRepos({ observed: { seq: ++seq, repos } });

function resized(model: AppModel, width: number, height: number) {
  return send(model, AppMessage.ResizedTerminal({ width, height })).model;
}

function tall(count: number, height: number, width = 80): AppModel {
  const branches = [
    "main",
    ...Array.from({ length: count }, (_, i) => `feature/${i}`),
  ];
  return resized(loaded([repo(branches)]), width, height);
}

function selectedBranch(model: AppModel): string | undefined {
  const { treeItems, filteredRepos } = derive(model);
  const item = treeItems[model.nav.selectedIndex];
  if (item?.type !== "worktree") return undefined;
  return filteredRepos[item.repoIndex]?.worktrees[item.worktreeIndex]?.branch;
}

/** Whether the selected item has a row inside the viewport. */
function selectionVisible(model: AppModel): boolean {
  const { rows, scrollOffset, viewportRows } = derive(model);
  return rows
    .slice(scrollOffset, scrollOffset + viewportRows)
    .some((row) => row.itemIndex === model.nav.selectedIndex);
}

function rowOf(model: AppModel, itemIndex: number): number {
  return derive(model).rows.findIndex((row) => row.itemIndex === itemIndex);
}

let clock = 10_000;
/** Two presses on one row within the double-click interval. */
function doubleClick(model: AppModel, itemIndex: number): AppModel {
  const click = () =>
    AppMessage.ClickedTreeRow({
      itemIndex,
      rowIndex: rowOf(model, itemIndex),
      at: (clock += 50),
    });
  clock += 1_000;
  return send(model, click(), click()).model;
}

function click(model: AppModel, itemIndex: number): AppModel {
  clock += 1_000;
  return send(
    model,
    AppMessage.ClickedTreeRow({
      itemIndex,
      rowIndex: rowOf(model, itemIndex),
      at: clock,
    }),
  ).model;
}

const wheel = (model: AppModel, delta: number, times = 1) =>
  send(
    model,
    ...Array.from({ length: times }, () => AppMessage.ScrolledTree({ delta })),
  ).model;

function withPrOn(
  model: AppModel,
  branch: string,
  title = "Fix login",
): AppModel {
  const pr = prFacts({ number: 7, headRefName: branch, title });
  return send(
    model,
    AppMessage.ChangedPrState({
      state: {
        associations: new Map([
          [
            workspaceIdentityKey(REPO, branch),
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
    }),
  ).model;
}

describe.each(["Navigate", "Expanded"])("tree shortcuts in %s mode", (mode) => {
  function selected() {
    const base = send(loaded(), ...keys("down", "down")).model;
    return mode === "Expanded" ? send(base, key("right")).model : base;
  }

  test.each([
    ["o", "OpenModal"],
    ["u", "UpModal"],
    ["a", "AddProjectModal"],
    ["d", "ConfirmDown"],
    ["c", "ConfirmClose"],
  ] as const)("%s opens %s without a tmux client", (shortcut, expected) => {
    const model = selected();
    expect(model.client).toBeNull();
    expect(send(model, key(shortcut)).model.mode.type).toBe(expected);
  });

  test.each(["delete", "backspace"])(
    "%s targets the selected project",
    (shortcut) => {
      const onRepo = send(selected(), ...keys("up", "up")).model;
      expect(send(onRepo, key(shortcut)).model.mode).toMatchObject({
        type: "ConfirmRemoveProject",
        repoPath: REPO,
      });
      const ignored = send(onRepo, ...keys("left", "right", "c"));
      expect(ignored.model.mode).toEqual(onRepo.mode);
      expect(ignored.commands).toEqual([]);
    },
  );

  test.each(["enter", "return"])(
    "%s keeps the query until search reopens and Escape restores the mode",
    (name) => {
      const model = selected();
      const accepted = send(
        model,
        key("/"),
        AppMessage.UpdatedSearch({ value: "demo" }),
        AppMessage.PressedKey({ key: name, ctrl: false, at: 0 }),
      ).model;
      expect(accepted.mode).toEqual(model.mode);
      expect(accepted.searchQuery).toBe("demo");

      const reopened = send(accepted, key("/")).model;
      expect(reopened.mode.type).toBe("Search");
      expect(reopened.searchQuery).toBe("");
      expect(send(reopened, key("escape")).model.mode).toEqual(model.mode);
    },
  );

  test("arrow keys and double-clicks preserve expansion during a Workspace Operation", () => {
    const model = selected();
    const started = send(model, key("space"));
    expect(commandNames(started)).toEqual(["wct/tui/RunWorkspaceOperation"]);
    for (const action of ["left", "right", "escape"]) {
      const next = send(started.model, key(action)).model;
      expect(next.expandedWorkspaceKeys).toEqual(model.expandedWorkspaceKeys);
      expect(next.mode).toEqual(model.mode);
    }
    expect(doubleClick(started.model, 2).expandedWorkspaceKeys).toEqual(
      model.expandedWorkspaceKeys,
    );
  });
});

describe("selected repository", () => {
  test("refresh and the error row follow the repository path when display names collide", () => {
    const model = loaded(twins());
    const errors = new Map([[B, "could not refresh"]]);
    const first = send(
      model,
      AppMessage.ChangedPrState({ state: { ...model.pr, errors } }),
    ).model;
    expect(derive(first).repoError).toBeUndefined();
    const onRepo = send(first, ...keys("down", "down")).model;
    const onBranch = send(onRepo, key("down")).model;
    for (const selected of [
      onRepo,
      onBranch,
      send(onBranch, key("right")).model,
    ]) {
      const refresh = send(selected, key("r"));
      expect(commandNames(refresh)).toEqual(["wct/tui/RefreshPrs"]);
      expect(commandArgs(refresh, "wct/tui/RefreshPrs")).toEqual({
        kind: "manual",
        repoPath: B,
      });
      expect(refresh.model.nav.selectedIndex).toBe(selected.nav.selectedIndex);
      expect(derive(refresh.model).repoError).toBe("could not refresh");
      expect(derive(refresh.model).viewportRows).toBe(
        derive(first).viewportRows - 1,
      );
    }
    expect(derive(send(onBranch, key("g")).model).repoError).toBeUndefined();
  });

  test("refresh follows the owning repository through expanded PR details", () => {
    const model = withPrOn(loaded(), "feature");
    let current = send(
      model,
      ...keys("down", "down", "right", "down", "right"),
    ).model;
    const kinds = new Set<string>();
    for (const item of derive(current).treeItems.slice(
      current.nav.selectedIndex,
    )) {
      if (item.type !== "detail") break;
      expect(derive(current).treeItems[current.nav.selectedIndex]).toEqual(
        item,
      );
      kinds.add(item.detailKind);
      expect(
        commandArgs(send(current, key("r")), "wct/tui/RefreshPrs"),
      ).toEqual({
        kind: "manual",
        repoPath: REPO,
      });
      current = send(current, key("down")).model;
    }
    expect(kinds).toEqual(new Set(["pr", "pr-title", "pr-fact"]));
  });

  test("refresh does nothing without a selection", () => {
    expect(send(loaded([]), key("r")).commands).toEqual([]);
  });
});

describe("Workspace expansion identity", () => {
  test("search finds detached checkouts by their displayed directory name", () => {
    const detached = project(A, "repo-a", []);
    const scratch: RepoInfo = {
      ...detached,
      worktrees: ["scratch-one", "scratch-two"].map((name) => ({
        branch: "(detached)",
        isDetached: true,
        path: `/tmp/wct-tree/${name}`,
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      })),
    };
    const searching = send(
      loaded([scratch]),
      key("/"),
      AppMessage.UpdatedSearch({ value: "SCRATCH-TWO" }),
    ).model;
    expect(
      derive(searching).filteredRepos[0]?.worktrees.map((wt) => wt.path),
    ).toEqual(["/tmp/wct-tree/scratch-two"]);
  });

  test("a branch named (detached) keeps its own label, search results and expansion", () => {
    const branch = "(detached)";
    const base = project(A, "repo-a", [branch]);
    const named = {
      branch,
      path: "/literal/scratch",
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    };
    const detached = { ...named, path: "/other/scratch", isDetached: true };
    const current = loaded([{ ...base, worktrees: [named, detached] }]);
    expect(worktreeLabel(named)).toBe(branch);
    expect(worktreeLabel(detached)).toBe("scratch (detached)");
    expect(derive(current).detachedPaths.size).toBe(0);
    const search = send(
      current,
      key("/"),
      AppMessage.UpdatedSearch({ value: "scratch" }),
    ).model;
    expect(derive(search).filteredRepos[0]?.worktrees).toEqual([detached]);
    const expanded = send(current, ...keys("down", "right")).model;
    expect(expanded.expandedWorkspaceKeys).toEqual(
      new Set([workspaceIdentityKey(A, branch)]),
    );
    const dialog = send(current, ...keys("down", "d")).model.mode;
    if (dialog.type !== "ConfirmDown")
      throw new Error("expected Down confirmation");
    expect(copyFor(dialog).question).toBe("Stop session for (detached)?");
    expect(dialog.confirmation?.target.branch).toBe(branch);
    const other = send(current, ...keys("down", "down", "d")).model.mode;
    if (other.type !== "ConfirmDown")
      throw new Error("expected Down confirmation");
    expect(other.confirmation?.target.branch).toBe("");
    expect(copyFor(other).question).toBe(
      "Stop session for /other/scratch (detached)?",
    );
  });

  test("double-clicking detached checkouts toggles each path independently", () => {
    const base = project(A, "repo-a", ["(detached)", "(detached)"]);
    const detached = {
      ...base,
      worktrees: base.worktrees.map((wt) => ({ ...wt, isDetached: true })),
    };
    const first = worktreeIdentityKey(A, `${A}-wt-0`);
    const second = worktreeIdentityKey(A, `${A}-wt-1`);
    const both = doubleClick(doubleClick(loaded([detached]), 1), 2);
    expect(both.expandedWorkspaceKeys).toEqual(new Set([first, second]));
    expect(doubleClick(both, 1).expandedWorkspaceKeys).toEqual(
      new Set([second]),
    );
  });

  test("keyboard and double-click expansion affect only the selected Workspace", () => {
    // Items: repo A(0), A's checkout(1), repo B(2), B's checkout(3).
    const first = send(loaded(twins()), key("down"), key("right")).model;
    expect([...first.expandedWorkspaceKeys]).toEqual([keyA]);

    const second = send(first, ...keys("down", "down"));
    expect(second.model.nav.selectedIndex).toBe(3);
    const both = send(second.model, key("right")).model;
    expect(both.expandedWorkspaceKeys).toEqual(new Set([keyA, keyB]));
    const left = send(both, key("left")).model;
    expect([...left.expandedWorkspaceKeys]).toEqual([keyA]);

    const clicked = doubleClick(left, 3);
    expect(clicked.expandedWorkspaceKeys).toEqual(new Set([keyA, keyB]));
    const collapsed = doubleClick(clicked, 3);
    expect([...collapsed.expandedWorkspaceKeys]).toEqual([keyA]);
    expect(collapsed.nav.selectedIndex).toBe(3);
  });

  test("rename, modal cancel, and confirmation cancel keep the second Workspace", () => {
    const expanded = send(
      loaded(twins()),
      ...keys("down", "down", "down", "right"),
    ).model;
    const renamed = send(expanded, scanned(twins("renamed/shared"))).model;
    expect(renamed.repos[0]?.project).toBe("renamed/shared");
    expect(renamed.nav.selectedIndex).toBe(3);
    expect([...renamed.expandedWorkspaceKeys]).toEqual([keyB]);

    const modal = send(renamed, key("u")).model;
    expect(modal.mode.type).toBe("UpModal");
    const cancelled = send(modal, AppMessage.CancelledUpModal()).model;
    expect(cancelled.mode).toEqual(Mode.Expanded(keyB));
    expect(cancelled.nav.selectedIndex).toBe(3);

    const confirming = send(cancelled, key("c")).model;
    expect(confirming.mode).toMatchObject({
      type: "ConfirmClose",
      repoPath: B,
    });
    const anchor = derive(confirming).confirmationAnchorItemIndex;
    expect(anchor).toBe(3);
    expect(derive(confirming).rows[rowOf(confirming, 3) + 1]?.kind).toBe(
      "confirmation",
    );

    const back = send(confirming, key("escape")).model;
    expect(back.mode).toEqual(Mode.Expanded(keyB));
    expect(back.nav.selectedIndex).toBe(3);
    expect(send(back, key("left")).model.expandedWorkspaceKeys.size).toBe(0);
  });

  test("a refresh prunes a removed Workspace without touching the other", () => {
    const both = send(
      loaded(twins()),
      ...keys("down", "right", "down", "down", "right"),
    ).model;
    expect(both.expandedWorkspaceKeys).toEqual(new Set([keyA, keyB]));

    const [a, b] = twins();
    if (!a || !b) throw new Error("fixture");
    const removed = send(both, scanned([{ ...a, worktrees: [] }, b])).model;
    expect([...removed.expandedWorkspaceKeys]).toEqual([keyB]);
    expect(selectedBranch(removed)).toBe(BRANCH);
    expect(derive(removed).treeItems[removed.nav.selectedIndex]).toMatchObject({
      type: "worktree",
      repoIndex: 1,
    });

    const restored = send(removed, scanned(twins())).model;
    expect([...restored.expandedWorkspaceKeys]).toEqual([keyB]);
  });
});

describe("mouse selection", () => {
  test("a key press between two clicks breaks the double-click pair", () => {
    const selected = send(loaded(), ...keys("down", "down")).model;
    const first = click(selected, 2);
    expect(first.lastClick).not.toBeNull();
    const expanded = send(first, key("right")).model;
    expect(expanded.lastClick).toBeNull();
    expect(expanded.expandedWorkspaceKeys.size).toBe(1);
    // A second press right after the first would have collapsed it.
    const again = send(
      expanded,
      AppMessage.ClickedTreeRow({
        itemIndex: 2,
        rowIndex: rowOf(expanded, 2),
        at: clock + 10,
      }),
    ).model;
    expect(again.expandedWorkspaceKeys.size).toBe(1);
  });

  test("clicking past an expanded PR block selects the clicked sibling", () => {
    const model = withPrOn(
      loaded([repo(["main", "feature/a", "feature/b", "feature/c"])]),
      "feature/a",
    );
    // repo(0), main(1), feature/a(2), PR(3), feature/b(4), feature/c(5).
    const expanded = send(model, ...keys("down", "down", "right")).model;
    expect(derive(expanded).treeItems[3]).toMatchObject({ detailKind: "pr" });
    const walked = send(expanded, ...keys("down", "down")).model;
    expect(selectedBranch(walked)).toBe("feature/b");

    const clicked = click(walked, 5);
    expect(selectedBranch(clicked)).toBe("feature/c");
    expect(clicked.expandedWorkspaceKeys.size).toBe(1);
  });

  test("clicks, hover, and wheel are ignored while a dialog owns input", () => {
    const confirming = send(
      tall(5, 20),
      ...keys("down", "down", "down", "c"),
    ).model;
    expect(confirming.mode.type).toBe("ConfirmClose");
    const clicked = click(confirming, 1);
    expect(clicked.nav.selectedIndex).toBe(3);
    expect(wheel(clicked, 1, 3).nav).toEqual(confirming.nav);
    const hovered = send(
      clicked,
      AppMessage.HoveredTreeRow({ itemIndex: 1 }),
    ).model;
    expect(hovered.hoveredItem).toBeNull();
  });
});

describe("tree viewport", () => {
  test("a background refresh leaves a wheel-scrolled viewport alone", () => {
    const scrolled = wheel(tall(40, 14), 1, 15);
    const offset = derive(scrolled).scrollOffset;
    expect(offset).toBe(15);
    expect(selectionVisible(scrolled)).toBe(false);

    const refreshed = send(
      scrolled,
      scanned([
        repo(["main", ...Array.from({ length: 40 }, (_, i) => `feature/${i}`)]),
      ]),
    ).model;
    expect(derive(refreshed).scrollOffset).toBe(offset);
    expect(refreshed.nav.selectedIndex).toBe(0);
  });

  test("opening and cancelling a modal leaves a wheel-scrolled viewport alone", () => {
    const scrolled = wheel(
      send(tall(40, 14), ...keys("down", "down")).model,
      1,
      15,
    );
    const offset = derive(scrolled).scrollOffset;
    expect(selectionVisible(scrolled)).toBe(false);
    for (const [open, cancel] of [
      ["u", AppMessage.CancelledUpModal()],
      ["o", AppMessage.CancelledOpenModal()],
      ["a", AppMessage.CancelledAddProjectModal()],
    ] as const) {
      const opened = send(scrolled, key(open)).model;
      expect(opened.mode.type).not.toBe("Navigate");
      const closed = send(opened, cancel).model;
      expect(closed.mode.type).toBe("Navigate");
      expect(derive(closed).scrollOffset).toBe(offset);
    }
  });

  test("a changed search query reveals the first match after a wheel scroll", () => {
    const scrolled = wheel(tall(40, 14), 1, 15);
    const searching = send(
      scrolled,
      key("/"),
      AppMessage.UpdatedSearch({ value: "f" }),
    ).model;
    expect(derive(searching).scrollOffset).toBe(0);
    expect(selectionVisible(searching)).toBe(true);
  });

  test("editing the query in the middle updates the matches", () => {
    const searching = send(tall(5, 20), key("/")).model;
    const none = send(searching, AppMessage.UpdatedSearch({ value: "ft" }));
    expect(derive(none.model).filteredRepos).toEqual([]);
    const some = send(none.model, AppMessage.UpdatedSearch({ value: "feat" }));
    expect(
      derive(some.model).filteredRepos[0]?.worktrees.map((wt) => wt.branch),
    ).toHaveLength(5);
    expect(selectionVisible(some.model)).toBe(true);
  });

  test("the wheel can scroll a clicked visible row off-screen", () => {
    const scrolled = wheel(tall(40, 14), 1, 5);
    const top = derive(scrolled).rows[derive(scrolled).scrollOffset]?.itemIndex;
    if (top == null) throw new Error("no top row");
    const clicked = click(scrolled, top);
    expect(selectedBranch(clicked)).toBe("feature/3");
    expect(derive(clicked).scrollOffset).toBe(5);
    const after = wheel(clicked, 1);
    expect(derive(after).scrollOffset).toBe(6);
    expect(selectionVisible(after)).toBe(false);
  });

  test("a keyboard selection change after a wheel scroll reveals the selection", () => {
    const scrolled = wheel(tall(40, 14), 1, 15);
    const moved = send(scrolled, key("down")).model;
    expect(moved.nav.selectedIndex).toBe(1);
    expect(selectionVisible(moved)).toBe(true);
  });

  test("a shorter terminal keeps a bottom-row selection visible", () => {
    const model = send(
      tall(40, 14),
      ...Array.from({ length: 12 }, () => key("down")),
    ).model;
    expect(selectedBranch(model)).toBe("feature/10");
    const { rows, scrollOffset, viewportRows } = derive(model);
    expect(rowOf(model, model.nav.selectedIndex)).toBe(
      scrollOffset + viewportRows - 1,
    );
    expect(rows.length).toBeGreaterThan(viewportRows);

    const shrunk = resized(model, 80, 12);
    expect(selectedBranch(shrunk)).toBe("feature/10");
    expect(selectionVisible(shrunk)).toBe(true);
  });

  test("a shorter terminal leaves a wheel-scrolled viewport's top row alone", () => {
    const scrolled = wheel(tall(40, 14), 1, 15);
    const shrunk = resized(scrolled, 80, 12);
    expect(selectionVisible(shrunk)).toBe(false);
    expect(derive(shrunk).scrollOffset).toBe(15);
  });

  test("a PR title reflowing above the selection keeps it visible unless wheel-scrolled away", () => {
    const title = "Keep the selection visible when rows above it reflow";
    const model = withPrOn(tall(20, 14, 100), "feature/0", title);
    // Expand feature/0 and its PR so the title renders above the selection.
    let walked = send(
      model,
      ...keys("down", "down", "right", "down", "right"),
    ).model;
    expect(walked.expandedPrKeys.size).toBe(1);
    for (let i = 0; i < 30 && selectedBranch(walked) !== "feature/11"; i++)
      walked = send(walked, key("down")).model;
    expect(selectedBranch(walked)).toBe("feature/11");
    expect(rowOf(walked, walked.nav.selectedIndex)).toBe(
      derive(walked).scrollOffset + derive(walked).viewportRows - 1,
    );

    const narrow = resized(walked, 60, 14);
    // The title gained a continuation row.
    expect(derive(narrow).rows.length).toBe(derive(walked).rows.length + 1);
    expect(selectionVisible(narrow)).toBe(true);

    // Selected just below the title, then scrolled away from it.
    let below = send(
      withPrOn(tall(40, 14, 100), "feature/0", title),
      ...keys("down", "down", "right", "down", "right"),
    ).model;
    for (let i = 0; i < 10 && selectedBranch(below) !== "feature/1"; i++)
      below = send(below, key("down")).model;
    expect(selectedBranch(below)).toBe("feature/1");
    const away = wheel(below, 1, 15);
    const offset = derive(away).scrollOffset;
    expect(selectionVisible(away)).toBe(false);
    const reflowed = resized(away, 60, 14);
    expect(selectionVisible(reflowed)).toBe(false);
    expect(derive(reflowed).scrollOffset).toBe(offset);
  });
});

describe("inline confirmation", () => {
  test("c ignores a PR row in Navigate mode after Open expands its Workspace", () => {
    const expandedWorkspaceKeys = new Set([
      workspaceIdentityKey(REPO, "feature"),
    ]);
    const model = withPrOn(
      loaded([repo()], { expandedWorkspaceKeys }),
      "feature",
    );
    const selected = send(model, ...keys("down", "down", "down")).model;
    expect(selected.mode).toEqual(Mode.Navigate);
    expect(
      derive(selected).treeItems[selected.nav.selectedIndex],
    ).toMatchObject({
      detailKind: "pr",
    });

    const ignored = update(selected, key("c"));
    expect(ignored.model.mode).toEqual(Mode.Navigate);
    expect(ignored.commands).toEqual([]);
  });

  test("close confirmation sits below its branch, in view, and owns input", () => {
    const model = send(
      tall(20, 10),
      ...Array.from({ length: 17 }, () => key("down")),
    ).model;
    expect(selectedBranch(model)).toBe("feature/15");

    const confirming = send(model, key("c")).model;
    const derived = derive(confirming);
    const branchRow = rowOf(confirming, 17);
    const confirmRows = derived.rows.flatMap((row, index) =>
      row.kind === "confirmation" ? [index] : [],
    );
    expect(confirmRows[0]).toBe(branchRow + 1);
    expect(confirmRows.at(-1)).toBeLessThan(
      derived.scrollOffset + derived.viewportRows,
    );
    expect(branchRow).toBeGreaterThanOrEqual(derived.scrollOffset);

    // Background rows, q, and arrows do nothing while the dialog is open.
    const ignored = send(click(confirming, 16), key("q"), key("down"));
    expect(ignored.model.quitting).toBe(false);
    expect(ignored.model.nav.selectedIndex).toBe(17);
    expect(ignored.model.mode.type).toBe("ConfirmClose");

    const cancelled = send(ignored.model, key("escape")).model;
    expect(cancelled.mode.type).toBe("Navigate");
    expect(
      derive(cancelled).rows.some((row) => row.kind === "confirmation"),
    ).toBe(false);
  });

  test("cancelling restores a selected PR row to the viewport", () => {
    const model = withPrOn(tall(20, 8), "feature/15");
    const selected = send(
      model,
      ...Array.from({ length: 17 }, () => key("down")),
      key("right"),
      key("down"),
    ).model;
    const pr = selected.nav.selectedIndex;
    expect(derive(selected).treeItems[pr]).toMatchObject({ detailKind: "pr" });

    const confirming = send(selected, key("c")).model;
    expect(confirming.mode.type).toBe("ConfirmClose");
    const cancelled = send(confirming, key("escape")).model;
    expect(cancelled.nav.selectedIndex).toBe(pr);
    expect(selectionVisible(cancelled)).toBe(true);
  });

  test("a refresh that removes the anchor dismisses the confirmation", () => {
    const branches = ["main", "feature/0", "feature/1", "feature/2"];
    const confirming = send(
      loaded([repo(branches)]),
      ...keys("down", "down", "down", "down", "c"),
    ).model;
    expect(confirming.mode).toMatchObject({
      type: "ConfirmClose",
      branch: "feature/2",
    });
    const refreshed = send(
      confirming,
      scanned([repo(branches.filter((branch) => branch !== "feature/2"))]),
    ).model;
    expect(refreshed.mode.type).toBe("Navigate");
  });

  test("detached confirmations name the checkout path", () => {
    const target = {
      branch: "(detached)",
      isDetached: true,
      worktreePath: "/tmp/other/scratch",
      repoPath: "/tmp/myapp",
      project: "myapp",
      sessionName: "scratch",
      workspaceKey: workspaceIdentityKey("/tmp/myapp", "(detached)"),
    };
    const label = "/tmp/other/scratch (detached)";
    expect(copyFor({ ...target, type: "ConfirmDown" }).question).toBe(
      `Stop session for ${label}?`,
    );
    expect(
      copyFor({ ...target, type: "ConfirmClose", changedFiles: 1 }).question,
    ).toBe(`Close worktree ${label}?`);
    expect(copyFor({ ...target, type: "ConfirmCloseForce" }).question).toBe(
      `${label} has uncommitted changes`,
    );
  });
});

describe("shortcuts", () => {
  test("q quits while the shortcuts overlay is open", () => {
    const shortcuts = send(loaded(), key("?")).model;
    expect(shortcuts.mode.type).toBe("Shortcuts");
    const quit = send(shortcuts, key("q"));
    expect(quit.model.quitting).toBe(true);
    expect(commandNames(quit)).toEqual([
      "wct/tui/CancelAllWaits",
      "OpenTuiCommand.quit",
    ]);
  });
});

describe("list scroll offsets", () => {
  test("clamps offsets to the scrollable range", () => {
    expect(clampListScrollOffset(-1, 20, 8)).toBe(0);
    expect(clampListScrollOffset(99, 20, 8)).toBe(12);
    expect(clampListScrollOffset(3, 5, 8)).toBe(0);
  });

  test("reveals a selection with minimal movement", () => {
    expect(scrollToRevealListItem(4, 3, 20, 8)).toBe(3);
    expect(scrollToRevealListItem(4, 12, 20, 8)).toBe(5);
    expect(scrollToRevealListItem(4, 8, 20, 8)).toBe(4);
  });
});
