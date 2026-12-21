import { describe, expect, test } from "vitest";
import { RegistrationId } from "../../../src/services/identities";
import type { PrFacts } from "../../../src/services/pr-model";
import { derive } from "../../../src/tui/app/derive";
import { AppMessage } from "../../../src/tui/app/messages";
import type { AppModel } from "../../../src/tui/app/model";
import { emptyPrState } from "../../../src/tui/app/services";
import { workspaceIdentityKey } from "../../../src/tui/lifecycle";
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

const BRANCH = "feature";
const OPEN_PR = "wct/tui/OpenPrInBrowser";

function withAssociation(association: {
  pr?: PrFacts;
  candidates?: PrFacts[];
  newerOpenPr?: number;
}): AppModel {
  return send(
    loaded([repo(["main", BRANCH])]),
    AppMessage.ChangedPrState({
      state: {
        ...emptyPrState(),
        associations: new Map([
          [
            workspaceIdentityKey(REPO, BRANCH),
            {
              pr: association.pr ?? null,
              candidates: association.candidates ?? [],
              newerOpenPr: association.newerOpenPr ?? null,
              fetchedAt: 1,
              lastError: null,
            },
          ],
        ]),
      },
    }),
  ).model;
}

const PR = prFacts({ number: 7, headRefName: BRANCH, title: "Fix login" });

const selected = (model: AppModel): TreeItem | undefined =>
  derive(model).treeItems[model.nav.selectedIndex];

const kindOf = (model: AppModel) => {
  const item = selected(model);
  return item?.type === "detail" ? item.detailKind : item?.type;
};

const labels = (model: AppModel) =>
  derive(model).treeItems.flatMap((item) =>
    item.type === "detail" ? [item.label] : [],
  );

/** Selects the first detail row under the expanded feature Workspace. */
const onFirstDetail = (model: AppModel) =>
  send(model, ...keys("down", "down", "right", "down")).model;

function selectNewerPr(model: AppModel, number: number) {
  const label = `Newer open PR: #${number}`;
  const steps = labels(model).indexOf(label);
  const hint = send(
    model,
    ...Array.from({ length: steps }, () => key("down")),
  ).model;
  expect(selected(hint)).toMatchObject({ label });
  return hint;
}

let clock = 50_000;
function doubleClickSelected(model: AppModel): AppModel {
  const itemIndex = model.nav.selectedIndex;
  const rowIndex = derive(model).rows.findIndex(
    (row) => row.itemIndex === itemIndex,
  );
  clock += 1_000;
  const click = () =>
    AppMessage.ClickedTreeRow({ itemIndex, rowIndex, at: (clock += 50) });
  return send(model, click(), click()).model;
}

