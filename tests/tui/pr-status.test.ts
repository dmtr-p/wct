import { describe, expect, test } from "vitest";
import { RegistrationId } from "../../src/services/identities";
import type { PrFacts } from "../../src/services/pr-model";
import { workspaceIdentityKey } from "../../src/tui/lifecycle";
import {
  compactPrSegments,
  derivePrPresentation,
  type PrPrimaryStatus,
} from "../../src/tui/pr-status";
import {
  buildTreeItems,
  buildTreeRows,
  firstRowForItem,
  prExpansionKey,
  resolveRecoveredSelectionIndex,
  treeItemId,
  treeItemParentId,
} from "../../src/tui/tree-helpers";
import type { RepoInfo } from "../../src/tui/types";
import { displayWidth } from "../../src/tui/utils/display-width";

function compactPrText(...args: Parameters<typeof compactPrSegments>): string {
  return compactPrSegments(...args)
    .map((segment) => segment.text)
    .join("");
}

function facts(overrides: Partial<PrFacts> = {}): PrFacts {
  return {
    baseRepository: "base/repo",
    number: 150,
    id: "PR-id",
    url: "https://github.com/base/repo/pull/150",
    title: "Fix session cleanup",
    state: "OPEN",
    isDraft: false,
    headRepository: "alice/repo",
    headRefName: "feature",
    headOid: "abc",
    baseRefName: "main",
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    isMergeQueueEnabled: false,
    isQueued: false,
    updatedAt: "2026-09-27T00:00:00Z",
    checks: [{ name: "test", outcome: "passed", required: true }],
    checksComplete: true,
    fetchedAt: 1,
    lastError: null,
    ...overrides,
  };
}

