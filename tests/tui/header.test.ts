import { describe, expect, test } from "vitest";
import { getHeaderLayout } from "../../src/tui/header";

const labels = (columns: number, agentsView = false) => {
  const layout = getHeaderLayout(columns, agentsView);
  return [layout.title, layout.viewLabel, layout.addLabel];
};

describe("header layout", () => {
  test("labels shorten step by step as the terminal narrows", () => {
    expect(labels(18)).toEqual(["wct", "[Agents]", "[+Add]"]);
    expect(labels(17)).toEqual(["wct", "[Agents]", "[+]"]);
    expect(labels(14)).toEqual(["wct", "[A]", "[+]"]);
    expect(labels(8)).toEqual(["", "[A]", "[+]"]);
    expect(labels(6)).toEqual(["", "A", "+"]);
    expect(labels(80, true)).toEqual(["wct", "[Worktrees]", "[+Add]"]);
    expect(labels(10, true)).toEqual(["wct", "[W]", "[+]"]);
  });

  test("the smallest widths drop the gap, then the buttons", () => {
    expect(getHeaderLayout(2, false)).toMatchObject({
      gap: 0,
      viewLabel: "A",
      addLabel: "+",
    });
    expect(labels(1)).toEqual(["", "A", ""]);
    expect(labels(0)).toEqual(["", "", ""]);
  });

  test("the title and controls fit on one row in both views", () => {
    for (const agentsView of [false, true]) {
      for (let width = 0; width <= 24; width++) {
        const { title, gap, viewLabel, addLabel } = getHeaderLayout(
          width,
          agentsView,
        );
        expect(
          title.length + viewLabel.length + gap + addLabel.length,
        ).toBeLessThanOrEqual(width);
      }
    }
  });
});
