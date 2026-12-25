import { TestOpenTuiEvents } from "@effect/ui-opentui/testing";
import { Effect, Layer, Stream } from "effect";
import { Query, Renderer } from "effect/ui";
import { describe, expect, test, vi } from "vitest";
import { runBunPromise } from "../../../src/effect/runtime";
import { liveGitHubService } from "../../../src/services/github-service";
import { RegistrationId } from "../../../src/services/identities";
import type { WorkspacePrEntry } from "../../../src/services/pr-cache-service";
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
import {
  prMenuOptions,
  prMenuTitle,
  usePrOptionId,
} from "../../../src/tui/pr-actions";
import type { RepoInfo, TreeItem } from "../../../src/tui/types";
import { wctTestLayer } from "../../helpers/effect-vitest";
import { prFacts } from "../../helpers/pr";
import { receivedRepos } from "./agents-fixtures";
import {
  commandArgs,
  commandNames,
  key,
  keys,
  loaded,
  REPO,
  repo,
  rested,
  send,
} from "./fixtures";

const FETCH = "wct/tui/FetchMergeSnapshot";
const SUBMIT = "wct/tui/SubmitMerge";
const WRITE = "wct/tui/WritePrAssociation";
const REFRESH = "wct/tui/RefreshPrs";
const REFRESH_MENU = "wct/tui/RefreshPrMenu";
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
function select(model: AppModel, kind: Detail["detailKind"]): AppModel {
  let next = send(model, ...keys("down", "down", "right")).model;
  for (let step = 0; step < 20; step++) {
    const item = derive(next).treeItems[next.nav.selectedIndex];
    if (item?.type === "detail" && item.detailKind === kind) return next;
    const collapsed =
      item?.type === "detail" &&
      item.detailKind === "candidate-group" &&
      !item.meta.expanded;
    next = send(next, key(collapsed ? "right" : "down")).model;
  }
  throw new Error(`No ${kind} row`);
}

const tokenOf = (transition: Transition, name = FETCH) =>
  commandArgs<{ token: number }>(transition, name).token;

const options = ({ prMenu }: AppModel) =>
  prMenu ? prMenuOptions(prMenu.state) : [];
const optionIds = (model: AppModel) => options(model).map(({ id }) => id);
const option = (model: AppModel, id: string) =>
  options(model).find((item) => item.id === id);
const selectedId = (model: AppModel) =>
  optionIds(model)[model.prMenu?.selected ?? -1];
const title = ({ prMenu }: AppModel) => prMenu && prMenuTitle(prMenu.state);
/** The option that links a PR with the default base repository. */
const use = (number: number) => usePrOptionId({ ...PR, number });

type Association = Parameters<typeof withAssociation>[0];

/** Select a row, then open its menu. */
const openMenu = (
  association: Association = { pr: PR },
  kind: Detail["detailKind"] = "pr",
) => send(select(withAssociation(association), kind), key("p"));

/** Answer the merge rule lookup that `opened` started. */
const loadRules = (
  opened: Transition,
  result: MergeSnapshot | null = snapshot(),
  model = opened.model,
) =>
  send(
    model,
    AppMessage.LoadedMergeSnapshot({
      token: tokenOf(opened),
      snapshot: result,
      error: result ? null : "denied",
    }),
  );

type MergeResult = Partial<Parameters<typeof AppMessage.CompletedMerge>[0]>;

/** Answer the submission that `submitting` started. */
const completeMerge = (
  submitting: Transition,
  result: MergeResult,
  model = submitting.model,
) =>
  send(
    model,
    AppMessage.CompletedMerge({
      token: tokenOf(submitting, SUBMIT),
      repoPath: REPO,
      outcome: null,
      error: null,
      ...result,
    }),
  );

/** Click an option or action. A burst follows the previous input at once. */
function choose(
  model: AppModel,
  id: string,
  { burst = false } = {},
): Transition {
  const ready = burst ? model : rested(model);
  if (id === "confirm" || id === "cancel")
    return send(ready, AppMessage.ClickedPrMenuAction({ target: id }));
  const index = optionIds(ready).indexOf(id);
  if (index < 0)
    throw new Error(`No ${id} option in ${optionIds(ready).join(", ")}`);
  return send(ready, AppMessage.ClickedPrMenuOption({ index }));
}

