import { describe, expect, test } from "vitest";
import {
  detectDoubleClick,
  mouseClickTargetId,
} from "../../src/tui/input/mouse";

describe("double-click actions", () => {
  test("requires two clicks on the same target within the interval", () => {
    const first = detectDoubleClick(null, "wt:alpha/a", 1000);
    expect(first.isDoubleClick).toBe(false);
    expect(detectDoubleClick(first.history, "wt:alpha/a", 1300)).toEqual({
      isDoubleClick: true,
      history: null,
    });
    expect(
      detectDoubleClick(first.history, "wt:alpha/b", 1300).isDoubleClick,
    ).toBe(false);
    expect(
      detectDoubleClick(first.history, "wt:alpha/a", 1500).isDoubleClick,
    ).toBe(false);
  });

  test("treats different wrapped lines of one item as different targets", () => {
    const first = detectDoubleClick(
      null,
      mouseClickTargetId("detail:alpha/pr-1", 4),
      1000,
    );
    expect(
      detectDoubleClick(
        first.history,
        mouseClickTargetId("detail:alpha/pr-1", 5),
        1200,
      ).isDoubleClick,
    ).toBe(false);
  });
});
