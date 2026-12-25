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
    "the merge actions stay visible within the budget at width %i",
    (width) => {
      const full = prMenuLayout(confirm, 0, width, 100);
      expect(full.actions).toMatchObject({ cancel: "esc:back", spaced: true });
      for (let max = full.count; max >= 4; max--) {
        const layout = prMenuLayout(confirm, 0, width, max);
        expect(layout.count).toBe(max);
        const { actions } = layout;
        if (!actions?.confirm) throw new Error("no confirm action");
        expect(actions.confirm).toMatch(/^enter:/);
        expect(
          actions.confirm.length + actions.gap + actions.cancel.length,
        ).toBeLessThanOrEqual(width - 4);
        for (const text of texts(confirm, 0, width, max))
          expect(displayWidth(text)).toBeLessThanOrEqual(width - 4);
      }
    },
  );

  test("short menus drop spacing and explanations before the PR details", () => {
    const full = prMenuLayout(confirm, 0, 70, 100);
    const at = (max: number) => prMenuLayout(confirm, 0, 70, max);
    expect(at(full.count - 1).actions?.spaced).toBe(false);
    expect(at(full.count - 1).rows).toEqual(full.rows);
    expect(full.rows.map((row) => row.id)).not.toContain("description");
    const ids = at(full.count - 2).rows.map((row) => row.id);
    expect(ids).toEqual(["summary", "target", "target", "head", "methods"]);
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
        for (const selected of [1, 4]) {
          const layout = prMenuLayout(state, selected, width, max);
          expect(layout.count).toBe(max);
          const ids = layout.rows.map((row) => row.id);
          expect(ids).toContain("notice");
          expect(ids).toContain(
            ["blocked", "choose", "open", "refresh", "clear"][selected],
          );
        }
      const blocked = { ...state, notice: undefined };
      for (const max of [5, 4])
        expect(texts(blocked, 1, 70, max)).toEqual([
          "  Merge: changes requested",
          "▸ Change PR…",
        ]);
      expect(prMenuLayout(blocked, 0, 70, 4).actions).toBeNull();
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