function readyMenu(loadedSnapshot = snapshot(), explicit = false) {
  const opened = openMenu({ pr: PR, candidates: [PR], explicit });
  return loadRules(opened, loadedSnapshot).model;
}

/** A merge confirmation for `current`, as after choosing Merge or Queue. */
function confirmMenu(current = snapshot()) {
  return rested(
    choose(readyMenu(current), current.queueRequired ? "queue" : "merge").model,
  );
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
    const review = send(menu, key("enter"));
    expect(commandNames(review)).toEqual([]);
    expect(review.model.prMenu?.state.screen).toBe("confirm");
    const submitted = send(
      rested(review.model),
      ...keys("enter", "enter", "escape", "p"),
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
    expect(options(verified)).toMatchObject([
      { id: "submitting", label: "#7 · Merging…" },
    ]);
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
      const review = choose(readyMenu(current), action).model;
      for (const id of ["confirm", "cancel"]) {
        const burst = { burst: true };
        const second = choose(review, id, burst);
        const third = choose(second.model, id, burst);
        for (const { model, commands } of [second, third]) {
          expect(model.prMenu?.state.screen).toBe("confirm");
          expect(commands).toEqual([]);
        }
        // Only the wait started by the last click can end the pause.
        const stale = review.prMenu?.pauses.click ?? -1;
        const early = send(
          third.model,
          AppMessage.ResumedPrMenuInput({ id: stale }),
        ).model;
        expect(commandNames(choose(early, "confirm", burst))).toEqual([]);
        expect(commandNames(choose(third.model, "confirm"))).toEqual([SUBMIT]);
      }
      // Enter may already be held when the click lands.
      expect(commandNames(send(review, key("enter")))).toEqual([]);
      expect(commandNames(send(rested(review), key("enter")))).toEqual([
        SUBMIT,
      ]);
    },
  );

  test("a held Enter cannot run through the merge screen", () => {
    const opened = send(readyMenu(), key("enter")).model;
    expect(opened.prMenu?.state.screen).toBe("confirm");
    let held = opened;
    for (let i = 0; i < 20; i++) {
      const stale = held.prMenu?.pauses.enter ?? -1;
      const repeated = send(held, key("enter"));
      expect(repeated.commands).toEqual([]);
      // Every repeat restarts the wait, whatever its delay and interval.
      held = send(
        repeated.model,
        AppMessage.ResumedPrMenuInput({ id: stale }),
      ).model;
      expect(held.prMenu?.pauses.enter).not.toBeNull();
    }
    expect(commandNames(send(rested(held), key("enter")))).toEqual([SUBMIT]);
    // A deliberate click works while Enter is ignored.
    const click = opened.prMenu?.pauses.click ?? -1;
    const clickable = send(
      opened,
      AppMessage.ResumedPrMenuInput({ id: click }),
    ).model;
    expect(commandNames(send(clickable, key("enter")))).toEqual([]);
    expect(commandNames(choose(clickable, "confirm", { burst: true }))).toEqual(
      [SUBMIT],
    );
    // An arrow key shows that Enter is no longer held.
    expect(commandNames(send(opened, ...keys("right", "enter")))).toEqual([
      SUBMIT,
    ]);
  });

  test("double-clicking Choose PR cannot link a candidate", () => {
    const other = prFacts({ number: 8, headRefName: "feature" });
    const opened = openMenu(
      { pr: null, candidates: [PR, other] },
      "candidate-group",
    ).model;
    const choosing = choose(opened, "choose").model;
    const second = choose(choosing, use(7), { burst: true });
    expect(commandNames(second)).toEqual([]);
    expect(second.model.prMenu?.state.screen).toBe("choose");
    expect(commandNames(choose(second.model, use(7)))).toEqual([WRITE]);
  });

  test("merge comes first and is selected once its rules are checked", () => {
    const opened = openMenu();
    expect(selectedId(opened.model)).toBe("checking");
    expect(commandNames(send(opened.model, key("enter")))).toEqual([]);
    const loadedWith = (model: AppModel, result: MergeSnapshot | null) =>
      loadRules(opened, result, model).model;
    const ready = loadedWith(opened.model, snapshot());
    expect(optionIds(ready)).toEqual(["merge", "open", "refresh"]);
    expect(selectedId(ready)).toBe("merge");
    // A selection made during the check stays where it is.
    const moved = send(opened.model, key("down")).model;
    expect(selectedId(loadedWith(moved, snapshot()))).toBe("open");
    // An unavailable merge cannot be selected.
    expect(selectedId(loadedWith(opened.model, null))).toBe("open");
  });

  test("known blockers show a reason without reading settings", () => {
    const pr = { ...PR, reviewDecision: "CHANGES_REQUESTED" as const };
    const opened = openMenu({ pr });
    expect(commandNames(opened)).toEqual([]);
    expect(options(opened.model)).toContainEqual({
      id: "blocked",
      disabled: true,
      label: "Merge: changes requested",
    });
  });

  test("a failed submission restores the mode, reports the error, and refreshes", () => {
    const submitting = choose(confirmMenu(), "confirm");
    const failed = completeMerge(submitting, {
      error: "submission failed",
    });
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
    expect(title(review)).toBe("Merge PR");
    expect(
      choose(review, "method:MERGE", { burst: true }).model.prMenu?.state,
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
    expect(title(confirming)).toBe("Add to merge queue");
    expect(confirming.prMenu?.state).toMatchObject({ route: "queue" });
    expect(confirming.prMenu?.state).not.toHaveProperty("method");
    const submitted = choose(confirming, "confirm");
    expect(commandArgs<object>(submitted, SUBMIT)).not.toHaveProperty("method");
    const verified = send(
      submitted.model,
      AppMessage.VerifiedMerge({ token: tokenOf(submitted, SUBMIT) }),
    ).model;
    expect(option(verified, "submitting")?.label).toBe(
      "#7 · Adding to merge queue…",
    );
    const done = completeMerge(submitted, {
      outcome: "PR #7 queued",
    });
    expect(done.model.prMenu).toBeNull();
    expect(done.model.mode.type).toBe("Expanded");
    expect(done.model.prOutcome).toBe("PR #7 queued");
    expect(commandNames(done)).toEqual([REFRESH]);
  });

  test("a merge that now needs the queue offers the queue instead", () => {
    const changed = snapshot({ queueRequired: true, methods: null });
    const notice = completeMerge(choose(confirmMenu(), "confirm"), {
      error: "routing changed",
      changed,
    }).model;
    expect(option(notice, "merge")).toBeUndefined();
    expect(option(notice, "queue")).toBeDefined();
  });

  test("a status change preserves reviewer warnings for the same commit", () => {
    const submitting = send(
      confirmMenu(snapshot({ pr: reviewedPr })),
      key("enter"),
    );
    const changed = snapshot({ pr: { ...PR, mergeStateStatus: "UNSTABLE" } });
    const notice = completeMerge(submitting, {
      error: "changed",
      changed,
    });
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
      key("enter"),
    );
    const changed = snapshot({ pr: { ...PR, headOid: "new-head" } });
    const notice = completeMerge(submitting, {
      error: "changed",
      changed,
    });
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
    const opened = openMenu();
    const failed = loadRules(opened, null).model;
    expect(options(failed)).toContainEqual({
      id: "unavailable",
      disabled: true,
      label: expect.stringContaining("denied"),
    });
    expect(send(failed, key("escape")).model.prMenu).toBeNull();
  });
});

