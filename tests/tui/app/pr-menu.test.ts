import { TestOpenTuiEvents } from "@effect/ui-opentui/testing";
import { Effect, Layer, Stream } from "effect";
import { Query, Renderer } from "effect/ui";
import { describe, expect, test, vi } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import { liveGitHubService } from "../../../src/services/github-service";
import type { MergeSnapshot } from "../../../src/services/pr-merge-service";
import type { PrFacts } from "../../../src/services/pr-model";
import {
  FetchMergeSnapshot,
  OpenPrInBrowser,
  SubmitMerge,
} from "../../../src/tui/app/commands";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import type { Transition } from "../../../src/tui/app/update/transition";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
import { prMenuOptions, prMenuTitle } from "../../../src/tui/pr-actions";
import type { TreeItem } from "../../../src/tui/types";
import { wctTestLayer } from "../../helpers/effect-vitest";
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
const reviewedPr = {
  ...PR,
  reviews: {
    requests: [{ login: "alice", excerpt: "Fix the fallback", url: "" }],
    approvals: 1,
    more: false,
  },
  threads: { unresolved: 1, more: false },
};

function snapshot(overrides: Partial<MergeSnapshot> = {}): MergeSnapshot {
  return {
    pr: PR,
    queueRequired: false,
    methods: ["SQUASH"],
    configurationError: null,
    ...overrides,
  };
}

test("unsupported repositories block merge and number lookups but allow known PR URLs", async () => {
  const openPrInBrowser = vi.fn(() => Effect.void);
  const commands = Layer.mergeAll(
    FetchMergeSnapshot.layer,
    SubmitMerge.layer,
    OpenPrInBrowser.layer,
  ).pipe(
    Layer.provide(
      wctTestLayer({
        github: {
          ...liveGitHubService,
          supportsRepository: () => Effect.succeed(false),
          openPrInBrowser,
        },
      }),
    ),
  );
  await runBunPromise(
    Effect.gen(function* () {
      const fetch = yield* FetchMergeSnapshot;
      const submit = yield* SubmitMerge;
      const open = yield* OpenPrInBrowser;
      const args = { token: 1, repoPath: REPO };
      const error = "No GitHub fetch remote configured";
      expect(yield* fetch({ ...args, pr: PR })).toMatchObject({ error });
      const results = yield* Stream.runCollect(
        submit({ ...args, snapshot: snapshot() }),
      );
      expect([...results]).toMatchObject([{ error }]);
      expect(yield* open({ repoPath: REPO, number: 7 })).toMatchObject({
        error,
      });
      expect(openPrInBrowser).not.toHaveBeenCalled();
      const url = "https://github.com/example/project/pull/7";
      expect(yield* open({ repoPath: REPO, number: 7, url })).toMatchObject({
        error: null,
      });
      expect(openPrInBrowser).toHaveBeenCalledExactlyOnceWith(REPO, 7, url);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          commands,
          TestOpenTuiEvents.layer,
          Query.layer(),
          Layer.succeed(Renderer.Refs, {
            lookup: () => Effect.succeedNone,
          }),
        ),
      ),
    ),
  );
});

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
            link: association.explicit
              ? { baseRepository: PR.baseRepository, number: PR.number }
              : undefined,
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