describe("PR rows", () => {
  test.each(["default changed", "registration replaced"])(
    "a queued PR update cannot restore a selection after the %s",
    (change) => {
      const model = withAssociation({ pr: PR, candidates: [PR] });
      const original = repo();
      const state = {
        ...model.pr,
        registrationIds: new Map([[REPO, original.id]]),
      };
      const next =
        change === "default changed"
          ? { ...original, defaultBranch: BRANCH }
          : { ...original, id: RegistrationId("replacement") };
      const observed = send(
        { ...model, pr: state },
        AppMessage.ReceivedRepos({
          observed: { seq: 2, repos: [next] },
        }),
      ).model;
      const queued = send(observed, AppMessage.ChangedPrState({ state })).model;
      for (const tree of [observed, queued]) {
        const entry = tree.pr.associations.get(
          workspaceIdentityKey(REPO, BRANCH),
        );
        if (change === "default changed")
          expect(entry).toMatchObject({ pr: null, candidates: [PR] });
        else expect(entry).toBeUndefined();
      }
    },
  );

  test("Enter on a PR row opens the PR", () => {
    const model = onFirstDetail(withAssociation({ pr: PR }));
    expect(kindOf(model)).toBe("pr");
    const opened = send(model, ...keys("enter"));
    expect(commandNames(opened)).toEqual([OPEN_PR]);
    expect(commandArgs(opened, OPEN_PR)).toMatchObject({
      repoPath: REPO,
      number: 7,
      url: PR.url,
    });
  });

  test("expanding a PR uses cached requests and Enter targets the review", () => {
    const url = PR.url + "#pullrequestreview-42";
    const pr: PrFacts = {
      ...PR,
      reviewDecision: "CHANGES_REQUESTED",
      reviews: {
        requests: [{ login: "alice", excerpt: "Fix fallback", url }],
        more: false,
        approvals: 0,
      },
    };
    const expanded = send(
      onFirstDetail(withAssociation({ pr })),
      ...keys("right", "down", "down"),
    );
    expect(commandNames(expanded)).toEqual([]);
    expect(selected(expanded.model)).toMatchObject({
      label: "@alice · Fix fallback",
    });
    expect(commandArgs(send(expanded.model, key("enter")), OPEN_PR)).toEqual({
      repoPath: REPO,
      number: 7,
      url,
    });
    expect(kindOf(send(expanded.model, key("left")).model)).toBe("pr");
  });

  test("selection follows a check when same-named checks reorder", () => {
    const lint = {
      id: "CR_1",
      name: "lint",
      required: true,
      outcome: "failed",
    } as const;
    const other = { ...lint, id: "CR_2", required: false };
    const before = withAssociation({ pr: { ...PR, checks: [lint, other] } });
    const expanded = send(
      onFirstDetail(before),
      ...keys("right", "down", "down"),
    ).model;
    expect(selected(expanded)).toMatchObject({
      label: "failed · required · lint",
    });
    const refreshed = withAssociation({ pr: { ...PR, checks: [other, lint] } });
    const after = send(
      expanded,
      AppMessage.ChangedPrState({ state: refreshed.pr }),
    ).model;
    expect(after.nav.selectedIndex).toBe(expanded.nav.selectedIndex + 1);
    expect(selected(after)).toMatchObject({
      label: "failed · required · lint",
    });
  });

  test("a newer PR hint without a matching candidate cannot activate the parent", () => {
    const model = send(
      onFirstDetail(withAssociation({ pr: PR, newerOpenPr: 9 })),
      ...keys("right"),
    ).model;
    expect(labels(model)).toEqual(
      expect.arrayContaining(["Fix login", "Newer open PR: #9"]),
    );
    const hint = selectNewerPr(model, 9);
    const actions = send(hint, ...keys("enter", "p"));
    expect(commandNames(actions)).toEqual([]);
    expect(actions.model.prMenu).toBeNull();
  });

  test("Enter and p target the newer open PR when the merged PR has the same number elsewhere", () => {
    const merged = prFacts({
      baseRepository: "other/repo",
      number: PR.number,
      state: "MERGED",
    });
    const expanded = send(
      onFirstDetail(
        withAssociation({
          pr: merged,
          candidates: [PR],
          newerOpenPr: PR.number,
        }),
      ),
      ...keys("right"),
    ).model;
    const hint = selectNewerPr(expanded, 7);
    expect(commandArgs(send(hint, ...keys("enter")), OPEN_PR)).toEqual({
      repoPath: REPO,
      number: PR.number,
      url: PR.url,
    });
    const menu = send(hint, ...keys("p"));
    expect(menu.model.prMenu?.state.target).toMatchObject({
      kind: "candidate",
      pr: PR,
    });
    expect(commandNames(menu)).toEqual([]);
    expect(kindOf(send(hint, ...keys("left")).model)).toBe("pr");
  });

  test("Left on a PR detail selects the PR row and collapses it", () => {
    const onTitle = send(
      onFirstDetail(withAssociation({ pr: PR })),
      ...keys("right", "down"),
    ).model;
    expect(kindOf(onTitle)).toBe("pr-title");
    const back = send(onTitle, ...keys("left")).model;
    expect(kindOf(back)).toBe("pr");
    expect(back.expandedPrKeys.size).toBe(0);
    expect(labels(back)).not.toContain("Fix login");
  });

  test("Left collapses an expanded PR, then its Workspace", () => {
    const expanded = send(
      onFirstDetail(withAssociation({ pr: PR })),
      ...keys("right"),
    ).model;
    const collapsedPr = send(expanded, ...keys("left")).model;
    expect(kindOf(collapsedPr)).toBe("pr");
    expect(collapsedPr.expandedPrKeys.size).toBe(0);

    const collapsedWorkspace = send(collapsedPr, ...keys("left")).model;
    expect(kindOf(collapsedWorkspace)).toBe("worktree");
    expect(labels(collapsedWorkspace)).toEqual([]);
  });

  test("double-clicking a PR row toggles its details; a detail row only selects", () => {
    const opened = doubleClickSelected(
      onFirstDetail(withAssociation({ pr: PR })),
    );
    expect(opened.expandedPrKeys.size).toBe(1);

    const onTitle = send(opened, ...keys("down")).model;
    const clickedTitle = doubleClickSelected(onTitle);
    expect(kindOf(clickedTitle)).toBe("pr-title");
    expect(clickedTitle.expandedPrKeys.size).toBe(1);

    const closed = doubleClickSelected(send(onTitle, ...keys("up")).model);
    expect(closed.expandedPrKeys.size).toBe(0);
  });
});

describe("candidate PR rows", () => {
  const candidates = [
    prFacts({ number: 11, headRefName: BRANCH, title: "First try" }),
    prFacts({ number: 12, headRefName: BRANCH, title: "Second try" }),
  ];

  test("a candidate group expands to its PRs and Enter opens one", () => {
    const group = onFirstDetail(withAssociation({ candidates }));
    expect(kindOf(group)).toBe("candidate-group");
    expect(labels(group)).toEqual(["2 candidate PRs"]);

    const candidate = send(group, ...keys("right", "down")).model;
    expect(kindOf(candidate)).toBe("candidate");
    expect(labels(candidate)).toHaveLength(3);
    expect(labels(candidate)[1]).toContain("#11 First try");

    const opened = send(candidate, ...keys("enter"));
    expect(commandNames(opened)).toEqual([OPEN_PR]);
    expect(commandArgs(opened, OPEN_PR)).toMatchObject({ number: 11 });
  });

  test("Left on a candidate returns to the collapsed group", () => {
    const candidate = send(
      onFirstDetail(withAssociation({ candidates })),
      ...keys("right", "down", "down"),
    ).model;
    expect(labels(candidate)[2]).toContain("#12");
    const back = send(candidate, ...keys("left")).model;
    expect(kindOf(back)).toBe("candidate-group");
    expect(labels(back)).toEqual(["2 candidate PRs"]);
  });
});

test("a failed browser open is reported", () => {
  const model = onFirstDetail(withAssociation({ pr: PR }));
  const failed = send(
    model,
    AppMessage.CompletedPrOpen({ error: "Failed to open PR #7: no browser" }),
  ).model;
  expect(failed.actionError?.message).toBe("Failed to open PR #7: no browser");
  expect(
    send(model, AppMessage.CompletedPrOpen({ error: null })).model.actionError,
  ).toBeNull();
});