describe("stale PR menu results", () => {
  test.each([
    { outcome: "success", result: snapshot() },
    { outcome: "failure", result: null },
  ])(
    "a delayed snapshot $outcome after dismissal changes nothing",
    ({ result }) => {
      const opened = openMenu();
      const closed = send(opened.model, key("escape")).model;
      const late = loadRules(opened, result, closed);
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
    const late = loadRules(first, snapshot(), reopened.model).model;
    expect(late.prMenu).toBe(reopened.model.prMenu);
  });

  test("Escape goes back from review without another settings read", () => {
    const back = send(confirmMenu(), key("escape"));
    expect(commandNames(back)).toEqual([]);
    expect(back.model.prMenu?.state.screen).toBe("actions");
    expect(optionIds(back.model)).toContain("merge");
  });

  test("choosing a PR supersedes a pending settings read", () => {
    const opened = openMenu({ pr: PR, explicit: true, candidates: [PR] });
    const choosing = choose(opened.model, "choose").model;
    const late = loadRules(opened, snapshot(), choosing);
    expect(late.model.prMenu?.state.screen).toBe("choose");
  });
});

describe("Refresh in the PR menu", () => {
  const other = prFacts({ number: 8, headRefName: "feature" });
  const finish = (
    refreshing: Transition,
    association: Association | null,
    error?: string,
  ) => {
    const { pr } = withAssociation(association ?? { pr: PR });
    return send(
      refreshing.model,
      AppMessage.CompletedPrMenuRefresh({
        token: tokenOf(refreshing, REFRESH_MENU),
        state: {
          ...pr,
          ...(association ? {} : { associations: new Map() }),
          errors: new Map(error ? [[REPO, error]] : []),
        },
      }),
    );
  };

  test("keeps the menu open, shows progress, then rechecks the merge", () => {
    const refreshing = send(readyMenu(), ...keys("down", "down", "enter"));
    expect(commandNames(refreshing)).toEqual([REFRESH_MENU]);
    expect(refreshing.model.mode.type).toBe("PrMenu");
    expect(option(refreshing.model, "refresh")).toMatchObject({
      label: "Refreshing…",
      disabled: true,
      progress: true,
    });
    // The old merge check cannot be used while its facts are refreshed.
    expect(option(refreshing.model, "merge")).toBeUndefined();
    expect(send(refreshing.model, key("enter")).commands).toEqual([]);

    const renamed = { ...PR, title: "Renamed" };
    const done = finish(refreshing, { pr: renamed });
    expect(option(done.model, "refresh")?.label).toBe("Refresh");
    expect(selectedId(done.model)).toBe("refresh");
    expect(done.model.prMenu?.state.target).toMatchObject({ pr: renamed });
    expect(commandNames(done)).toEqual([FETCH]);
    const ready = loadRules(done, snapshot({ pr: renamed })).model;
    expect(option(ready, "merge")).toBeDefined();
  });

  test("double-clicking Refresh cannot clear a link that moves under the pointer", () => {
    // A long merge blocker takes two rows, and its replacement takes one.
    const opened = openMenu({ pr: PR, candidates: [PR], explicit: true });
    const menu = loadRules(opened, null).model;
    const refreshing = choose(menu, "refresh").model;
    const second = choose(refreshing, "clear", { burst: true });
    expect(second.commands).toEqual([]);
    expect(second.model.prMenu?.state.screen).toBe("actions");
    // A deliberate click still works before the refresh ends.
    expect(commandNames(choose(second.model, "clear"))).toEqual([WRITE]);
  });

  test("follows a replaced, unlinked or removed PR instead of closing", () => {
    const refreshing = choose(readyMenu(), "refresh");
    // PR state is also published separately, before the refresh completes.
    const published = send(
      refreshing.model,
      AppMessage.ChangedPrState({ state: withAssociation({ pr: other }).pr }),
    ).model;
    expect(published.mode.type).toBe("PrMenu");
    const replaced = finish({ ...refreshing, model: published }, { pr: other });
    expect(replaced.model.prMenu?.state.target).toMatchObject({
      kind: "pr",
      pr: { number: 8 },
    });
    const unlinked = finish(refreshing, { pr: null, candidates: [other] });
    expect(optionIds(unlinked.model)).toEqual(["choose", "refresh"]);
    expect(commandNames(unlinked)).toEqual([]);
    expect(optionIds(finish(refreshing, null).model)).toEqual(["refresh"]);
  });

  test("actions follow a PR published before the refresh ends", () => {
    const refreshing = choose(readyMenu(), "refresh").model;
    const published = send(
      refreshing,
      AppMessage.ChangedPrState({ state: withAssociation({ pr: other }).pr }),
    ).model;
    expect(option(published, "refresh")?.progress).toBe(true);
    expect(
      commandArgs(choose(published, "open"), "wct/tui/OpenPrInBrowser"),
    ).toMatchObject({ number: 8 });
  });

  test("a failure in another Workspace is not reported for this PR", () => {
    const done = finish(
      choose(readyMenu(), "refresh"),
      { pr: PR },
      "sibling timed out",
    );
    expect(option(done.model, "notice")).toBeUndefined();
    expect(commandNames(done)).toEqual([FETCH]);
  });

  test("a replaced PR leaves the choose screen open", () => {
    const opened = openMenu({
      pr: PR,
      explicit: true,
      candidates: [PR, other],
    }).model;
    const choosing = send(
      choose(opened, "choose").model,
      AppMessage.ChangedPrState({
        state: withAssociation({ pr: other, candidates: [PR, other] }).pr,
      }),
    ).model;
    expect(choosing.prMenu?.state.screen).toBe("choose");
    expect(commandArgs(choose(choosing, use(7)), WRITE)).toMatchObject({
      write: { type: "set", branch: "feature", pr: { number: 7 } },
    });
  });

  test("a group that gains a PR shows that PR's actions", () => {
    const group = openMenu(
      { pr: null, candidates: [PR, other] },
      "candidate-group",
    ).model;
    const done = finish(choose(group, "refresh"), { pr: PR });
    expect(done.model.prMenu?.state.target.kind).toBe("pr");
    expect(commandNames(done)).toEqual([FETCH]);
  });

  test("reports a failed refresh in the menu", () => {
    const done = finish(
      choose(readyMenu(), "refresh"),
      { pr: { ...PR, lastError: "offline" } },
      "offline",
    ).model;
    expect(done.mode.type).toBe("PrMenu");
    expect(option(done, "notice")?.label).toBe("Refresh failed: offline");
    expect(option(done, "blocked")).toBeDefined();
  });

  test.each(["candidate-group", "candidate"] as const)(
    "keeps a failed refresh visible on a %s",
    (kind) => {
      const association = { pr: null, candidates: [PR, other] };
      const opened = openMenu(association, kind).model;
      const { pr } = withAssociation(association);
      const failed = {
        ...pr,
        associations: new Map(
          [...pr.associations].map(([id, entry]) => [
            id,
            { ...entry, lastError: "offline" },
          ]),
        ),
        errors: new Map([[REPO, "offline"]]),
      };
      const refreshing = choose(opened, "refresh");
      const completed = AppMessage.CompletedPrMenuRefresh({
        token: tokenOf(refreshing, REFRESH_MENU),
        state: failed,
      });
      const published = AppMessage.ChangedPrState({ state: failed });
      const unrelated = AppMessage.ChangedPrState({
        state: { ...failed, refreshing: new Set(["/tmp/unrelated"]) },
      });
      for (const messages of [[completed], [published, completed]]) {
        const done = send(refreshing.model, ...messages, unrelated).model;
        expect(option(done, "notice")?.label).toBe("Refresh failed: offline");
        expect(option(done, "refresh")?.label).toBe("Refresh");
      }
    },
  );

  test("Escape closes the menu and a late result changes nothing", () => {
    const refreshing = choose(readyMenu(), "refresh");
    const closed = send(refreshing.model, key("escape")).model;
    expect(closed.prMenu).toBeNull();
    expect(finish({ ...refreshing, model: closed }, { pr: other }).model).toBe(
      closed,
    );
  });
});

