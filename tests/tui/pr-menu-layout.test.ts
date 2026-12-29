import { describe, expect, test } from "vitest";
import { RegistrationId } from "../../src/services/identities";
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
  registrationId: RegistrationId("repo"),
  repoPath: "/tmp/repo",
  branch: "feature",
  candidates: [],
  explicit: false,
  pr,
};

const confirm: Extract<PrMenuState, { screen: "confirm"; route: "direct" }> = {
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
  test.each([70, 40, 30, 28, 24, 22, 20])(
    "the merge action names its method within the budget at width %i",
    (width) => {
      const names = { SQUASH: "squash", REBASE: "rebase", MERGE: "merge com" };
      for (const method of ["SQUASH", "REBASE", "MERGE"] as const) {
        const state = { ...confirm, method };
        const full = prMenuLayout(state, 0, width, 100);
        expect(full.actions).toMatchObject({
          cancel: "esc:back",
          spaced: true,
        });
        for (let max = full.count; max >= 5; max--) {
          const layout = prMenuLayout(state, 0, width, max);
          const { actions, rows } = layout;
          expect(layout.count).toBeLessThanOrEqual(max);
          expect(actions?.confirm).toMatch(
            width >= 40 && method === "MERGE"
              ? /^enter:create a merge commit$/
              : new RegExp(`^enter:${names[method]}`),
          );
          const lengths = [actions?.confirm, actions?.cancel].map(
            (label) => label?.length ?? 0,
          );
          expect(
            actions?.stacked
              ? Math.max(...lengths)
              : lengths.reduce((a, b) => a + b, actions?.gap ?? 0),
          ).toBeLessThanOrEqual(width - 4);
          // The chosen method stays on screen with the arrow keys.
          expect(
            rows.flatMap((row) => row.cells).map((cell) => cell.key),
          ).toContainEqual(expect.stringContaining(`method:${method}`));
          for (const text of texts(state, 0, width, max))
            expect(displayWidth(text)).toBeLessThanOrEqual(width - 4);
        }
      }
    },
  );

  test("a short menu drops its spacing, then scrolls to the selection", () => {
    const full = prMenuLayout(confirm, 0, 70, 100);
    const at = (max: number) => prMenuLayout(confirm, 0, 70, max);
    expect(at(full.count - 1).actions?.spaced).toBe(false);
    expect(at(full.count - 1).rows).toEqual(full.rows);
    const short = at(6);
    expect(short.count).toBe(6);
    expect(short.rows.map((row) => row.id)).toContain("methods");
  });

  test("a long candidate list scrolls to its selection", () => {
    const group: PrActionTarget = {
      kind: "group",
      registrationId: RegistrationId("repo"),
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
