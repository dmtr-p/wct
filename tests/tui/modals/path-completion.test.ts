import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  completePathValue,
  expandTilde,
  getParentAndPrefix,
  matchingDirectories,
} from "../../../src/tui/modals/path-completion";

let home: string | undefined;
beforeEach(() => {
  home = Bun.env.HOME;
  Bun.env.HOME = "/home/tester";
});
afterEach(() => {
  Bun.env.HOME = home;
});

describe("getParentAndPrefix", () => {
  test.each([
    ["/Users/me/co", "/Users/me/", "co"],
    ["/Users/me/", "/Users/me/", ""],
    ["/", "/", ""],
    ["", "/", ""],
  ])("splits %j", (input, parent, prefix) => {
    expect(getParentAndPrefix(input)).toEqual({ parent, prefix });
  });
});

describe("expandTilde", () => {
  test("expands a leading ~ or ~/ only", () => {
    expect(expandTilde("~")).toBe("/home/tester");
    expect(expandTilde("~/code")).toBe("/home/tester/code");
    expect(expandTilde("/a/~/b")).toBe("/a/~/b");
    expect(expandTilde("~other/code")).toBe("~other/code");
    expect(expandTilde("/plain")).toBe("/plain");
  });
});

describe("completePathValue", () => {
  test("replaces the prefix with the directory and a slash", () => {
    expect(completePathValue("/src/al", "alpha")).toBe("/src/alpha/");
  });

  test("keeps a leading tilde", () => {
    expect(completePathValue("~/co", "code")).toBe("~/code/");
  });
});

describe("matchingDirectories", () => {
  test("matches the typed prefix case-insensitively", () => {
    const directories = ["Alpha", "beta", "alps"];
    expect(matchingDirectories("/src/al", directories)).toEqual([
      "Alpha",
      "alps",
    ]);
    expect(matchingDirectories("/src/", directories)).toBe(directories);
  });
});