describe("a PR linked by another session", () => {
  const other = prFacts({ number: 8, headRefName: "feature" });
  const newer = prFacts({ number: 9, headRefName: "feature" });
  const publish = (association: Partial<WorkspacePrEntry>) => {
    const { pr } = withAssociation({ pr: null, candidates: [PR, other] });
    return AppMessage.ChangedPrState({
      state: {
        ...pr,
        associations: new Map(
          [...pr.associations].map(([id, entry]) => [
            id,
            { ...entry, ...association },
          ]),
        ),
      },
    });
  };
  const linkNewer = publish({
    pr: newer,
    explicit: true,
    link: { baseRepository: newer.baseRepository, number: 9 },
  });
  const open = (kind: "candidate-group" | "candidate") =>
    openMenu({ pr: null, candidates: [PR, other] }, kind).model;

  test.each([
    { name: "group actions", model: () => open("candidate-group") },
    { name: "candidate actions", model: () => open("candidate") },
    {
      name: "the choose screen",
      model: () => choose(open("candidate-group"), "choose").model,
    },
  ])("replaces $name with the linked PR's actions", ({ model }) => {
    const linked = send(model(), linkNewer);
    expect(linked.model.prMenu?.state).toMatchObject({
      screen: "actions",
      target: { kind: "pr", explicit: true, pr: { number: 9 } },
    });
    expect(commandNames(linked)).toEqual([FETCH]);
    expect(optionIds(linked.model)).toContain("choose");
    // Enter aimed at the old candidate cannot replace the new link.
    expect(commandNames(send(linked.model, key("enter")))).toEqual([]);
  });

  test("a held Enter cannot act through a linked PR and a click", () => {
    const held = send(open("candidate-group"), key("enter"), linkNewer).model;
    const clicked = choose(held, "choose").model;
    expect(clicked.prMenu?.state.screen).toBe("choose");
    expect(send(clicked, ...keys("enter", "enter")).commands).toEqual([]);
  });

  test("a click aimed at a candidate cannot reach the linked PR's actions", () => {
    const linked = send(
      rested(choose(open("candidate-group"), "choose").model),
      linkNewer,
    ).model;
    for (const id of ["choose", "open", "refresh", "clear"]) {
      const clicked = choose(linked, id, { burst: true });
      expect(clicked.commands).toEqual([]);
      expect(clicked.model.prMenu?.state.screen).toBe("actions");
    }
    expect(commandNames(choose(linked, "clear"))).toEqual([WRITE]);
  });

  test("Enter cannot link the neighbor of a candidate that disappears", () => {
    const choosing = rested(choose(open("candidate-group"), "choose").model);
    const updated = rested(
      send(choosing, publish({ candidates: [other, newer] })).model,
    );
    expect(updated.prMenu?.selected).toBe(-1);
    expect(send(updated, key("enter")).commands).toEqual([]);
    for (const [move, number] of [
      ["down", 8],
      ["up", 9],
    ] as const)
      expect(
        commandArgs(send(updated, ...keys(move, "enter")), WRITE),
      ).toMatchObject({ write: { pr: { number } } });
  });

  test("Enter cannot link the same PR number in another base repository", () => {
    const choosing = rested(choose(open("candidate-group"), "choose").model);
    const moved = [PR, other].map((pr) => ({ ...pr, baseRepository: "a/b" }));
    const updated = rested(
      send(choosing, publish({ candidates: moved })).model,
    );
    expect(updated.prMenu?.selected).toBe(-1);
    expect(send(updated, key("enter")).commands).toEqual([]);
  });

  test("candidate changes update the choose screen in place", () => {
    const choosing = send(
      choose(open("candidate-group"), "choose").model,
      key("down"),
    ).model;
    expect(optionIds(choosing)).toEqual([use(7), use(8)]);
    const updated = send(
      choosing,
      publish({ candidates: [newer, PR, other] }),
    ).model;
    expect(updated.prMenu?.state.screen).toBe("choose");
    expect(optionIds(updated)).toEqual([use(9), use(7), use(8)]);
    expect(selectedId(updated)).toBe(use(8));
  });
});