function choose(
  model: AppModel,
  id: string,
  at = (model.lastClick?.timestamp ?? 0) + 500,
): Transition {
  const index = optionIds(model).indexOf(id);
  if (index < 0)
    throw new Error(`No ${id} option in ${optionIds(model).join(", ")}`);
  return send(model, AppMessage.ClickedPrMenuOption({ index, at }));
}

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
  return choose(readyMenu(current), current.queueRequired ? "queue" : "merge")
    .model;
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

  test("review opens immediately and only an explicit confirmation submits", () => {
    const menu = readyMenu();
    const review = send(menu, ...keys("down", "down", "enter", "enter"));
    expect(commandNames(review)).toEqual([]);
    expect(review.model.prMenu?.state.screen).toBe("confirm");
    expect(prMenuOptions(review.model.prMenu?.state ?? null)).toContainEqual({
      id: "confirm",
      label: "y: Squash and merge",
      compactLabel: "y: Squash",
    });
    const submitted = send(
      review.model,
      ...keys("y", "y", "enter", "escape", "p"),
    );
    expect(commandNames(submitted)).toEqual([SUBMIT]);
    expect(submitted.model.prMenu?.state).toMatchObject({
      screen: "submitting",
      phase: "verifying",
    });
    const token = tokenOf(submitted, SUBMIT);
    const verified = send(
      submitted.model,
      AppMessage.VerifiedMerge({ token }),
    ).model;
    expect(verified.prMenu?.state).toMatchObject({ phase: "merging" });
    expect(optionIds(verified)).toEqual(["submitting"]);
  });

  test.each([
    { action: "merge", current: snapshot() },
    { action: "merge", current: snapshot({ methods: ["MERGE", "REBASE"] }) },
    {
      action: "queue",
      current: snapshot({ queueRequired: true, methods: null }),
    },
  ])(
    "double-clicking $action cannot submit or dismiss the review",
    ({ action, current }) => {
      const review = choose(readyMenu(current), action, 1000).model;
      for (const id of ["confirm", "cancel"]) {
        const second = choose(review, id, 1300);
        expect(second.model.prMenu?.state.screen).toBe("confirm");
        expect(commandNames(second)).toEqual([]);
        const third = choose(second.model, id, 1600);
        expect(third.model.prMenu?.state.screen).toBe("confirm");
        expect(commandNames(third)).toEqual([]);
        expect(commandNames(choose(third.model, "confirm", 2100))).toEqual([
          SUBMIT,
        ]);
      }
      expect(commandNames(choose(review, "confirm", 1500))).toEqual([SUBMIT]);
      expect(commandNames(send(review, key("y")))).toEqual([SUBMIT]);
    },
  );

  test("known blockers show a reason without reading settings", () => {
    const pr = { ...PR, reviewDecision: "CHANGES_REQUESTED" as const };
    const opened = send(select(withAssociation({ pr }), "pr"), key("p"));
    expect(commandNames(opened)).toEqual([]);
    expect(prMenuOptions(opened.model.prMenu?.state ?? null)).toContainEqual({
      id: "blocked",
      disabled: true,
      label: "Merge: changes requested",
    });
    expect(commandNames(send(opened.model, key("y")))).toEqual([]);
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
    const review = confirmMenu(current);
    expect(prMenuTitle(review.prMenu?.state ?? null)).toBe("Review merge");
    expect(
      choose(review, "method:MERGE", 550).model.prMenu?.state,
    ).toMatchObject({
      method: "MERGE",
    });
    const rebase = send(review, key("right")).model;
    expect(rebase.prMenu?.state).toMatchObject({ method: "REBASE" });
    const merge = choose(rebase, "method:MERGE");
    expect(commandNames(merge)).toEqual([]);
    expect(merge.model.prMenu?.state).toMatchObject({ method: "MERGE" });
    const submitted = choose(rebase, "confirm");
    expect(commandArgs<{ method?: string }>(submitted, SUBMIT).method).toBe(
      "REBASE",
    );
  });

  test("a merge queue route confirms and submits without a method", () => {
    const current = snapshot({ queueRequired: true, methods: null });
    const confirming = confirmMenu(current);
    expect(prMenuTitle(confirming.prMenu?.state ?? null)).toBe(
      "Review queue submission",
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

  test("a status change preserves reviewer warnings for the same commit", () => {
    const submitting = send(
      confirmMenu(snapshot({ pr: reviewedPr })),
      key("y"),
    );
    const changed = snapshot({ pr: { ...PR, mergeStateStatus: "UNSTABLE" } });
    const notice = send(
      submitting.model,
      AppMessage.CompletedMerge({
        token: tokenOf(submitting, SUBMIT),
        repoPath: REPO,
        outcome: null,
        error: "changed",
        changed,
      }),
    );
    expect(notice.model.prMenu?.state).toMatchObject({
      notice: expect.stringContaining("PR status"),
      target: { pr: { ...reviewedPr, mergeStateStatus: "UNSTABLE" } },
    });
    const review = choose(notice.model, "merge");
    expect(optionIds(review.model)).toContain("requests");
    expect(commandNames(review)).toEqual([]);
  });

  test("a changed head needs a new confirmation and reuses the verified facts", () => {
    const submitting = send(
      confirmMenu(snapshot({ pr: reviewedPr })),
      key("y"),
    );
    const changed = snapshot({ pr: { ...PR, headOid: "new-head" } });
    const notice = send(
      submitting.model,
      AppMessage.CompletedMerge({
        token: tokenOf(submitting, SUBMIT),
        repoPath: REPO,
        outcome: null,
        error: "changed",
        changed,
      }),
    );
    expect(notice.model.work).toBe(0);
    expect(notice.model.prMenu?.state).toMatchObject({
      screen: "actions",
      notice: expect.stringContaining("new-hea"),
    });
    expect(commandNames(notice)).toEqual([REFRESH]);
    const again = choose(notice.model, "merge");
    expect(commandNames(again)).toEqual([]);
    expect(optionIds(again.model)).not.toContain("requests");
    expect(again.model.prMenu?.state).toMatchObject({
      screen: "confirm",
      snapshot: changed,
    });
  });

  test("a failed settings read reports the reason and can be cancelled", () => {
    const opened = send(select(withAssociation({ pr: PR }), "pr"), key("p"));
    const failed = send(
      opened.model,
      AppMessage.LoadedMergeSnapshot({
        token: tokenOf(opened),
        snapshot: null,
        error: "snapshot unavailable",
      }),
    ).model;
    expect(prMenuOptions(failed.prMenu?.state ?? null)).toContainEqual({
      id: "unavailable",
      disabled: true,
      label: expect.stringContaining("snapshot unavailable"),
    });
    expect(send(failed, key("escape")).model.prMenu).toBeNull();
  });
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

  test("Escape goes back from review without another settings read", () => {
    const back = send(confirmMenu(), key("escape"));
    expect(commandNames(back)).toEqual([]);
    expect(back.model.prMenu?.state.screen).toBe("actions");
    expect(optionIds(back.model)).toContain("merge");
  });

  test("choosing a PR supersedes a pending settings read", () => {
    const opened = send(
      select(
        withAssociation({ pr: PR, explicit: true, candidates: [PR] }),
        "pr",
      ),
      key("p"),
    );
    const choosing = choose(opened.model, "choose").model;
    const late = send(
      choosing,
      AppMessage.LoadedMergeSnapshot({
        token: tokenOf(opened),
        snapshot: snapshot(),
        error: null,
      }),
    );
    expect(late.model.prMenu?.state.screen).toBe("choose");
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
      kind: "action",
      repoPath: REPO,
    });
  });

  test("a saved link without facts or candidates can be cleared offline", () => {
    const selected = select(
      withAssociation({ pr: null, explicit: true }),
      "candidate-group",
    );
    const opened = send(selected, key("p")).model;
    expect(optionIds(opened)).toEqual(["refresh", "clear"]);
    expect(commandArgs(choose(opened, "clear"), WRITE)).toMatchObject({
      write: {
        type: "clear",
        target: {
          registrationId: repo().id,
          link: { baseRepository: PR.baseRepository, number: PR.number },
        },
      },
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
      write: {
        type: "clear",
        repoPath: REPO,
        branch: "feature",
        target: {
          registrationId: repo().id,
          link: { baseRepository: PR.baseRepository, number: PR.number },
        },
      },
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
        commandNames(
          send(retry, AppMessage.ClickedPrMenuOption({ index: 0, at: 1000 })),
        ),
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
