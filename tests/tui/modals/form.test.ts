import { describe, expect, test } from "vitest";
import {
  buildProfileItems,
  cycleField,
  emptyList,
  filterItems,
  initialSessionOptions,
  moveListIndex,
  moveProfile,
  positionFooter,
  resolveField,
  resolveSessionSubmit,
  scrollbarThumb,
  scrollList,
  selectListIndex,
  type SessionOptions,
  updateProfileQuery,
} from "../../../src/tui/modals/form";

const profiles = ["backend", "frontend"];

const withQuery = (query: string, index = 0): SessionOptions => ({
  ...initialSessionOptions,
  profile: { query, index, scroll: 0 },
});

describe("session options", () => {
  test("the profile list starts with the default option", () => {
    expect(buildProfileItems(profiles).map((item) => item.label)).toEqual([
      "(default)",
      "backend",
      "frontend",
    ]);
  });

  test("without configured profiles nothing is required", () => {
    expect(resolveSessionSubmit([], withQuery("anything"))).toEqual({
      canSubmit: true,
      profile: undefined,
    });
  });

  test("the default option omits the profile and a named one passes through", () => {
    expect(resolveSessionSubmit(profiles, withQuery(""))).toEqual({
      canSubmit: true,
      profile: undefined,
    });
    expect(resolveSessionSubmit(profiles, withQuery("", 2))).toEqual({
      canSubmit: true,
      profile: "frontend",
    });
  });

  test("a filter without matches blocks submit", () => {
    expect(resolveSessionSubmit(profiles, withQuery("zzz")).canSubmit).toBe(
      false,
    );
  });

  test("arrows stay within the matches, even when there are none", () => {
    let options = moveProfile(profiles, initialSessionOptions, -1);
    expect(options.profile.index).toBe(0);
    options = moveProfile(profiles, withQuery("zzz"), 1);
    expect(options.profile.index).toBe(0);
    options = moveProfile(profiles, withQuery("", 2), 1);
    expect(options.profile.index).toBe(2);
  });

  test("filtering to no matches and back recovers a valid selection", () => {
    let options = withQuery("", 2);
    options = updateProfileQuery(profiles, options, "zzz");
    expect(resolveSessionSubmit(profiles, options).canSubmit).toBe(false);
    options = updateProfileQuery(profiles, options, "front");
    expect(resolveSessionSubmit(profiles, options)).toEqual({
      canSubmit: true,
      profile: "frontend",
    });
  });
});

describe("list selection", () => {
  test("filters case-insensitively by substring", () => {
    const items = [
      { label: "Feature-A", value: "a" },
      { label: "main", value: "m" },
    ];
    expect(filterItems(items, "")).toBe(items);
    expect(filterItems(items, "feat").map((item) => item.value)).toEqual(["a"]);
    expect(filterItems(items, "zzz")).toEqual([]);
  });

  test("selection reveals itself with minimal movement", () => {
    let list = selectListIndex(emptyList, 7, 10);
    expect(list).toEqual({ query: "", index: 7, scroll: 3 });
    list = moveListIndex(list, -1, 10);
    expect(list.scroll).toBe(3);
    list = selectListIndex(list, 1, 10);
    expect(list.scroll).toBe(1);
    expect(selectListIndex(emptyList, 99, 10).index).toBe(9);
    expect(selectListIndex(emptyList, -3, 10).index).toBe(0);
  });

  test("wheel scrolling keeps the selection and stays in range", () => {
    let list = scrollList(emptyList, 2, 10);
    expect(list).toEqual({ query: "", index: 0, scroll: 2 });
    list = scrollList(list, 50, 10);
    expect(list.scroll).toBe(5);
    expect(scrollList(list, -50, 10).scroll).toBe(0);
    expect(scrollList(emptyList, 1, 4).scroll).toBe(0);
    // The next keyboard move reveals the selection again.
    expect(moveListIndex(list, 1, 10).scroll).toBe(1);
  });

  test("the position footer counts from one and handles empty lists", () => {
    expect(positionFooter(0, 3)).toBe("1 of 3");
    expect(positionFooter(9, 3)).toBe("3 of 3");
    expect(positionFooter(0, 0)).toBe("0 of 0");
  });
});

describe("field focus", () => {
  const fields = ["branch", "autoSwitch", "submit"] as const;

  test("Tab and Shift+Tab wrap", () => {
    expect(cycleField(fields, "submit", 1)).toBe("branch");
    expect(cycleField(fields, "branch", -1)).toBe("submit");
  });

  test("a field that no longer exists enters from either end", () => {
    expect(cycleField(fields, "profile" as never, 1)).toBe("branch");
    expect(cycleField(fields, "profile" as never, -1)).toBe("submit");
    expect(resolveField(fields, "profile" as never)).toBe("branch");
    expect(resolveField(fields, "submit")).toBe("submit");
  });
});

describe("list scrollbar", () => {
  test("hides when every item fits", () => {
    expect(scrollbarThumb(5, 5, 0)).toBeNull();
    expect(scrollbarThumb(3, 5, 0)).toBeNull();
  });

  test("sits at the start and end of an overflowing list", () => {
    expect(scrollbarThumb(10, 5, 0)).toEqual({ start: 0, end: 3 });
    expect(scrollbarThumb(10, 5, 5)).toEqual({ start: 2, end: 5 });
  });

  test("keeps a one-row thumb for very long lists", () => {
    expect(scrollbarThumb(1000, 5, 0)).toEqual({ start: 0, end: 1 });
    expect(scrollbarThumb(1000, 5, 995)).toEqual({ start: 4, end: 5 });
  });
});