describe("PR status derivation", () => {
  test.each([
    [{ state: "MERGED", isDraft: true }, "merged"],
    [{ state: "CLOSED", mergeable: "CONFLICTING" }, "closed"],
    [{ isDraft: true }, "draft"],
    [{ isQueued: true }, "queued"],
    [
      { mergeable: "CONFLICTING", reviewDecision: "CHANGES_REQUESTED" },
      "conflicts",
    ],
    [{ reviewDecision: "CHANGES_REQUESTED" }, "blocked"],
    [{ mergeStateStatus: "BEHIND" }, "behind"],
    [{ reviewDecision: "REVIEW_REQUIRED" }, "waiting"],
    [
      { checks: [{ name: "test", required: true, outcome: "failed" }] },
      "blocked",
    ],
    [
      { checks: [{ name: "test", required: true, outcome: "pending" }] },
      "waiting",
    ],
    [
      { checks: [{ name: "test", required: true, outcome: "cancelled" }] },
      "blocked",
    ],
    [
      { checks: [{ name: "test", required: true, outcome: "unknown" }] },
      "blocked",
    ],
    [{ checksComplete: false }, "stale"],
    [{ lastError: "offline" }, "stale"],
    [{ checks: null }, "unknown"],
    [{ mergeStateStatus: "BLOCKED" }, "blocked"],
    [{ mergeable: "UNKNOWN" }, "checking…"],
    [{ mergeStateStatus: null }, "unknown"],
    [{ isDraft: null }, "unknown"],
    [{ checks: [] }, "ready"],
    [{ mergeStateStatus: "HAS_HOOKS" }, "ready"],
    [{}, "ready"],
  ] satisfies [Partial<PrFacts>, PrPrimaryStatus][])(
    "shows merge status for %j",
    (overrides: Partial<PrFacts>, primary) => {
      expect(derivePrPresentation(facts(overrides)).primary).toBe(primary);
    },
  );

  test("non-blocking requests are yellow and cached reviews are identified", () => {
    const status = derivePrPresentation(
      facts({
        reviewDetailsUnavailable: true,
        reviews: {
          requests: [{ login: "amy", excerpt: "Check the fallback", url: "" }],
          approvals: 1,
          more: false,
        },
      }),
    );
    expect(status.primary).toBe("ready");
    expect(status.review?.tone).toBe("yellow");
    expect(status.details).toContainEqual({
      key: "review-status",
      text: "Review details may be outdated",
      tone: "yellow",
    });
    expect(status.details.find((d) => d.key.startsWith("request:"))?.tone).toBe(
      "yellow",
    );
  });

  test("changes requested and mixed results are visible alongside conflicts", () => {
    const pr = facts({
      mergeable: "CONFLICTING",
      reviewDecision: "CHANGES_REQUESTED",
      reviews: {
        requests: [
          {
            login: "mia",
            excerpt: "Fix this\nplease",
            url: "https://github.com/base/repo/pull/150#pullrequestreview-1",
          },
        ],
        approvals: 1,
        more: false,
      },
      threads: { unresolved: 3, more: true },
      checks: [
        { name: "lint", required: true, outcome: "passed" },
        { name: "linux", required: true, outcome: "failed" },
        { name: "mac", required: false, outcome: "pending" },
      ],
    });
    const status = derivePrPresentation(pr);
    const row = compactPrText(150, status, 80);
    expect(row).toContain("conflicts");
    expect(row).toContain("changes requested (1)");
    expect(row).toContain("✓1 ✗1 ◌1");
    expect(status.review?.tone).toBe("red");
    expect(status.details.map((d) => d.text)).toEqual([
      pr.title,
      "@mia · Fix this please",
      "1 approval · 3+ unresolved threads",
      "failed · required · linux",
      "pending · optional · mac",
    ]);
    for (let width = 1; width < 90; width++)
      expect(
        displayWidth(compactPrText(150, status, width)),
      ).toBeLessThanOrEqual(width);
    const narrow = compactPrText(150, status, 40);
    expect(narrow).toContain("changes");
    expect(narrow).toContain("✗1");
  });

  test("an optional failure remains distinct from an unknown requirement", () => {
    const status = (required: boolean | null) =>
      derivePrPresentation(
        facts({
          mergeStateStatus: "UNSTABLE",
          checks: [{ name: "links", outcome: "failed", required }],
        }),
      );
    expect(status(false).primary).toBe("ready");
    expect(compactPrText(150, status(false), 80)).toContain("✗1 opt");
    expect(status(null).details[1]?.text).toContain("requirement unknown");
    expect(compactPrText(150, status(null), 80)).not.toContain("opt");
  });

  test("stale rows never show ready and preserve the warning in narrow panes", () => {
    const status = derivePrPresentation(
      facts({ lastError: "fatal: offline\nhint: retry" }),
    );
    expect(compactPrText(150, status, 80)).not.toContain("ready");
    expect(compactPrText(150, status, 18)).toContain("#150 stale");
    expect(compactPrText(0, status, 18)).toContain("#? stale");
    expect(status.details.find((d) => d.key === "updated")?.text).toContain(
      "fatal: offline hint: retry",
    );
    expect(
      compactPrText(
        150,
        derivePrPresentation(facts({ checksComplete: false })),
        80,
      ),
    ).toContain("checks ?");
  });

  test.each(["MERGED", "CLOSED"] as const)(
    "stale %s rows keep the warning when the lifecycle label does not fit",
    (state) => {
      const status = derivePrPresentation(
        facts({ state, lastError: "offline" }),
      );
      expect(compactPrText(150, status, 18)).toBe("#150 stale");
      expect(compactPrText(150, status, 19)).toBe(
        `#150 ${state.toLowerCase()} · stale`,
      );
    },
  );

  test("column padding never displaces a check count that fits unaligned", () => {
    const outcomes = [
      "passed",
      "failed",
      "pending",
      "cancelled",
      "unknown",
    ] as const;
    const status = derivePrPresentation(
      facts({
        reviewDecision: "CHANGES_REQUESTED",
        checks: outcomes.flatMap((outcome) =>
          Array.from({ length: outcome === "passed" ? 100 : 10 }, () => ({
            name: "build",
            outcome,
            required: true,
          })),
        ),
      }),
    );
    for (const width of [45, 46, 47, 65, 80]) {
      const row = compactPrText(150, status, width);
      expect(row).toContain("✓100 ✗10 ◌10 ⊘10 ?10");
      expect(displayWidth(row)).toBeLessThanOrEqual(width);
    }
    expect(compactPrText(150, status, 80).indexOf("✓100")).toBe(52);
  });

  test("closed and merged PRs omit live signals", () => {
    const row = compactPrText(
      150,
      derivePrPresentation(facts({ state: "MERGED" })),
      80,
    );
    expect(row.trim()).toMatch(/^▸ #150 +merged$/);
  });
});

function repo(): RepoInfo {
  return {
    id: RegistrationId("repo"),
    repoPath: "/repo",
    project: "repo",
    profileNames: [],
    worktrees: [
      {
        branch: "feature",
        path: "/repo-feature",
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      },
    ],
  };
}

describe("PR tree rows", () => {
  test("wrapped Unicode title remains one selectable item across visual rows", () => {
    const pr = facts({ title: "修正 session cleanup 🧪 ".repeat(6) });
    const identity = workspaceIdentityKey("/repo", "feature");
    const prKey = prExpansionKey(identity, pr);
    const items = buildTreeItems({
      repos: [repo()],
      expandedWorkspaceKeys: new Set([
        workspaceIdentityKey("/repo", "feature"),
      ]),
      prData: new Map([[identity, pr]]),
      expandedPrKeys: new Set([prKey]),
      panes: new Map(),
    });
    const titleIndex = items.findIndex(
      (item) => item.type === "detail" && item.detailKind === "pr-title",
    );
    const rows = buildTreeRows({
      items,
      repos: [repo()],
      expandedWorkspaceKeys: new Set([
        workspaceIdentityKey("/repo", "feature"),
      ]),
      maxWidth: 28,
    });
    expect(
      rows.filter((row) => row.itemIndex === titleIndex).length,
    ).toBeGreaterThan(1);
    expect(firstRowForItem(rows, titleIndex)).not.toBeNull();
    expect(
      new Set(
        rows
          .filter((row) => row.itemIndex === titleIndex)
          .map((row) => row.itemIndex),
      ),
    ).toEqual(new Set([titleIndex]));
  });

  test.each(["pr-title", "pr-fact"] as const)(
    "collapsing a PR recovers a selected %s to its compact row",
    (detailKind) => {
      const pr = facts();
      const identity = workspaceIdentityKey("/repo", "feature");
      const build = (expanded: boolean) =>
        buildTreeItems({
          repos: [repo()],
          expandedWorkspaceKeys: new Set([identity]),
          expandedPrKeys: expanded
            ? new Set([prExpansionKey(identity, pr)])
            : new Set(),
          prData: new Map([[identity, pr]]),
          panes: new Map(),
        });
      const before = build(true);
      const selectedIndex = before.findIndex(
        (item) => item.type === "detail" && item.detailKind === detailKind,
      );
      const selected = before[selectedIndex];
      if (!selected) throw new Error("Missing PR detail");
      const after = build(false);
      const recovered = resolveRecoveredSelectionIndex({
        prevTree: before,
        prevRepos: [repo()],
        treeItems: after,
        prevSelectionId: treeItemId(selected, [repo()]),
        prevSelectionParentId: treeItemParentId(selected, [repo()]),
        selectedIndex,
        repos: [repo()],
      });
      expect(after[recovered ?? -1]).toMatchObject({
        type: "detail",
        detailKind: "pr",
        meta: { prKey: prExpansionKey(identity, pr), expanded: false },
      });
    },
  );

  test("candidate group has Workspace identity and removal recovers to group", () => {
    const candidate = facts();
    const identity = workspaceIdentityKey("/repo", "feature");
    const associations = new Map([
      [
        identity,
        {
          pr: null,
          candidates: [candidate],
          newerOpenPr: null,
          fetchedAt: 1,
          lastError: null,
        },
      ],
    ]);
    const build = (expanded: boolean) =>
      buildTreeItems({
        repos: [repo()],
        expandedWorkspaceKeys: new Set([
          workspaceIdentityKey("/repo", "feature"),
        ]),
        prData: new Map(),
        associations,
        expandedPrKeys: expanded
          ? new Set([`${identity}\0candidates`])
          : new Set(),
        panes: new Map(),
      });
    const before = build(true);
    const selectedIndex = before.findIndex(
      (item) => item.type === "detail" && item.detailKind === "candidate",
    );
    const selected = before[selectedIndex];
    expect(selected).toBeDefined();
    if (!selected) return;
    const after = build(false);
    const recovered = resolveRecoveredSelectionIndex({
      prevTree: before,
      prevRepos: [repo()],
      treeItems: after,
      prevSelectionId: treeItemId(selected, [repo()]),
      prevSelectionParentId: treeItemParentId(selected, [repo()]),
      selectedIndex,
      repos: [repo()],
    });
    expect(after[recovered ?? -1]).toMatchObject({
      type: "detail",
      detailKind: "candidate-group",
    });
  });

  test("expanding the same PR in one Workspace leaves the other collapsed", () => {
    const sharedPr = facts();
    const first = workspaceIdentityKey("/repo", "feature");
    const second = workspaceIdentityKey("/repo", "other");
    const multiRepo = repo();
    multiRepo.worktrees.push({
      branch: "other",
      path: "/repo-other",
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    });
    const items = buildTreeItems({
      repos: [multiRepo],
      expandedWorkspaceKeys: new Set([
        workspaceIdentityKey("/repo", "feature"),
        workspaceIdentityKey("/repo", "other"),
      ]),
      prData: new Map([
        [first, sharedPr],
        [second, sharedPr],
      ]),
      expandedPrKeys: new Set([prExpansionKey(first, sharedPr)]),
      panes: new Map(),
    });
    expect(
      items.filter(
        (item) => item.type === "detail" && item.detailKind === "pr-title",
      ),
    ).toHaveLength(1);
  });

  test("selection recovery does not infer detail type from a branch name", () => {
    const baseRepo = repo();
    const firstWorktree = baseRepo.worktrees[0];
    if (!firstWorktree) throw new Error("Missing fixture worktree");
    const namedRepo = {
      ...baseRepo,
      worktrees: [
        { ...firstWorktree, branch: "feat/pr/login" },
        ...baseRepo.worktrees.slice(1),
      ],
    };
    namedRepo.worktrees.push({
      branch: "other",
      path: "/repo-other",
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    });
    const pane = {
      type: "detail" as const,
      repoIndex: 0,
      worktreeIndex: 0,
      detailKind: "pane" as const,
      label: "shell",
      meta: { paneId: "pane-1", window: "0", paneIndex: 0, command: "zsh" },
    };
    const repoItem = { type: "repo" as const, repoIndex: 0 };
    const firstItem = {
      type: "worktree" as const,
      repoIndex: 0,
      worktreeIndex: 0,
    };
    const secondItem = {
      type: "worktree" as const,
      repoIndex: 0,
      worktreeIndex: 1,
    };
    const after = [repoItem, firstItem, secondItem];
    const before = [repoItem, firstItem, pane, secondItem];
    expect(
      resolveRecoveredSelectionIndex({
        prevTree: before,
        prevRepos: [namedRepo],
        treeItems: after,
        prevSelectionId: treeItemId(pane, [namedRepo]),
        prevSelectionParentId: treeItemParentId(pane, [namedRepo]),
        selectedIndex: 2,
        repos: [namedRepo],
      }),
    ).toBeNull();
  });
});