describe("PR menu during refreshes", () => {
  const NOTHING = "Nothing submitted";
  const gone = () => receivedRepos([repo(["main"])]);
  const failed = (...others: RepoInfo[]) =>
    receivedRepos([
      { ...repo([]), error: "Failed to inspect repository" },
      ...others,
    ]);
  const unlinked = () =>
    AppMessage.ChangedPrState({
      state: { ...withAssociation({ pr: PR }).pr, associations: new Map() },
    });
  /** Whether the whole dialog is inside the viewport. */
  const dialogVisible = (model: AppModel) => {
    const { rows, scrollOffset, viewportRows } = derive(model);
    const dialog = rows.flatMap((row, index) =>
      row.kind === "confirmation" ? [index] : [],
    );
    return (
      dialog.length > 0 &&
      (dialog[0] ?? 0) >= scrollOffset &&
      (dialog.at(-1) ?? 0) < scrollOffset + viewportRows
    );
  };
  const linked = (pr: PrFacts | null, candidates: PrFacts[] = []) =>
    AppMessage.ChangedPrState({
      state: withAssociation({ pr, candidates }).pr,
    });

  test("closes when the repository is registered again", () => {
    const candidates = [PR, prFacts({ number: 8, headRefName: "feature" })];
    const group = openMenu({ pr: null, candidates }, "candidate-group").model;
    const again = receivedRepos([
      { ...repo(), id: RegistrationId("registration-2") },
    ]);
    for (const menu of [group, choose(group, "choose").model]) {
      const { model, commands } = send(menu, again);
      expect(model.prMenu).toBeNull();
      expect(commands.map(({ name }) => name)).not.toContain(WRITE);
    }
  });

  test("closes when the Workspace's PR is replaced or unlinked", () => {
    const other = prFacts({ number: 8, headRefName: "feature" });
    for (const menu of [readyMenu(), confirmMenu()]) {
      expect(send(menu, linked({ ...PR, title: "Renamed" })).model.prMenu).toBe(
        menu.prMenu,
      );
      for (const change of [linked(other), linked(null, [other]), unlinked()]) {
        const closed = send(menu, change).model;
        expect(closed.prMenu).toBeNull();
        expect(closed.mode.type).toBe("Expanded");
      }
    }
  });

  test("a failed repository scan leaves a merge review open", () => {
    const menu = confirmMenu();
    const during = send(menu, failed()).model;
    expect(during.prMenu?.state.screen).toBe("confirm");
    expect(dialogVisible(during)).toBe(true);
    // The scan failure says nothing about a replaced PR.
    expect(
      send(during, linked(prFacts({ number: 8 }))).model.prMenu,
    ).toBeNull();
    const recovered = send(during, receivedRepos([repo()])).model;
    expect(recovered.prMenu?.state.screen).toBe("confirm");
  });

  test.each([8, 10, 12, 16])(
    "recovering from a failed scan at height %i keeps the menu visible and its selection",
    (height) => {
      // The menu waits at the end of the list during the failure. With another
      // project below, that can be the same row it returns to.
      const other = {
        ...repo(["main"]),
        id: RegistrationId("registration-2"),
        repoPath: `${REPO}-other`,
        project: "other",
      };
      for (const extra of [0, 3, 4, 5, 12]) {
        const repos = [
          repo([
            "main",
            "feature",
            ...Array.from({ length: extra }, (_, i) => `z${i}`),
          ]),
          other,
        ];
        const model = send(
          loaded(repos, { pr: withAssociation({ pr: PR }).pr }),
          AppMessage.ResizedTerminal({ width: 60, height }),
        ).model;
        const selected = select(model, "pr");
        const opened = send(selected, key("p")).model;
        const recovered = send(
          opened,
          failed(other),
          receivedRepos(repos),
        ).model;
        expect(dialogVisible(recovered)).toBe(true);
        const closed = send(recovered, key("escape")).model;
        expect(closed.nav.selectedIndex).toBe(selected.nav.selectedIndex);
        expect(closed.nav.scrollOffset).toBe(selected.nav.scrollOffset);
      }
    },
  );

  test.each([
    { change: "disappears", message: gone },
    { change: "changes PR", message: () => linked(prFacts({ number: 8 })) },
    { change: "loses its PR", message: unlinked },
  ])(
    "reports an unsubmitted merge when the Workspace $change first",
    ({ message }) => {
      const submitting = choose(confirmMenu(), "confirm");
      const waiting = send(submitting.model, message()).model;
      expect(waiting.prMenu?.state.screen).toBe("submitting");
      const done = completeMerge(
        submitting,
        {
          error: "routing changed",
          changed: snapshot({ methods: ["MERGE"] }),
        },
        waiting,
      ).model;
      expect(done.prMenu).toBeNull();
      expect(done.actionError?.message).toContain(NOTHING);
    },
  );

  test("the menu opened right after an automatic close scrolls into view", () => {
    const branches = Array.from({ length: 12 }, (_, i) => `z${i}`);
    const base = withAssociation({ pr: PR });
    const [entry] = base.pr.associations.values();
    if (!entry) throw new Error("no association");
    const all = loaded([repo(["main", "feature", ...branches])], {
      pr: {
        ...base.pr,
        associations: new Map(
          ["feature", "z0"].map((branch) => [
            workspaceIdentityKey(REPO, branch),
            entry,
          ]),
        ),
      },
      expandedWorkspaceKeys: new Set([workspaceIdentityKey(REPO, "z0")]),
    });
    const small = send(
      all,
      AppMessage.ResizedTerminal({ width: 60, height: 10 }),
    ).model;
    const opened = send(select(small, "pr"), key("p")).model;
    const closed = send(
      opened,
      receivedRepos([repo(["main", ...branches])]),
    ).model;
    expect(closed.prMenu).toBeNull();
    const target = derive(closed).treeItems.findIndex(
      (item) => item.type === "detail" && item.detailKind === "pr",
    );
    expect(target).toBeGreaterThan(0);
    const reopened = send(
      { ...closed, nav: { ...closed.nav, selectedIndex: target } },
      key("p"),
    ).model;
    expect(reopened.mode.type).toBe("PrMenu");
    expect(dialogVisible(reopened)).toBe(true);
    if (closed.mode.type === "Expanded")
      expect(closed.expandedWorkspaceKeys).toContain(closed.mode.workspaceKey);
  });

  /** A close whose dialog went away with its checkout before the client moved. */
  function vanishedClose() {
    const { pr } = withAssociation({ pr: PR });
    const model = loaded([repo(["main", "feature", "other"])], { pr });
    const closing = send(model, ...keys("down", "down", "down", "c", "enter"));
    const [id] = closing.model.lifecycle.keys();
    if (!id) throw new Error("no lifecycle entry");
    const vanished = send(
      closing.model,
      receivedRepos([repo(["main", "feature"])]),
      ...keys("up", "up", "up", "up"),
    ).model;
    return { vanished, moved: AppMessage.MovedClientAway({ key: id }) };
  }

  test("a finished client move leaves an open menu in place", () => {
    const { vanished, moved } = vanishedClose();
    const opened = send(select(vanished, "pr"), key("p"), moved).model;
    expect(opened.mode.type).toBe("PrMenu");
    const again = send(opened, key("escape"), key("p"));
    expect(again.model.mode.type).toBe("PrMenu");
    expect(commandNames(again)).toEqual([FETCH]);
  });

  test.each([
    ["?", "Shortcuts"],
    ["/", "Search"],
    ["o", "OpenModal"],
    ["a", "AddProjectModal"],
    ["down", "Navigate"],
  ])("a finished client move after %s leaves %s open", (name, type) => {
    const { vanished, moved } = vanishedClose();
    const opened = send(vanished, key(name)).model;
    expect(opened.mode.type).toBe(type);
    expect(send(opened, moved).model.mode.type).toBe(type);
  });

  test("shows the PR row when it was scrolled above the viewport", () => {
    const base = withAssociation({ pr: PR });
    const model = loaded(
      [
        repo([
          "main",
          "feature",
          ...Array.from({ length: 30 }, (_, i) => `z${i}`),
        ]),
      ],
      { pr: base.pr },
    );
    const selected = select(model, "pr");
    const row = derive(selected).rows.findIndex(
      ({ itemIndex }) => itemIndex === selected.nav.selectedIndex,
    );
    const scrolled = send(
      selected,
      AppMessage.ScrolledTree({ delta: row + 1 }),
    ).model;
    expect(scrolled.nav.scrollOffset).toBe(row + 1);
    const opened = send(scrolled, key("p")).model;
    expect(opened.nav.scrollOffset).toBe(row);
    expect(send(opened, key("escape")).model.nav.scrollOffset).toBe(row + 1);
  });
});

