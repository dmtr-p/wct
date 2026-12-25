import { describe, expect, test } from "vitest";
import type {
  AssociatedTarget,
  PrActionTarget,
  PrMenuState,
} from "../../src/tui/pr-actions";
import { prMenuLayout } from "../../src/tui/pr-menu-layout";
import { displayWidth } from "../../src/tui/utils/display-width";
import { prFacts } from "../helpers/pr";

const pr = prFacts({ number: 7, headRefName: "feature/" + "x".repeat(60) });
const target: AssociatedTarget = {
  kind: "pr",
  repoPath: "/tmp/repo",
  branch: "feature",
  candidates: [],
  explicit: false,
  pr,
};

const confirm: PrMenuState = {
  screen: "confirm",
  route: "direct",
  method: "SQUASH",
  target,
  snapshot: {
    pr,
    queueRequired: false,
    methods: ["SQUASH", "REBASE", "MERGE"],
    configurationError: null,
  },
};

function texts(state: PrMenuState, selected: number, w: number, max: number) {
  return prMenuLayout(state, selected, w, max).rows.map((row) =>
    row.cells.map((cell) => cell.prefix + cell.text).join("  "),
  );
}

describe("prMenuLayout", () => {
  test.each([70, 40, 30, 24])(
    "confirmation stays last and within its budget at width %i",
    (width) => {
      const full = prMenuLayout(confirm, 0, width, 100);
      expect(full.rows.at(-1)?.id).toBe("confirm");
      for (let max = full.count; max >= 4; max--) {
        const layout = prMenuLayout(confirm, 0, width, max);
        expect(layout.count).toBe(max);
        expect(layout.rows.slice(-2).map((row) => row.id)).toEqual([
          "cancel",
          "confirm",
        ]);
        for (const text of texts(confirm, 0, width, max))
          expect(displayWidth(text)).toBeLessThanOrEqual(width - 4);
      }
    },
  );

  test("short menus drop explanations before the PR details", () => {
    const full = prMenuLayout(confirm, 0, 70, 100);
    const ids = prMenuLayout(confirm, 0, 70, full.count - 2).rows.map(
      (row) => row.id,
    );
    expect(ids).not.toContain("hint");
    expect(ids).not.toContain("description");
    expect(ids).toEqual(expect.arrayContaining(["summary", "target", "head"]));
  });

  test.each([24, 70])(
    "blockers and notices stay visible in a short menu at width %i",
    (width) => {
      const state: PrMenuState = {
        screen: "actions",
        target: { ...target, explicit: true, candidates: [pr] },
        mergeCheck: { status: "blocked", reason: "changes requested" },
        notice: "Head changed: abc1234 → def5678. Nothing submitted.",
      };
      const { count } = prMenuLayout(state, 0, width, 100);
      for (let max = count - 1; max >= 4; max--)
        for (const selected of [0, 3]) {
          const layout = prMenuLayout(state, selected, width, max);
          expect(layout.count).toBe(max);
          const ids = layout.rows.map((row) => row.id);
          expect(ids).toContain("notice");
          expect(ids).toContain(
            ["choose", "open", "refresh", "clear"][selected],
          );
        }
      const blocked = { ...state, notice: undefined };
      expect(texts(blocked, 0, 70, 5)).toEqual([
        "▸ Change PR…",
        "  Merge: changes requested",
      ]);
      expect(texts(blocked, 0, 70, 4)).toEqual([
        "▸ Change PR…",
        "  Merge: changes requested",
      ]);
      expect(prMenuLayout(blocked, 0, 70, 4).closeHint).toBe(false);
    },
  );

  test("a long candidate list scrolls to its selection", () => {
    const group: PrActionTarget = {
      kind: "group",
      repoPath: "/tmp/repo",
      branch: "feature",
      explicit: false,
      candidates: Array.from({ length: 12 }, (_, i) =>
        prFacts({ number: 100 + i }),
      ),
    };
    const state: PrMenuState = { screen: "choose", target: group };
    const top = texts(state, 0, 60, 8);
    expect(top).toHaveLength(5);
    expect(top[0]).toMatch(/^▸ .*#100/);
    expect(texts(state, 11, 60, 8).at(-1)).toMatch(/^▸ .*#111/);
  });
});
