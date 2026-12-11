import { describe, expect, test } from "vitest";
import { getHeaderLayout } from "../../src/tui/header";

const labels = (columns: number, agentsView = false) => {
  const layout = getHeaderLayout(columns, agentsView);
  return [layout.title, layout.viewToggle.label, layout.addProject.label];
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
      viewToggle: { label: "A" },
      addProject: { label: "+" },
    });
    expect(labels(1)).toEqual(["", "A", ""]);
    expect(labels(0)).toEqual(["", "", ""]);
  });

  test("button columns end at the right edge, separated by the gap", () => {
    for (const columns of [80, 17, 14, 8, 6, 3]) {
      const { gap, viewToggle, addProject } = getHeaderLayout(columns, false);
      expect(addProject.lastColumn).toBe(columns);
      expect(addProject.lastColumn - addProject.firstColumn + 1).toBe(
        addProject.label.length,
      );
      expect(viewToggle.lastColumn - viewToggle.firstColumn + 1).toBe(
        viewToggle.label.length,
      );
      expect(addProject.firstColumn - viewToggle.lastColumn - 1).toBe(gap);
      expect(viewToggle.firstColumn).toBeGreaterThanOrEqual(1);
    }
  });
});