describe("PR associations from the menu", () => {
  const other = prFacts({ number: 8, headRefName: "feature" });

  test("a candidate group chooses a PR to associate", () => {
    const opened = openMenu(
      { pr: null, candidates: [PR, other] },
      "candidate-group",
    );
    expect(commandNames(opened)).toEqual([]);
    expect(optionIds(opened.model)).toEqual(["choose", "refresh"]);
    const choosing = choose(opened.model, "choose").model;
    expect(title(choosing)).toBe("Choose PR");
    expect(optionIds(choosing)).toEqual([use(7), use(8)]);
    const written = choose(choosing, use(8));
    expect(written.model.prMenu).toBeNull();
    expect(written.model.work).toBe(1);
    expect(commandArgs(written, WRITE)).toEqual({
      write: {
        type: "set",
        registrationId: repo().id,
        repoPath: REPO,
        branch: "feature",
        pr: other,
      },
      outcome: "Associated PR #8 with 'feature'",
    });
  });

  test("a candidate row can be used, opened in GitHub, or refreshed", () => {
    const opened = openMenu(
      { pr: null, candidates: [PR, other] },
      "candidate",
    ).model;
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
    expect(commandArgs(choose(opened, "refresh"), REFRESH_MENU)).toMatchObject({
      repoPath: REPO,
    });
  });

  test("a saved link without facts or candidates can be cleared offline", () => {
    const opened = openMenu(
      { pr: null, explicit: true },
      "candidate-group",
    ).model;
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

  test("a linked PR without candidates has nothing to change to", () => {
    const opened = openMenu({ pr: PR, explicit: true }).model;
    expect(optionIds(opened)).toEqual(["checking", "open", "refresh", "clear"]);
  });

  test("an explicit association offers Change and Clear", () => {
    const opened = readyMenu(snapshot(), true);
    expect(option(opened, "choose")?.label).toBe("Change PR…");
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
      const opened = openMenu(
        { pr: null, candidates: [PR], explicit: true },
        "candidate",
      ).model;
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
      const done = completeMerge(
        submitting,
        { outcome, error },
        quitting.model,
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
      const opened = openMenu(
        { pr: null, candidates: [PR], explicit: true },
        "candidate",
      ).model;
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
