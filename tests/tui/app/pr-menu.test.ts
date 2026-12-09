import { describe, expect, test } from "vitest";
import type { MergeSnapshot } from "../../../src/services/pr-merge-service";
import type { PrFacts } from "../../../src/services/pr-model";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import type { Transition } from "../../../src/tui/app/update/transition";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
import { prMenuOptions, prMenuTitle } from "../../../src/tui/pr-actions";
import type { TreeItem } from "../../../src/tui/types";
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

const FETCH = "wct/tui/FetchMergeSnapshot";
const SUBMIT = "wct/tui/SubmitMerge";
const WRITE = "wct/tui/WritePrAssociation";
const REFRESH = "wct/tui/RefreshPrs";
const QUIT = "OpenTuiCommand.quit";

const PR = prFacts({ number: 7, headRefName: "feature" });

function snapshot(overrides: Partial<MergeSnapshot> = {}): MergeSnapshot {
  return {
    pr: PR,
    queueRequired: false,
    methods: ["SQUASH"],
    configurationError: null,
    ...overrides,
  };
}

/** A loaded tree whose feature Workspace has `association`. */
function withAssociation(association: {
  pr: PrFacts | null;
  candidates?: PrFacts[];
  explicit?: boolean;
}): AppModel {
  return loaded([repo()], {
    pr: {
      associations: new Map([
        [
          workspaceIdentityKey(REPO, "feature"),
          {
            pr: association.pr,
            candidates: association.candidates ?? [],
            explicit: association.explicit ?? false,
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

type Detail = Extract<TreeItem, { type: "detail" }>;

/** Expand the feature Workspace and move down to the first matching row. */
function select(
  model: AppModel,
  kind: Detail["detailKind"],
  expand: Detail["detailKind"][] = [],
): AppModel {
  let next = send(model, ...keys("down", "down", "right")).model;
  for (let step = 0; step < 20; step++) {
    const item = derive(next).treeItems[next.nav.selectedIndex];
    if (item?.type === "detail" && item.detailKind === kind) return next;
    const collapsed =
      item?.type === "detail" &&
      expand.includes(item.detailKind) &&
      "meta" in item &&
      "expanded" in item.meta &&
      !item.meta.expanded;
    next = send(next, key(collapsed ? "right" : "down")).model;
  }
  throw new Error(`No ${kind} row`);
}

const tokenOf = (transition: Transition, name = FETCH) =>
  commandArgs<{ token: number }>(transition, name).token;

function optionIds(model: AppModel): string[] {
  return model.prMenu
    ? prMenuOptions(model.prMenu.state).map((option) => option.id)
    : [];
}

function choose(model: AppModel, id: string): Transition {
  const index = optionIds(model).indexOf(id);
  if (index < 0)
    throw new Error(`No ${id} option in ${optionIds(model).join(", ")}`);
  return send(model, AppMessage.ClickedPrMenuOption({ index }));
}

/** A PR menu whose merge check loaded `loadedSnapshot`. */
function readyMenu(loadedSnapshot = snapshot(), explicit = false) {
  const opened = send(
    select(withAssociation({ pr: PR, candidates: [PR], explicit }), "pr"),
    key("p"),
  );
  return send(
    opened.model,
    AppMessage.LoadedMergeSnapshot({
      token: tokenOf(opened),
      snapshot: loadedSnapshot,
      error: null,
    }),
  ).model;
}

/** A merge confirmation for `current`, as after choosing Merge or Queue. */
function confirmMenu(current = snapshot()) {
  const checking = choose(
    readyMenu(current),
    current.queueRequired ? "queue" : "merge",
  );
  return send(
    checking.model,
    AppMessage.CheckedMergeConfirmation({
      token: tokenOf(checking),
      snapshot: current,
      error: null,
    }),
  ).model;
}

describe("PR merge", () => {
  test("Escape cancels from the actions and keeps the PR row selected", () => {
    const model = select(withAssociation({ pr: PR }), "pr");
    const menu = readyMenu();
    const closed = send(menu, key("escape"));
    expect(closed.model.prMenu).toBeNull();
    expect(closed.model.mode.type).toBe("Expanded");
    expect(closed.model.nav.selectedIndex).toBe(model.nav.selectedIndex);
    expect(commandNames(closed)).toEqual([]);
  });

  test("Enter on Merge rechecks before confirming and repeated submission keys submit once", () => {
    const menu = readyMenu();
    const mergeIndex = optionIds(menu).indexOf("merge");
    const selected = optionIds(menu).findIndex(
      (_, index) => index === menu.prMenu?.selected,
    );
    const moves = Array.from({ length: mergeIndex - selected }, () =>
      key("down"),
    );
    const checking = send(menu, ...moves, key("enter"));
    expect(commandNames(checking)).toEqual([FETCH]);
    expect(commandArgs<{ purpose: string }>(checking, FETCH).purpose).toBe(
      "confirm",
    );
    const confirming = send(
      checking.model,
      AppMessage.CheckedMergeConfirmation({
        token: tokenOf(checking),
        snapshot: snapshot(),
        error: null,
      }),
    ).model;
    expect(prMenuOptions(confirming.prMenu?.state ?? null)).toContainEqual({
      id: "confirm",
      label: "Confirm: Merge now",
    });
    // Confirm is the first enabled option.
    const submitted = send(
      confirming,
      key("enter"),
      key("enter"),
      key("escape"),
      key("p"),
    );
    expect(commandNames(submitted)).toEqual([SUBMIT]);
    expect(submitted.model.prMenu?.state.screen).toBe("submitting");
    expect(optionIds(submitted.model)).toEqual(["submitting"]);
  });

  test("a failed submission restores the mode, reports the error, and refreshes", () => {
    const submitting = choose(confirmMenu(), "confirm");
    const failed = send(
      submitting.model,
      AppMessage.CompletedMerge({
        token: tokenOf(submitting, SUBMIT),
        repoPath: REPO,
        outcome: null,
        error: "submission failed",
      }),
    );
    expect(failed.model.prMenu).toBeNull();
    expect(failed.model.mode.type).toBe("Expanded");
    expect(failed.model.prOutcome).toBeNull();
    expect(failed.model.actionError?.message).toBe("submission failed");
    expect(failed.model.work).toBe(0);
    expect(commandNames(failed)).toEqual([REFRESH]);
    expect(commandArgs<{ kind: string }>(failed, REFRESH).kind).toBe("action");
  });

  test("selects an enabled direct merge method and submits with it", () => {
    const current = snapshot({ methods: ["SQUASH", "REBASE", "MERGE"] });
    const methods = choose(readyMenu(current), "merge").model;
    expect(prMenuTitle(methods.prMenu?.state ?? null)).toBe("Merge method");
    expect(optionIds(methods)).toEqual([
      "method:SQUASH",
      "method:REBASE",
      "method:MERGE",
    ]);
    const checking = choose(methods, "method:REBASE");
    const confirming = send(
      checking.model,
      AppMessage.CheckedMergeConfirmation({
        token: tokenOf(checking),
        snapshot: current,
        error: null,
      }),
    ).model;
    expect(confirming.prMenu?.state).toMatchObject({
      screen: "confirm",
      route: "direct",
      method: "REBASE",
    });
    expect(
      prMenuOptions(confirming.prMenu?.state ?? null).find(
        (option) => option.id === "method",
      )?.label,
    ).toBe("Method: Rebase and merge");
    const submitted = choose(confirming, "confirm");
    expect(commandArgs<{ method?: string }>(submitted, SUBMIT).method).toBe(
      "REBASE",
    );
  });

  test("a merge queue route confirms and submits without a method", () => {
    const current = snapshot({ queueRequired: true, methods: null });
    const confirming = confirmMenu(current);
    expect(prMenuTitle(confirming.prMenu?.state ?? null)).toBe(
      "Confirm queue submission",
    );
    expect(confirming.prMenu?.state).toMatchObject({ route: "queue" });
    expect(confirming.prMenu?.state).not.toHaveProperty("method");
    const submitted = choose(confirming, "confirm");
    expect(commandArgs<object>(submitted, SUBMIT)).not.toHaveProperty("method");
    const done = send(
      submitted.model,
      AppMessage.CompletedMerge({
        token: tokenOf(submitted, SUBMIT),
        repoPath: REPO,
        outcome: "PR #7 queued",
        error: null,
      }),
    );
    expect(done.model.prOutcome).toBe("PR #7 queued");
  });

  test("a changed head returns to actions without submitting, and choosing again confirms", () => {
    const checking = choose(readyMenu(), "merge");
    const changed = snapshot({ pr: { ...PR, headOid: "new-head" } });
    const notice = send(
      checking.model,
      AppMessage.CheckedMergeConfirmation({
        token: tokenOf(checking),
        snapshot: changed,
        error: null,
      }),
    );
    expect(notice.model.prMenu?.state).toMatchObject({
      screen: "actions",
      notice: expect.stringContaining("changed"),
    });
    expect(commandNames(notice)).toEqual([REFRESH]);
    expect(optionIds(notice.model)).not.toContain("confirm");
    const again = choose(notice.model, "merge");
    const confirming = send(
      again.model,
      AppMessage.CheckedMergeConfirmation({
        token: tokenOf(again),
        snapshot: changed,
        error: null,
      }),
    ).model;
    expect(confirming.prMenu?.state.screen).toBe("confirm");
  });

  test.each(["load", "confirm"] as const)(
    "a failed %s check reports the reason and can be cancelled",
    (purpose) => {
      const opened = send(select(withAssociation({ pr: PR }), "pr"), key("p"));
      const failure = { snapshot: null, error: "snapshot unavailable" };
      const failed =
        purpose === "load"
          ? send(
              opened.model,
              AppMessage.LoadedMergeSnapshot({
                token: tokenOf(opened),
                ...failure,
              }),
            ).model
          : (() => {
              const checking = choose(readyMenu(), "merge");
              return send(
                checking.model,
                AppMessage.CheckedMergeConfirmation({
                  token: tokenOf(checking),
                  ...failure,
                }),
              ).model;
            })();
      expect(failed.prMenu?.state).toMatchObject({
        screen: "actions",
        mergeCheck: { status: "error", reason: "snapshot unavailable" },
      });
      expect(
        prMenuOptions(failed.prMenu?.state ?? null).find(
          (option) => option.id === "unavailable",
        ),
      ).toMatchObject({
        disabled: true,
        label: expect.stringContaining("snapshot unavailable"),
      });
      const closed = send(failed, key("escape"));
      expect(closed.model.prMenu).toBeNull();
      expect(commandNames(closed)).toEqual([]);
    },
  );
});

describe("stale PR menu results", () => {
  test.each([
    { outcome: "success", snapshot: snapshot(), error: null },
    { outcome: "failure", snapshot: null, error: "old failure" },
  ])(
    "a delayed snapshot $outcome after dismissal changes nothing",
    ({ snapshot: result, error }) => {
      const opened = send(select(withAssociation({ pr: PR }), "pr"), key("p"));
      const closed = send(opened.model, key("escape")).model;
      const late = send(
        closed,
        AppMessage.LoadedMergeSnapshot({
          token: tokenOf(opened),
          snapshot: result,
          error,
        }),
      );
      expect(late.model.prMenu).toBeNull();
      expect(late.model.mode.type).toBe("Expanded");
      expect(late.model.actionError).toBeNull();
      expect(commandNames(late)).toEqual([]);
    },
  );

  test("a delayed snapshot for an earlier menu cannot replace a reopened menu", () => {
    const model = select(withAssociation({ pr: PR }), "pr");
    const first = send(model, key("p"));
    const reopened = send(first.model, key("escape"), key("p"));
    expect(tokenOf(reopened)).not.toBe(tokenOf(first));
    const late = send(
      reopened.model,
      AppMessage.LoadedMergeSnapshot({
        token: tokenOf(first),
        snapshot: snapshot(),
        error: null,
      }),
    ).model;
    expect(late.prMenu).toBe(reopened.model.prMenu);
  });

  test("a delayed confirmation check after reopening is ignored", () => {
    const checking = choose(readyMenu(), "merge");
    const reopened = send(checking.model, key("escape"), key("p"));
    const ready = send(
      reopened.model,
      AppMessage.LoadedMergeSnapshot({
        token: tokenOf(reopened),
        snapshot: snapshot(),
        error: null,
      }),
    ).model;
    const late = send(
      ready,
      AppMessage.CheckedMergeConfirmation({
        token: tokenOf(checking),
        snapshot: snapshot({ queueRequired: true }),
        error: null,
      }),
    );
    expect(late.model.prMenu).toBe(ready.prMenu);
    expect(commandNames(late)).toEqual([]);
  });

  test("choosing a PR while the confirmation check runs supersedes the check", () => {
    const checking = choose(readyMenu(snapshot(), true), "merge");
    const choosing = choose(checking.model, "choose").model;
    expect(choosing.prMenu?.state.screen).toBe("choose");
    const late = send(
      choosing,
      AppMessage.CheckedMergeConfirmation({
        token: tokenOf(checking),
        snapshot: snapshot(),
        error: null,
      }),
    ).model;
    expect(late.prMenu?.state.screen).toBe("choose");
  });
});

describe("PR associations from the menu", () => {
  const other = prFacts({ number: 8, headRefName: "feature" });

  test("a candidate group chooses a PR to associate", () => {
    const model = select(
      withAssociation({ pr: null, candidates: [PR, other] }),
      "candidate-group",
    );
    const opened = send(model, key("p"));
    expect(commandNames(opened)).toEqual([]);
    expect(optionIds(opened.model)).toEqual(["choose", "refresh"]);
    const choosing = choose(opened.model, "choose").model;
    expect(prMenuTitle(choosing.prMenu?.state ?? null)).toBe("Choose PR");
    expect(optionIds(choosing)).toEqual(["use:7", "use:8"]);
    const written = choose(choosing, "use:8");
    expect(written.model.prMenu).toBeNull();
    expect(written.model.work).toBe(1);
    expect(commandArgs(written, WRITE)).toEqual({
      write: { type: "set", repoPath: REPO, branch: "feature", pr: other },
      outcome: "Associated PR #8 with 'feature'",
    });
  });

  test("a candidate row can be used, opened in GitHub, or refreshed", () => {
    const model = select(
      withAssociation({ pr: null, candidates: [PR, other] }),
      "candidate",
      ["candidate-group"],
    );
    const opened = send(model, key("p")).model;
    expect(optionIds(opened)).toEqual(["use", "open", "refresh"]);
    expect(commandArgs(choose(opened, "use"), WRITE)).toMatchObject({
      write: { type: "set", pr: PR },
    });
    const browser = choose(opened, "open");
    expect(browser.model.prMenu).toBeNull();
    expect(commandArgs(browser, "wct/tui/OpenPrInBrowser")).toEqual({
      repoPath: REPO,
      number: 7,
      url: PR.url,
    });
    expect(commandArgs(choose(opened, "refresh"), REFRESH)).toEqual({
      kind: "manual",
      repoPath: REPO,
    });
  });

  test("an explicit association offers Change and Clear", () => {
    const opened = readyMenu(snapshot(), true);
    expect(
      prMenuOptions(opened.prMenu?.state ?? null).find(
        (option) => option.id === "choose",
      )?.label,
    ).toBe("Change PR…");
    const cleared = choose(opened, "clear");
    expect(cleared.model.prMenu).toBeNull();
    expect(commandArgs(cleared, WRITE)).toEqual({
      write: { type: "clear", repoPath: REPO, branch: "feature" },
      outcome: "Cleared PR association for 'feature'",
    });
  });

  test.each(["set", "clear"])(
    "a failed %s write is shown after the menu closes",
    (action) => {
      const candidate = select(
        withAssociation({ pr: null, candidates: [PR], explicit: true }),
        "candidate",
        ["candidate-group"],
      );
      const opened = send(candidate, key("p")).model;
      const written = choose(opened, action === "set" ? "use" : "clear").model;
      const failed = send(
        written,
        AppMessage.CompletedAssociationWrite({
          outcome: "ignored",
          error: "Error: association failed",
        }),
      ).model;
      expect(failed.prMenu).toBeNull();
      expect(failed.actionError?.message).toBe("Error: association failed");
    },
  );
});

describe("quit with PR work in flight", () => {
  test.each([
    { outcome: "PR #7 merged", error: null, report: "PR #7 merged" },
    { outcome: null, error: "merge failed", report: "merge failed" },
  ])(
    "drains a merge submission and reports '$report' after exit",
    ({ outcome, error, report }) => {
      const submitting = choose(confirmMenu(), "confirm");
      const quitting = send(submitting.model, key("c", { ctrl: true }));
      expect(commandNames(quitting)).not.toContain(QUIT);
      // Choices made after quit cannot submit again.
      expect(commandNames(send(quitting.model, key("enter")))).toEqual([]);
      const done = send(
        quitting.model,
        AppMessage.CompletedMerge({
          token: tokenOf(submitting, SUBMIT),
          repoPath: REPO,
          outcome,
          error,
        }),
      );
      expect(done.model.reports).toEqual([report]);
      expect(commandNames(done)).toEqual([QUIT]);
    },
  );

  test.each([
    { action: "set", error: null, report: "Associated PR #7 with 'feature'" },
    { action: "set", error: "Error: association failed", report: null },
    {
      action: "clear",
      error: null,
      report: "Cleared PR association for 'feature'",
    },
    { action: "clear", error: "Error: association failed", report: null },
  ])(
    "drains a $action association write (error: $error) and reports after exit",
    ({ action, error, report }) => {
      const candidate = select(
        withAssociation({ pr: null, candidates: [PR], explicit: true }),
        "candidate",
        ["candidate-group"],
      );
      const opened = send(candidate, key("p")).model;
      const written = choose(opened, action === "set" ? "use" : "clear");
      const { outcome } = commandArgs<{ outcome: string }>(written, WRITE);
      const quitting = send(written.model, key("c", { ctrl: true }));
      expect(commandNames(quitting)).not.toContain(QUIT);
      const retry = send(quitting.model, key("p")).model;
      expect(
        commandNames(send(retry, AppMessage.ClickedPrMenuOption({ index: 0 }))),
      ).not.toContain(WRITE);
      const done = send(
        quitting.model,
        AppMessage.CompletedAssociationWrite({ outcome, error }),
      );
      expect(done.model.reports).toEqual([report ?? error]);
      expect(done.model.actionError).toBeNull();
      expect(commandNames(done)).toEqual([QUIT]);
    },
  );
});
