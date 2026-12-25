import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "@effect/vitest";
import { Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { provideBunServices, runBunPromise } from "../../src/effect/runtime";
import { WctCommandError } from "../../src/errors";
import { normalizeGhPr } from "../../src/services/pr-discovery";
import { ProcessExitError } from "../../src/services/process";
import { prFactEnumCases, prFacts } from "../helpers/pr";

type ExecProcess = typeof import("../../src/services/process").execProcess;

const exec = vi.hoisted(() => vi.fn<ExecProcess>());
vi.mock("../../src/services/process", async () => ({
  ...(await vi.importActual<typeof import("../../src/services/process")>(
    "../../src/services/process",
  )),
  execProcess: (...args: Parameters<ExecProcess>) =>
    Effect.suspend(() => exec(...args)),
}));
const { liveGitHubService, makeGitHubService } =
  await import("../../src/services/github-service");
const { fetchPrDetails } = await import("../../src/services/pr-details");
const { fetchMergeSnapshot, submitPrMerge, makeMergeMenuLookup } =
  await import("../../src/services/pr-merge-service");

function page(nodes: unknown[], hasNextPage = false, endCursor?: string) {
  return {
    data: {
      repository: {
        pullRequests: { nodes, pageInfo: { hasNextPage, endCursor } },
      },
    },
  };
}

describe("GitHub raw PR fetching", () => {
  beforeEach(() => exec.mockReset());

  test.each([
    ["", false],
    ["origin\thttps://gitlab.com/owner/repo.git (fetch)", false],
    ["origin\thttps://github.com.example.org/owner/repo (fetch)", false],
    ["origin\tfile:///tmp/github.com/owner/repo (fetch)", false],
    ["origin\thttps://github.com/owner/repo (push)", false],
    ["origin\tgit@github.com:owner/repo.git (fetch)", true],
    ["origin\torg-123@github.com:owner/repo.git (fetch) [blob:none]", true],
    ["origin\tgit@github.com:/owner/repo.git (fetch)", true],
    ["origin\thttps://www.github.com/owner/repo (fetch)", true],
    ["origin\tssh://git@ssh.github.com:443/owner/repo.git (fetch)", true],
    ["origin\tgit+ssh://git@github.com/owner/repo.git (fetch)", true],
    ["origin\tssh+git://git@github.com/owner/repo.git (fetch)", true],
    [
      "origin\thttps://example.org/a/b (fetch)\nupstream\thttps://GitHub.com/a/b.git/ (fetch)",
      true,
    ],
  ] as const)("checks only fetch remotes in %j", async (stdout, expected) => {
    exec.mockReturnValueOnce(
      Effect.succeed({ stdout, stderr: "", exitCode: 0 }),
    );
    expect(
      await runBunPromise(liveGitHubService.supportsRepository("/repo")),
    ).toBe(expected);
    expect(exec).toHaveBeenCalledExactlyOnceWith(
      "git",
      ["remote", "-v"],
      expect.objectContaining({ cwd: "/repo" }),
    );
  });

  test.each([
    ["github.com", true],
    ["gitlab.com", false],
  ] as const)(
    "shares SSH alias checks for %s across refreshes",
    async (host, expected) => {
      const remotes =
        "origin\tgit@work:a/b.git (fetch)\nother\tgit@work:a/c.git (fetch)";
      exec
        .mockReturnValueOnce(ok(remotes))
        .mockReturnValueOnce(ok("hostname " + host))
        .mockReturnValueOnce(ok(remotes));
      const github = await runBunPromise(makeGitHubService());
      for (let i = 0; i < 2; i++)
        expect(await runBunPromise(github.supportsRepository("/repo"))).toBe(
          expected,
        );
      expect(exec).toHaveBeenCalledTimes(3);
      expect(exec).toHaveBeenNthCalledWith(2, "ssh", ["-G", "git@work"], {
        cwd: "/repo",
        forceKillAfter: "1 second",
      });
    },
  );

  test("retries failed SSH checks and refreshes cached nonmatches on demand", async () => {
    const remotes = ok("origin\tgit@work:a/b.git (fetch)");
    exec
      .mockReturnValueOnce(remotes)
      .mockReturnValueOnce(
        Effect.fail(
          new ProcessExitError({
            command: "ssh",
            args: ["-G", "git@work"],
            stdout: "",
            stderr: "bad config",
            exitCode: 255,
          }),
        ),
      )
      .mockReturnValueOnce(remotes)
      .mockReturnValueOnce(ok("hostname gitlab.com"))
      .mockReturnValueOnce(remotes)
      .mockReturnValueOnce(ok("hostname github.com"));
    const github = await runBunPromise(makeGitHubService());
    await expect(
      runBunPromise(github.supportsRepository("/repo")),
    ).rejects.toThrow("Unable to inspect SSH configuration");
    expect(await runBunPromise(github.supportsRepository("/repo"))).toBe(false);
    expect(await runBunPromise(github.supportsRepository("/repo", true))).toBe(
      true,
    );
    expect(exec).toHaveBeenCalledTimes(6);
  });

  test("continues to other aliases after a failed SSH check", async () => {
    exec
      .mockReturnValueOnce(
        ok("origin\tbroken:a/b.git (fetch)\nupstream\twork:a/b.git (fetch)"),
      )
      .mockReturnValueOnce(
        Effect.fail(
          new ProcessExitError({
            command: "ssh",
            args: ["-G", "broken"],
            stdout: "",
            stderr: "bad config",
            exitCode: 255,
          }),
        ),
      )
      .mockReturnValueOnce(ok("hostname github.com"));
    expect(
      await runBunPromise(liveGitHubService.supportsRepository("/repo")),
    ).toBe(true);
  });

  test.each([
    ["gh:user/repo.git", "github.com", ["-G", "gh"], "origin"],
    [
      "git+ssh://git@work/user/repo.git",
      "github.com",
      ["-G", "git@work"],
      "origin",
    ],
    [
      "ssh://git@work:443/user/repo",
      "ssh.github.com",
      ["-G", "-p", "443", "git@work"],
      "origin",
    ],
    ["git@work:user/repo.git", "other.example", ["-G", "git@work"], null],
  ] as const)(
    "verifies the effective SSH host for %s",
    async (url, host, args, expected) => {
      exec
        .mockReturnValueOnce(
          Effect.succeed({
            stdout: `other\tgh:other/repo.git (fetch)\nother\tgh:user/repo.git (push)\norigin\t${url} (fetch)`,
            stderr: "",
            exitCode: 0,
          }),
        )
        .mockReturnValueOnce(
          Effect.succeed({
            stdout: `user git\nhostname ${host}\n`,
            stderr: "",
            exitCode: 0,
          }),
        );
      expect(
        await runBunPromise(
          liveGitHubService.findRemoteForRepo("User", "repo", "/repo"),
        ),
      ).toBe(expected);
      expect(exec).toHaveBeenCalledTimes(2);
      expect(exec).toHaveBeenLastCalledWith("ssh", args, {
        cwd: "/repo",
        forceKillAfter: "1 second",
      });
    },
  );

  test.each([
    ["github.com", "tracked"],
    ["elsewhere.example", "origin"],
  ])(
    "prefers a tracking alias only when %s verifies its fetch URL",
    async (host, expected) => {
      exec
        .mockReturnValueOnce(
          ok(
            "origin\thttps://github.com/user/repo (fetch)\ntracked\twork:user/repo.git (fetch)",
          ),
        )
        .mockReturnValueOnce(ok("tracked\n"))
        .mockReturnValueOnce(ok(`hostname ${host}\n`));
      expect(
        await runBunPromise(
          liveGitHubService.findRemoteForRepo(
            "User",
            "repo",
            "/repo",
            "feature",
          ),
        ),
      ).toBe(expected);
      expect(exec).toHaveBeenLastCalledWith("ssh", ["-G", "work"], {
        cwd: "/repo",
        forceKillAfter: "1 second",
      });
    },
  );

  test.each(prFactEnumCases)(
    "detail fetch normalizes enum fields %j without resetting other facts",
    async (fields, expected) => {
      const pr = prFacts({
        id: "detail-id",
        fetchedAt: 123,
        lastError: "old error",
      });
      exec.mockReturnValueOnce(
        Effect.succeed({
          stdout: JSON.stringify({
            data: {
              repository: {
                p0: {
                  id: "detail-id",
                  number: pr.number,
                  baseRepository: { nameWithOwner: pr.baseRepository },
                  headRefOid: pr.headOid,
                  ...fields,
                  mergeStateStatus: "BLOCKED",
                  isMergeQueueEnabled: true,
                  mergeQueueEntry: { id: "queue-entry" },
                  commits: {
                    nodes: [
                      { commit: { oid: "abc123", statusCheckRollup: null } },
                    ],
                  },
                },
              },
            },
          }),
          stderr: "",
          exitCode: 0,
        }),
      );
      const result = await runBunPromise(
        fetchPrDetails("/repo", "owner/repo", [pr]),
      );
      expect(result).toEqual([
        {
          ...pr,
          ...expected,
          id: "detail-id",
          mergeStateStatus: "BLOCKED",
          reviewDetailsUnavailable: true,
          isMergeQueueEnabled: true,
          isQueued: true,
          checks: [],
          checksComplete: true,
          lastError: null,
        },
      ]);
    },
  );

  test.each([
    {},
    { id: "detail-id", isMergeQueueEnabled: false },
    {
      id: "detail-id",
      commits: { nodes: [{ commit: { statusCheckRollup: null } }] },
    },
  ])(
    "incomplete details %j retain prior facts and freshness",
    async (partial) => {
      const pr = prFacts({ fetchedAt: 123 });
      exec.mockReturnValueOnce(
        Effect.succeed({
          stdout: JSON.stringify({ data: { repository: { p0: partial } } }),
          stderr: "",
          exitCode: 0,
        }),
      );
      const result = await runBunPromise(
        fetchPrDetails("/repo", "owner/repo", [pr]),
      );
      expect(result).toEqual([
        {
          ...pr,
          checksComplete: false,
          lastError: "Incomplete PR detail response",
        },
      ]);
    },
  );

  test("an empty GraphQL errors array still reports a missing repository", async () => {
    exec.mockReturnValueOnce(
      Effect.succeed({
        stdout: JSON.stringify({ data: { repository: null }, errors: [] }),
        stderr: "",
        exitCode: 0,
      }),
    );
    const result = await runBunPromise(
      liveGitHubService.getRawPrs("/repo", "base/repo", [1]),
    );
    expect(result[0]?.error).toContain("Missing repository");
  });

  test.each(["[]", '[{"number":34,"title":"TUI","headRefName":"feat/tui"}]'])(
    "parses the open-PR list %s",
    async (stdout) => {
      exec.mockReturnValueOnce(
        Effect.succeed({
          stdout: JSON.stringify(page(JSON.parse(stdout))),
          stderr: "",
          exitCode: 0,
        }),
      );
      expect(
        await runBunPromise(
          liveGitHubService.listOpenPrs("/repo", "base/repo"),
        ),
      ).toMatchObject({ nodes: JSON.parse(stdout) });
    },
  );

  test("batches bounded head queries and probes open PRs only for crowded branches", async () => {
    const connection = (nodes: unknown[], hasNextPage: boolean) => ({
      nodes,
      pageInfo: { hasNextPage },
    });
    for (const repository of [
      { b0: connection([{ number: 1 }], true), b1: connection([], false) },
      { b0: connection([{ number: 2 }], true) },
    ])
      exec.mockReturnValueOnce(
        Effect.succeed({
          stdout: JSON.stringify({ data: { repository } }),
          stderr: "",
          exitCode: 0,
        }),
      );
    const result = await runBunPromise(
      liveGitHubService.listBranchPrs("/repo", "base/repo", [
        "main",
        "feature",
      ]),
    );
    expect(result.get("main")).toEqual({
      nodes: [{ number: 1 }, { number: 2 }],
      truncated: true,
    });
    expect(exec).toHaveBeenCalledTimes(2);
    const queries = exec.mock.calls.map((call) =>
      call[1]?.find((arg) => arg.startsWith("query=")),
    );
    expect(queries[0]).toContain('pullRequests(first: 20, headRefName: "main"');
    expect(queries[0]).toContain('headRefName: "feature"');
    expect(queries[1]).toContain('headRefName: "main", states: [OPEN]');
    expect(queries[1]).not.toContain('headRefName: "feature"');
  });

  test("isolates failed aliases and never probes an already open-only branch twice", async () => {
    const open = { number: 7, state: "OPEN" };
    exec.mockReturnValueOnce(
      ok(
        JSON.stringify({
          data: {
            repository: {
              b0: { nodes: [open], pageInfo: { hasNextPage: true } },
              b1: { nodes: [], pageInfo: { hasNextPage: false } },
              b2: { nodes: [] },
            },
          },
          errors: [
            { path: ["repository", "b1", "nodes"], message: "unavailable" },
          ],
        }),
      ),
    );
    const result = await runBunPromise(
      liveGitHubService.listBranchPrs(
        "/repo",
        "base/repo",
        ["main", "feature", "broken"],
        new Set(["main"]),
      ),
    );
    expect(exec).toHaveBeenCalledTimes(1);
    const query = exec.mock.calls[0]?.[1]?.find((arg) =>
      arg.startsWith("query="),
    );
    expect(query).toContain('headRefName: "main", states: [OPEN]');
    expect(query).not.toContain('headRefName: "feature", states: [OPEN]');
    expect(result.get("main")).toEqual({ nodes: [open], truncated: true });
    expect(result.get("feature")).toEqual({ nodes: [], error: "unavailable" });
    expect(result.get("broken")).toEqual({
      nodes: [],
      error: "Incomplete branch PR data",
    });
  });

  test("a complete open follow-up supersedes earlier open records and retains terminal facts", async () => {
    const merged = { number: 1, state: "MERGED" };
    exec
      .mockReturnValueOnce(
        respond({
          b0: {
            nodes: [merged, { number: 7, state: "OPEN" }],
            pageInfo: { hasNextPage: true },
          },
        }),
      )
      .mockReturnValueOnce(
        respond({
          b0: {
            nodes: [],
            pageInfo: { hasNextPage: false },
          },
        }),
      );
    const result = await runBunPromise(
      liveGitHubService.listBranchPrs("/repo", "base/repo", ["feature"]),
    );
    expect(result.get("feature")).toEqual({
      nodes: [merged],
      truncated: false,
    });
  });

  test("empty branch batches never list repository PRs", async () => {
    expect(
      await runBunPromise(
        liveGitHubService.listBranchPrs("/repo", "base/repo", []),
      ),
    ).toEqual(new Map());
    await expect(
      runBunPromise(
        liveGitHubService.listBranchPrs("/repo", "base/repo", [""]),
      ),
    ).rejects.toMatchObject({ code: "pr_error" });
    expect(exec).not.toHaveBeenCalled();
  });

  const gatewayFailure = new ProcessExitError({
    command: "gh",
    args: ["api", "graphql"],
    stdout: "",
    stderr: "gh: HTTP 502",
    exitCode: 1,
  });

  it.effect(
    "an exhausted gateway retry leaves later branch batches readable",
    () =>
      Effect.gen(function* () {
        exec
          .mockReturnValueOnce(Effect.fail(gatewayFailure))
          .mockReturnValueOnce(Effect.fail(gatewayFailure))
          .mockReturnValueOnce(Effect.fail(gatewayFailure))
          .mockReturnValueOnce(
            Effect.succeed({
              stdout: JSON.stringify({
                data: {
                  repository: {
                    b0: {
                      nodes: [{ number: 42 }],
                      pageInfo: { hasNextPage: false },
                    },
                  },
                },
              }),
              stderr: "",
              exitCode: 0,
            }),
          );
        const fiber = yield* Effect.forkChild(
          provideBunServices(
            liveGitHubService.listBranchPrs("/repo", "base/repo", [
              "a",
              "b",
              "c",
              "d",
              "e",
              "f",
            ]),
          ),
        );
        yield* TestClock.adjust("3 seconds");
        const results = yield* Fiber.join(fiber);
        expect(results.get("a")?.error).toContain("HTTP 502");
        expect(results.get("e")?.error).toContain("HTTP 502");
        expect(results.get("f")?.nodes).toEqual([{ number: 42 }]);
      }),
  );

  it.effect("retries only the failed page with a smaller request", () =>
    Effect.gen(function* () {
      const first = page([{ number: 1 }], true, "next");
      const second = page([{ number: 2 }]);
      exec
        .mockReturnValueOnce(
          Effect.succeed({
            stdout: JSON.stringify(first),
            stderr: "",
            exitCode: 0,
          }),
        )
        .mockReturnValueOnce(Effect.fail(gatewayFailure))
        .mockReturnValueOnce(
          Effect.succeed({
            stdout: JSON.stringify(second),
            stderr: "",
            exitCode: 0,
          }),
        );
      const pageOne = yield* provideBunServices(
        liveGitHubService.listOpenPrs("/repo", "base/repo"),
      );
      expect(pageOne).toEqual({ nodes: [{ number: 1 }], cursor: "next" });
      expect(exec).toHaveBeenCalledTimes(1);
      expect(exec.mock.calls[0]?.[1]).toContainEqual(
        expect.stringContaining(
          "states: [OPEN], orderBy: { field: CREATED_AT, direction: DESC }",
        ),
      );
      const fiber = yield* Effect.forkChild(
        provideBunServices(
          liveGitHubService.listOpenPrs("/repo", "base/repo", pageOne.cursor),
        ),
      );
      yield* TestClock.adjust("1 second");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        nodes: [{ number: 2 }],
      });
      expect(exec).toHaveBeenCalledTimes(3);
      for (const call of exec.mock.calls.slice(1))
        expect(call[1]).toContain("endCursor=next");
      expect(exec.mock.calls[2]?.[1]).toContainEqual(
        expect.stringContaining("pullRequests(first: 50,"),
      );
    }),
  );

  it.effect("reports persistent gateway errors after two retries", () =>
    Effect.gen(function* () {
      exec.mockReturnValue(Effect.fail(gatewayFailure));
      const fiber = yield* Effect.forkChild(
        provideBunServices(
          Effect.flip(liveGitHubService.listOpenPrs("/repo", "base/repo")),
        ),
      );
      yield* TestClock.adjust("3 seconds");
      expect(yield* Fiber.join(fiber)).toMatchObject({ cause: gatewayFailure });
      expect(exec).toHaveBeenCalledTimes(3);
    }),
  );

  test.each(["{}", "null", "not JSON"])(
    "preserves gh authentication errors for both summary and detail queries with stdout %s",
    async (stdout) => {
      const message = "HTTP 401: Bad credentials";
      exec.mockReturnValue(
        Effect.fail(
          new ProcessExitError({
            command: "gh",
            args: ["api", "graphql"],
            stdout,
            stderr: message,
            exitCode: 1,
          }),
        ),
      );
      const result = await runBunPromise(
        liveGitHubService.getRawPrs("/repo", "base/repo", [1]),
      );
      expect(result[0]?.error).toContain(message);
      const pr = normalizeGhPr(
        { number: 1, title: "PR", state: "OPEN", headRefName: "feature" },
        "base/repo",
        1,
      );
      if (!pr) throw new Error("Invalid fixture");
      expect(
        (await runBunPromise(fetchPrDetails("/repo", "base/repo", [pr])))[0]
          ?.lastError,
      ).toContain(message);
    },
  );

  it.effect(
    "the branch deadline keeps completed reads and rejects partial and unstarted branches",
    () =>
      Effect.gen(function* () {
        let calls = 0;
        exec.mockImplementation(() => {
          const followUpNeeded = ++calls === 5;
          const complete = { nodes: [], pageInfo: { hasNextPage: false } };
          return Effect.sleep("110 seconds").pipe(
            Effect.andThen(
              respond({
                b0: {
                  nodes: [{ number: 42 }],
                  pageInfo: { hasNextPage: followUpNeeded },
                },
                b1: complete,
                b2: complete,
                b3: complete,
                b4: complete,
              }),
            ),
          );
        });
        const branches = Array.from({ length: 26 }, (_, i) => `branch-${i}`);
        const fiber = yield* Effect.forkChild(
          provideBunServices(
            liveGitHubService.listBranchPrs("/repo", "base/repo", branches),
          ),
        );
        yield* TestClock.adjust("10 minutes");
        const results = yield* Fiber.join(fiber);
        expect(results.get("branch-0")?.nodes).toEqual([{ number: 42 }]);
        expect(results.get("branch-21")).toEqual({
          nodes: [],
          truncated: false,
        });
        for (const branch of ["branch-20", "branch-25"])
          expect(results.get(branch)).toEqual({
            nodes: [],
            error: "Branch PR lookup timed out",
          });
        expect(exec).toHaveBeenCalledTimes(6);
      }),
  );

  it.effect("bounds each picker page at two minutes", () =>
    Effect.gen(function* () {
      exec.mockReturnValueOnce(Effect.never);
      const fiber = yield* Effect.forkChild(
        provideBunServices(
          Effect.flip(liveGitHubService.listOpenPrs("/repo", "base/repo")),
        ),
      );
      yield* TestClock.adjust("2 minutes");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        code: "pr_error",
        cause: { _tag: "TimeoutError" },
      });
    }),
  );

  test.each([
    JSON.stringify(page([], true)),
    JSON.stringify({ errors: [{ message: "rate limited" }], ...page([]) }),
    JSON.stringify({ data: { repository: null } }),
  ])("rejects incomplete/error pagination %s", async (stdout) => {
    exec.mockReturnValueOnce(
      Effect.succeed({ stdout, stderr: "", exitCode: 0 }),
    );
    await expect(
      runBunPromise(liveGitHubService.listOpenPrs("/repo", "base/repo")),
    ).rejects.toMatchObject({ code: "pr_error" });
  });

  test.each(["cursor", "  "])(
    "rejects a non-advancing picker cursor %j",
    async (next) => {
      exec.mockReturnValueOnce(ok(JSON.stringify(page([], true, next))));
      await expect(
        runBunPromise(
          liveGitHubService.listOpenPrs("/repo", "base/repo", "cursor"),
        ),
      ).rejects.toMatchObject({
        code: "pr_error",
        message: expect.stringContaining("Incomplete PR pagination"),
      });
    },
  );

  test.each(["not json", "{}", "null"])(
    "rejects malformed open-PR output %s",
    async (stdout) => {
      exec.mockReturnValueOnce(
        Effect.succeed({ stdout, stderr: "", exitCode: 0 }),
      );
      await expect(
        runBunPromise(liveGitHubService.listOpenPrs("/repo", "base/repo")),
      ).rejects.toMatchObject({
        code: "pr_error",
        message: expect.stringContaining("Failed to list open PRs:"),
      });
    },
  );

  test("retains GitHub stderr and its cause in list errors", async () => {
    const failure = new ProcessExitError({
      command: "gh",
      args: ["pr", "list"],
      stdout: "",
      stderr: "authentication required\n",
      exitCode: 1,
    });
    exec.mockReturnValueOnce(Effect.fail(failure));
    const error = await runBunPromise(
      Effect.flip(liveGitHubService.listOpenPrs("/repo", "base/repo")),
    );
    expect(error).toBeInstanceOf(WctCommandError);
    expect(error).toMatchObject({
      code: "pr_error",
      message: "Failed to list open PRs: authentication required",
      cause: failure,
    });
  });

  test("batches live identities and isolates partial GraphQL errors even on a nonzero gh exit", async () => {
    const raw = { number: 1, baseRepository: { nameWithOwner: "base/repo" } };
    exec.mockReturnValueOnce(
      Effect.fail(
        new ProcessExitError({
          command: "gh",
          args: ["api", "graphql"],
          exitCode: 1,
          stderr: "unavailable",
          stdout: JSON.stringify({
            data: { repository: { p0: raw, p1: null } },
            errors: [{ message: "PR unavailable", path: ["repository", "p1"] }],
          }),
        }),
      ),
    );
    const results = await runBunPromise(
      liveGitHubService.getRawPrs("/repo", "base/repo", [1, 2]),
    );
    expect(exec).toHaveBeenCalledTimes(1);
    expect(results).toEqual([
      { number: 1, raw, error: null },
      { number: 2, raw: null, error: "PR unavailable" },
    ]);
    const query =
      exec.mock.calls[0]?.[1]?.find((arg) => arg.startsWith("query=")) ?? "";
    expect(query).toContain("p0: pullRequest(number: 1)");
    expect(query).toContain("p1: pullRequest(number: 2)");
  });

  test("bounds PR summary batches while retaining every identity", async () => {
    const numbers = Array.from({ length: 45 }, (_, i) => i + 1);
    for (let start = 0; start < numbers.length; start += 20) {
      const repository = Object.fromEntries(
        numbers
          .slice(start, start + 20)
          .map((number, i) => [
            `p${i}`,
            { number, baseRepository: { nameWithOwner: "base/repo" } },
          ]),
      );
      exec.mockReturnValueOnce(
        Effect.succeed({
          stdout: JSON.stringify({ data: { repository } }),
          stderr: "",
          exitCode: 0,
        }),
      );
    }
    const result = await runBunPromise(
      liveGitHubService.getRawPrs("/repo", "base/repo", numbers),
    );
    expect(exec).toHaveBeenCalledTimes(3);
    expect(result.map((pr) => pr.number)).toEqual(numbers);
    expect(result.every((pr) => pr.error === null)).toBe(true);
  });

  test.each(["transport", "invalid JSON"])(
    "preserves successful summary batches around a %s failure",
    async (failure) => {
      const numbers = Array.from({ length: 45 }, (_, i) => i + 1);
      for (let start = 0; start < numbers.length; start += 20) {
        if (start === 20) {
          exec.mockReturnValueOnce(
            failure === "transport"
              ? Effect.fail(
                  new ProcessExitError({
                    command: "gh",
                    args: ["api"],
                    stdout: "",
                    stderr: "offline",
                    exitCode: 1,
                  }),
                )
              : Effect.succeed({ stdout: "not JSON", stderr: "", exitCode: 0 }),
          );
          continue;
        }
        const repository = Object.fromEntries(
          numbers
            .slice(start, start + 20)
            .map((number, i) => [
              `p${i}`,
              { number, baseRepository: { nameWithOwner: "base/repo" } },
            ]),
        );
        exec.mockReturnValueOnce(
          Effect.succeed({
            stdout: JSON.stringify({ data: { repository } }),
            stderr: "",
            exitCode: 0,
          }),
        );
      }
      const result = await runBunPromise(
        liveGitHubService.getRawPrs("/repo", "base/repo", numbers),
      );
      expect(exec).toHaveBeenCalledTimes(3);
      expect(
        result.filter((pr) => pr.error === null).map((pr) => pr.number),
      ).toEqual([...numbers.slice(0, 20), ...numbers.slice(40)]);
      expect(
        result.filter((pr) => pr.error !== null).map((pr) => pr.number),
      ).toEqual(numbers.slice(20, 40));
    },
  );

  test.each([0, 1])(
    "isolates sibling detail errors with gh exit code %s",
    async (exitCode) => {
      const prs = [1, 2].map((number) =>
        normalizeGhPr(
          {
            number,
            title: "PR",
            headRefName: "feature",
            state: "OPEN",
            headRefOid: "abc123",
          },
          "base/repo",
          1,
        ),
      );
      if (!prs[0] || !prs[1]) throw new Error("Invalid fixture");
      const healthy = {
        id: "PR-1",
        number: 1,
        baseRepository: { nameWithOwner: "base/repo" },
        headRefOid: "abc123",
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        isMergeQueueEnabled: false,
        mergeQueueEntry: null,
        commits: {
          nodes: [{ commit: { oid: "abc123", statusCheckRollup: null } }],
        },
      };
      const stdout = JSON.stringify({
        data: { repository: { p0: healthy, p1: null } },
        errors: [
          { message: "sibling unavailable", path: ["repository", "p1"] },
        ],
      });
      exec.mockReturnValueOnce(
        exitCode === 0
          ? Effect.succeed({ stdout, stderr: "", exitCode })
          : Effect.fail(
              new ProcessExitError({
                command: "gh",
                args: ["api", "graphql"],
                stdout,
                stderr: "sibling unavailable",
                exitCode,
              }),
            ),
      );
      const result = await runBunPromise(
        fetchPrDetails("/repo", "base/repo", [prs[0], prs[1]]),
      );
      expect(result[0]).toMatchObject({
        number: 1,
        checksComplete: true,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        reviewDecision: "APPROVED",
        lastError: null,
      });
      expect(result[1]).toMatchObject({
        number: 2,
        checksComplete: false,
        lastError: "sibling unavailable",
      });
    },
  );

  test("a missing gh executable remains a fetch error", async () => {
    exec.mockReturnValueOnce(
      Effect.fail(
        new ProcessExitError({
          command: "gh",
          args: ["pr", "list"],
          stdout: "",
          stderr: "",
          exitCode: null,
          cause: Object.assign(new Error("spawn gh ENOENT"), {
            code: "ENOENT",
          }),
        }),
      ),
    );
    await expect(
      runBunPromise(liveGitHubService.listOpenPrs("/repo", "base/repo")),
    ).rejects.toMatchObject({ code: "pr_error" });
  });
});

function detail(
  contexts: unknown = { nodes: [], pageInfo: { hasNextPage: false } },
  overrides: Record<string, unknown> = {},
) {
  return {
    id: "PR_42",
    number: 42,
    baseRepository: { nameWithOwner: "owner/repo" },
    headRefOid: "abc123",
    mergeable: "MERGEABLE",
    isMergeQueueEnabled: false,
    mergeQueueEntry: null,
    commits: {
      nodes: [{ commit: { oid: "abc123", statusCheckRollup: { contexts } } }],
    },
    ...overrides,
  };
}
function respond(repository: Record<string, unknown>) {
  return Effect.succeed({
    stdout: JSON.stringify({ data: { repository } }),
    stderr: "",
    exitCode: 0,
  });
}

describe("review details", () => {
  beforeEach(() => exec.mockReset());
  test("one batch carries opinions and thread counts without paging reviews", async () => {
    const url = "https://github.com/owner/repo/pull/42#pullrequestreview-5";
    exec.mockReturnValueOnce(
      respond({
        p0: detail(undefined, { reviewDecision: "CHANGES_REQUESTED" }),
        r0: {
          id: "PR_42",
          headRefOid: "abc123",
          latestOpinionatedReviews: {
            nodes: [
              {
                author: { login: "alice" },
                state: "CHANGES_REQUESTED",
                bodyText: " Fix the fallback ",
                url,
              },
              { state: "APPROVED" },
              { state: "DISMISSED" },
              { state: "COMMENTED" },
            ],
            pageInfo: { hasNextPage: true },
          },
          reviewThreads: {
            nodes: [{ isResolved: false }, { isResolved: true }],
            pageInfo: { hasNextPage: true },
          },
        },
        p1: detail(undefined, { number: 43, id: "PR_43" }),
        p2: detail(undefined, { number: 44, id: "PR_44" }),
      }),
    );
    const [first, , candidate] = await runBunPromise(
      fetchPrDetails(
        "/repo",
        "owner/repo",
        [
          prFacts(),
          prFacts({ number: 43, state: "MERGED" }),
          prFacts({ number: 44 }),
        ],
        (pr) => pr.number !== 44,
      ),
    );
    expect(exec).toHaveBeenCalledTimes(1);
    const query = exec.mock.calls[0]?.[1]?.join(" ");
    expect(query).toContain("r0: pullRequest(number: 42) { id headRefOid");
    expect(query).not.toContain("r1:");
    expect(query).toContain("p2: pullRequest(number: 44)");
    expect(query).not.toContain("r2:");
    expect(candidate?.checksComplete).toBe(true);
    expect(candidate?.reviewDetailsUnavailable).toBeUndefined();
    expect(query).toContain("latestOpinionatedReviews(first: 30)");
    expect(query).toContain("reviewThreads(first: 100)");
    expect(first).toMatchObject({
      reviews: {
        more: true,
        approvals: 1,
        requests: [{ login: "alice", excerpt: "Fix the fallback", url }],
      },
      threads: { more: true, unresolved: 1 },
      checksComplete: true,
    });
  });

  test("an optional discussion error leaves merge and check facts intact", async () => {
    exec.mockReturnValueOnce(
      ok(
        JSON.stringify({
          data: {
            repository: {
              p0: detail(
                {
                  nodes: [
                    { context: "build", state: "SUCCESS", isRequired: true },
                  ],
                  pageInfo: { hasNextPage: false },
                },
                { reviewDecision: "CHANGES_REQUESTED" },
              ),
              r0: null,
            },
          },
          errors: [
            {
              path: ["repository", "r0", "reviewThreads"],
              message: "not available",
            },
          ],
        }),
      ),
    );
    const [pr] = await runBunPromise(
      fetchPrDetails("/repo", "owner/repo", [prFacts()]),
    );
    expect(exec).toHaveBeenCalledTimes(1);
    expect(pr).toMatchObject({
      reviewDecision: "CHANGES_REQUESTED",
      reviewDetailsUnavailable: true,
      checks: [{ name: "build", outcome: "passed", required: true }],
      checksComplete: true,
      lastError: null,
    });
    expect(pr?.threads).toBeUndefined();
  });

  test.each([
    { id: "PR_43", headRefOid: "abc123" },
    { id: "PR_42", headRefOid: "different-head" },
  ])("ignores reviews from a different PR or head %j", async (identity) => {
    const empty = { nodes: [], pageInfo: { hasNextPage: false } };
    exec.mockReturnValueOnce(
      respond({
        p0: detail(),
        r0: {
          ...identity,
          latestOpinionatedReviews: empty,
          reviewThreads: empty,
        },
      }),
    );
    const [pr] = await runBunPromise(
      fetchPrDetails("/repo", "owner/repo", [prFacts()]),
    );
    expect(pr?.reviews).toBeUndefined();
    expect(pr?.threads).toBeUndefined();
    expect(pr?.checksComplete).toBe(true);
  });
});

describe("verified PR check pages", () => {
  beforeEach(() => exec.mockReset());

  test.each([
    {},
    { nodes: [] },
    { pageInfo: { hasNextPage: false } },
    { nodes: null, pageInfo: { hasNextPage: false } },
    { nodes: {}, pageInfo: { hasNextPage: false } },
    { nodes: [], pageInfo: null },
    { nodes: [], pageInfo: {} },
    { nodes: [], pageInfo: { hasNextPage: "false" } },
    { nodes: [], pageInfo: { hasNextPage: true } },
    { nodes: [], pageInfo: { hasNextPage: true, endCursor: 1 } },
    { nodes: [], pageInfo: { hasNextPage: true, endCursor: " " } },
    { nodes: [], pageInfo: { hasNextPage: false, endCursor: {} } },
  ])(
    "rejects malformed connection on initial and later pages: %j",
    async (contexts) => {
      for (const followUp of [false, true]) {
        exec.mockReset();
        if (followUp)
          exec.mockReturnValueOnce(
            respond({
              p0: detail({
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: "next" },
              }),
            }),
          );
        exec.mockReturnValueOnce(
          respond({ [followUp ? "p" : "p0"]: detail(contexts) }),
        );
        const [result] = await runBunPromise(
          fetchPrDetails("/repo", "owner/repo", [prFacts()]),
        );
        expect(result?.checksComplete).toBe(false);
        expect(result?.lastError).toContain("Incomplete");
        expect(exec).toHaveBeenCalledTimes(followUp ? 2 : 1);
      }
    },
  );

  test.each([
    { nodes: [], pageInfo: { hasNextPage: false } },
    {
      nodes: [
        null,
        { name: "future", conclusion: "FUTURE", status: "COMPLETED" },
      ],
      pageInfo: { hasNextPage: false },
    },
  ])(
    "accepts explicit complete pages and preserves unknown outcomes %j",
    async (contexts) => {
      exec.mockReturnValueOnce(respond({ p0: detail(contexts) }));
      const [result] = await runBunPromise(
        fetchPrDetails("/repo", "owner/repo", [prFacts()]),
      );
      expect(result?.checksComplete).toBe(true);
      expect(
        result?.checks?.every((check) => check.outcome === "unknown"),
      ).toBe(true);
    },
  );

  test.each([
    { headRefOid: "new-head" },
    { headRefOid: null },
    { number: 43 },
    { id: "other-pr" },
    { baseRepository: { nameWithOwner: "other/repo" } },
    {
      commits: {
        nodes: [{ commit: { oid: "other-head", statusCheckRollup: null } }],
      },
    },
    { commits: { nodes: [{ commit: { statusCheckRollup: null } }] } },
  ])(
    "rejects mismatched identities on initial and later pages: %j",
    async (overrides) => {
      for (const followUp of [false, true]) {
        exec.mockReset();
        if (followUp)
          exec.mockReturnValueOnce(
            respond({
              p0: detail({
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: "next" },
              }),
            }),
          );
        exec.mockReturnValueOnce(
          respond({ [followUp ? "p" : "p0"]: detail(undefined, overrides) }),
        );
        const pr = prFacts({ state: "MERGED" });
        const [result] = await runBunPromise(
          fetchPrDetails("/repo", "owner/repo", [pr]),
        );
        expect(result).toMatchObject({
          state: "MERGED",
          headOid: "abc123",
          checks: null,
          checksComplete: false,
          lastError: expect.any(String),
        });
      }
    },
  );

  test("combines unchanged-head pages and detects repeated cursors", async () => {
    const first = detail({
      nodes: [
        { id: "CR_1", name: "one", conclusion: "SUCCESS", status: "COMPLETED" },
      ],
      pageInfo: { hasNextPage: true, endCursor: "next" },
    });
    const second = detail({
      nodes: [{ id: "SC_2", context: "one", state: "FAILURE" }],
      pageInfo: { hasNextPage: false },
    });
    exec
      .mockReturnValueOnce(respond({ p0: first }))
      .mockReturnValueOnce(respond({ p: second }));
    expect(
      (
        await runBunPromise(fetchPrDetails("/repo", "owner/repo", [prFacts()]))
      )[0],
    ).toMatchObject({
      checksComplete: true,
      checks: [
        { id: "CR_1", name: "one", outcome: "passed" },
        { id: "SC_2", name: "one", outcome: "failed" },
      ],
    });
    for (const [, args] of exec.mock.calls) {
      expect(args?.join(" ")).toContain("on CheckRun { id ");
      expect(args?.join(" ")).toContain("on StatusContext { id ");
    }
    exec.mockReset();
    exec
      .mockReturnValueOnce(respond({ p0: first }))
      .mockReturnValueOnce(respond({ p: first }));
    expect(
      (
        await runBunPromise(fetchPrDetails("/repo", "owner/repo", [prFacts()]))
      )[0],
    ).toMatchObject({
      checks: null,
      checksComplete: false,
      lastError: "Check pagination limit reached",
    });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it.effect(
    "a timed-out detail page cleans up before returning and leaves its sibling healthy",
    () =>
      Effect.gen(function* () {
        const started = yield* Deferred.make<void>();
        const stopping = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const cleaned = yield* Deferred.make<void>();
        exec.mockReturnValueOnce(
          respond({
            p0: detail({
              nodes: [],
              pageInfo: { hasNextPage: true, endCursor: "next" },
            }),
            p1: detail(undefined, { id: "PR_43", number: 43 }),
          }),
        );
        exec.mockReturnValueOnce(
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }).pipe(
            Effect.ensuring(
              Effect.gen(function* () {
                yield* Deferred.succeed(stopping, undefined);
                yield* Deferred.await(release);
                yield* Deferred.succeed(cleaned, undefined);
              }),
            ),
          ),
        );
        const fiber = yield* Effect.forkChild(
          provideBunServices(
            fetchPrDetails("/repo", "owner/repo", [
              prFacts(),
              prFacts({ number: 43 }),
            ]),
          ),
        );
        yield* Deferred.await(started);
        const clock = yield* Effect.forkChild(TestClock.adjust("2 minutes"));
        yield* Deferred.await(stopping);
        expect(yield* Deferred.isDone(cleaned)).toBe(false);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(clock);
        const result = yield* Fiber.join(fiber);
        expect(yield* Deferred.isDone(cleaned)).toBe(true);
        expect(result[0]).toMatchObject({
          checksComplete: false,
          lastError: expect.any(String),
        });
        expect(result[1]).toMatchObject({
          checksComplete: true,
          lastError: null,
        });
      }),
  );

  it.effect("base resolution has a finite deadline and can be retried", () =>
    Effect.gen(function* () {
      const stopped = yield* Deferred.make<void>();
      exec.mockReturnValueOnce(
        Effect.never.pipe(
          Effect.ensuring(Deferred.succeed(stopped, undefined)),
        ),
      );
      const fiber = yield* Effect.forkChild(
        provideBunServices(
          Effect.flip(liveGitHubService.resolveBaseRepo("/repo")),
        ),
      );
      yield* TestClock.adjust("2 minutes");
      expect(yield* Fiber.join(fiber)).toMatchObject({
        code: "pr_error",
        message: expect.stringContaining("timed out"),
      });
      expect(yield* Deferred.isDone(stopped)).toBe(true);
      exec.mockReturnValueOnce(
        Effect.succeed({
          stdout: JSON.stringify({ nameWithOwner: "owner/repo" }),
          stderr: "",
          exitCode: 0,
        }),
      );
      expect(
        yield* provideBunServices(liveGitHubService.resolveBaseRepo("/repo")),
      ).toBe("owner/repo");
    }),
  );
});

describe("merge preflight read deadlines", () => {
  beforeEach(() => exec.mockReset());
  it.effect.each(["facts", "configuration", "rules"] as const)(
    "bounds hung %s reads before any mutation",
    (stage) =>
      Effect.gen(function* () {
        if (stage !== "facts") {
          const pr = prFacts();
          exec.mockReturnValueOnce(
            Effect.succeed({
              stdout: JSON.stringify({ ...pr, headRefOid: pr.headOid }),
              stderr: "",
              exitCode: 0,
            }),
          );
          exec.mockReturnValueOnce(respond({ p0: detail() }));
          if (stage === "rules")
            exec.mockReturnValueOnce(
              respond({
                mergeQueue: null,
                squashMergeAllowed: true,
                mergeCommitAllowed: true,
                rebaseMergeAllowed: true,
              }),
            );
        }
        const stopped = yield* Deferred.make<void>();
        exec.mockReturnValueOnce(
          Effect.never.pipe(
            Effect.ensuring(Deferred.succeed(stopped, undefined)),
          ),
        );
        const fiber = yield* Effect.forkChild(
          provideBunServices(
            Effect.flip(fetchMergeSnapshot("/repo", "owner/repo", 42)),
          ),
        );
        yield* TestClock.adjust("2 minutes");
        expect(yield* Fiber.join(fiber)).toMatchObject({
          code: "pr_error",
          message: expect.stringContaining("timed out"),
        });
        expect(yield* Deferred.isDone(stopped)).toBe(true);
        expect(
          exec.mock.calls.every(
            ([, args]) => !args?.some((arg) => arg.includes("mutation")),
          ),
        ).toBe(true);
      }),
  );
});

it.effect(
  "detail pagination uses a total budget even when each individual page is within its deadline",
  () =>
    Effect.gen(function* () {
      exec.mockReset();
      let pages = 0;
      exec.mockImplementation(() =>
        Effect.sleep("110 seconds").pipe(
          Effect.andThen(() => {
            const alias = pages++ === 0 ? "p0" : "p";
            return respond({
              [alias]: detail({
                nodes: [],
                pageInfo: { hasNextPage: true, endCursor: String(pages) },
              }),
            });
          }),
        ),
      );
      const fiber = yield* Effect.forkChild(
        provideBunServices(fetchPrDetails("/repo", "owner/repo", [prFacts()])),
      );
      yield* TestClock.adjust("10 minutes");
      const [result] = yield* Fiber.join(fiber);
      expect(result).toMatchObject({
        checksComplete: false,
        checks: null,
        lastError: expect.any(String),
      });
      expect(exec).toHaveBeenCalledTimes(6);
    }),
);

test.each(["PR_42", "replacement"])(
  "pagination retains the established node identity when discovery has no id: %s",
  async (nextId) => {
    exec.mockReset();
    exec.mockReturnValueOnce(
      respond({
        p0: detail({
          nodes: [],
          pageInfo: { hasNextPage: true, endCursor: "next" },
        }),
      }),
    );
    exec.mockReturnValueOnce(respond({ p: detail(undefined, { id: nextId }) }));
    const [result] = await runBunPromise(
      fetchPrDetails("/repo", "owner/repo", [prFacts({ id: "" })]),
    );
    expect(result).toMatchObject({
      id: "PR_42",
      checksComplete: nextId === "PR_42",
      lastError: nextId === "PR_42" ? null : "PR detail identity mismatch",
    });
  },
);

const ok = (stdout: string) =>
  Effect.succeed({ stdout, stderr: "", exitCode: 0 });

/**
 * A GitHub that answers merge preflight reads from `world` and records the
 * submitted mutation.
 */
function mergeGitHub(world: {
  headOid: string;
  queue: boolean;
  mutation: unknown;
}) {
  const mutations: string[] = [];
  exec.mockImplementation((command, args = []) => {
    if (command !== "gh") return Effect.die(`unexpected ${command}`);
    if (args[0] === "pr" && args[1] === "view") {
      const pr = prFacts({ headOid: world.headOid });
      return ok(JSON.stringify({ ...pr, headRefOid: pr.headOid }));
    }
    if (args[0] === "api" && args[1] !== "graphql") return ok("");
    const query = args.find((arg) => arg.startsWith("query=")) ?? "";
    if (query.includes("mutation")) {
      mutations.push(query);
      return ok(JSON.stringify(world.mutation));
    }
    if (query.includes("mergeCommitAllowed"))
      return respond({
        mergeQueue: world.queue ? { id: "queue" } : null,
        squashMergeAllowed: true,
        mergeCommitAllowed: false,
        rebaseMergeAllowed: true,
      });
    return respond({
      p0: detail(undefined, {
        headRefOid: world.headOid,
        commits: {
          nodes: [{ commit: { oid: world.headOid, statusCheckRollup: null } }],
        },
        mergeStateStatus: "CLEAN",
      }),
    });
  });
  return mutations;
}

const MERGED = {
  data: { mergePullRequest: { pullRequest: { merged: true } } },
};
const QUEUED = {
  data: { enqueuePullRequest: { mergeQueueEntry: { id: "entry" } } },
};

describe("merge menu settings", () => {
  beforeEach(() => exec.mockReset());

  it.effect(
    "reuses only branch configuration and expires after one minute",
    () =>
      Effect.gen(function* () {
        mergeGitHub({ headOid: "abc123", queue: false, mutation: MERGED });
        const lookup = yield* provideBunServices(makeMergeMenuLookup);
        const first = yield* lookup("/repo", prFacts());
        const second = yield* lookup("/repo", prFacts({ number: 99 }));
        expect(first.methods).toEqual(["SQUASH", "REBASE"]);
        expect(second.pr.number).toBe(99);
        expect(exec).toHaveBeenCalledTimes(2);
        yield* lookup("/repo", prFacts({ baseRefName: "other" }));
        expect(exec).toHaveBeenCalledTimes(4);
        yield* TestClock.adjust("61 seconds");
        yield* lookup("/repo", prFacts());
        expect(exec).toHaveBeenCalledTimes(6);
      }),
  );

  test("known queue routing requires no settings calls", async () => {
    const lookup = await runBunPromise(makeMergeMenuLookup);
    const result = await runBunPromise(
      lookup("/repo", prFacts({ isMergeQueueEnabled: true })),
    );
    expect(result.queueRequired).toBe(true);
    expect(exec).not.toHaveBeenCalled();
  });
});

describe("PR merge submission", () => {
  beforeEach(() => exec.mockReset());

  const confirmed = (world: Parameters<typeof mergeGitHub>[0]) => {
    mergeGitHub(world);
    return runBunPromise(fetchMergeSnapshot("/repo", "owner/repo", 42));
  };

  test("a direct merge rechecks the PR and merges the confirmed head", async () => {
    const world = { headOid: "abc123", queue: false, mutation: MERGED };
    const snapshot = await confirmed(world);
    expect(snapshot.methods).toEqual(["SQUASH", "REBASE"]);
    const mutations = mergeGitHub(world);
    await expect(
      runBunPromise(submitPrMerge("/repo", snapshot, "REBASE")),
    ).resolves.toBe("merged");
    expect(mutations).toHaveLength(1);
    expect(mutations[0]).toContain("mergePullRequest");
    expect(mutations[0]).toContain("mergeMethod: REBASE");
    expect(mutations[0]).toContain('expectedHeadOid: "abc123"');
  });

  test("a queue route enqueues without a merge method", async () => {
    const world = { headOid: "abc123", queue: true, mutation: QUEUED };
    const snapshot = await confirmed(world);
    expect(snapshot.queueRequired).toBe(true);
    const mutations = mergeGitHub(world);
    await expect(runBunPromise(submitPrMerge("/repo", snapshot))).resolves.toBe(
      "queued",
    );
    expect(mutations[0]).toContain("enqueuePullRequest");
    expect(mutations[0]).not.toContain("mergeMethod");
  });

  test("an incomplete verification stops before settings or mutation without reporting a change", async () => {
    const world = { headOid: "abc123", queue: false, mutation: MERGED };
    const snapshot = await confirmed(world);
    exec.mockClear();
    exec.mockReturnValueOnce(
      ok(JSON.stringify({ ...snapshot.pr, headRefOid: world.headOid })),
    );
    exec.mockReturnValueOnce(respond({ p0: detail(null) }));
    const report = vi.fn();
    await expect(
      runBunPromise(submitPrMerge("/repo", snapshot, "SQUASH", report)),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Couldn't verify PR #42"),
    });
    expect(report).not.toHaveBeenCalled();
    expect(exec).toHaveBeenCalledTimes(2);
  });

  test("a head pushed after confirmation refuses before any mutation", async () => {
    const world = { headOid: "abc123", queue: false, mutation: MERGED };
    const snapshot = await confirmed(world);
    const mutations = mergeGitHub({ ...world, headOid: "def456" });
    const report = vi.fn();
    await expect(
      runBunPromise(submitPrMerge("/repo", snapshot, "SQUASH", report)),
    ).rejects.toMatchObject({
      code: "pr_error",
      message: expect.stringContaining("changed"),
    });
    expect(report).toHaveBeenCalledExactlyOnceWith(
      "changed",
      expect.objectContaining({
        pr: expect.objectContaining({ headOid: "def456" }),
      }),
    );
    expect(mutations).toEqual([]);
  });

  test("a method the repository does not allow is refused before any mutation", async () => {
    const world = { headOid: "abc123", queue: false, mutation: MERGED };
    const snapshot = await confirmed(world);
    const mutations = mergeGitHub(world);
    await expect(
      runBunPromise(submitPrMerge("/repo", snapshot, "MERGE")),
    ).rejects.toMatchObject({
      message: "Selected merge method is no longer available",
    });
    expect(mutations).toEqual([]);
  });

  test("a response that reports neither a merge nor a queue entry fails", async () => {
    const world = {
      headOid: "abc123",
      queue: false,
      mutation: {
        data: { mergePullRequest: { pullRequest: { merged: false } } },
      },
    };
    const snapshot = await confirmed(world);
    mergeGitHub(world);
    await expect(
      runBunPromise(submitPrMerge("/repo", snapshot, "SQUASH")),
    ).rejects.toMatchObject({
      code: "pr_error",
      message: "GitHub did not report a merged or queued result",
    });
  });

  test("GraphQL errors on the mutation are reported", async () => {
    const world = {
      headOid: "abc123",
      queue: false,
      mutation: { errors: [{ message: "Base branch was modified" }] },
    };
    const snapshot = await confirmed(world);
    mergeGitHub(world);
    await expect(
      runBunPromise(submitPrMerge("/repo", snapshot, "SQUASH")),
    ).rejects.toMatchObject({
      message: expect.stringContaining("Base branch was modified"),
    });
  });
});

describe("PR checkout support", () => {
  beforeEach(() => exec.mockReset());

  test("resolvePr reads the head branch and fork owner", async () => {
    exec.mockReturnValueOnce(
      ok(
        JSON.stringify({
          headRefName: "fix",
          isCrossRepository: true,
          headRepositoryOwner: { login: "contributor" },
          headRepository: { name: "repo" },
        }),
      ),
    );
    await expect(
      runBunPromise(liveGitHubService.resolvePr(7, "/repo", "base/repo")),
    ).resolves.toEqual({
      branch: "fix",
      prNumber: 7,
      isCrossRepository: true,
      headOwner: "contributor",
      headRepo: "repo",
    });
    expect(exec.mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["pr", "view", "7", "--repo", "base/repo"]),
    );
  });

  test.each([
    ["no head branch", ok(JSON.stringify({})), "PR #7 has no head branch"],
    ["unreadable output", ok("not json"), "Failed to parse PR #7 response"],
  ])("resolvePr rejects %s", async (_name, response, message) => {
    exec.mockReturnValueOnce(response);
    await expect(
      runBunPromise(liveGitHubService.resolvePr(7, "/repo")),
    ).rejects.toMatchObject({ code: "pr_error", message });
  });

  test("openPrInBrowser opens the PR URL through gh in the repository", async () => {
    exec.mockReturnValueOnce(ok(""));
    await runBunPromise(
      liveGitHubService.openPrInBrowser(
        "/repo",
        150,
        "https://github.com/base/repo/pull/150",
      ),
    );
    expect(exec.mock.calls[0]).toEqual([
      "gh",
      ["pr", "view", "--web", "https://github.com/base/repo/pull/150"],
      { cwd: "/repo" },
    ]);
  });

  it.effect.each(["running", "success", "nonzero", "spawn failure"] as const)(
    "review links hand off to the browser and only fall back on launch failure (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const pr = "https://github.com/base/repo/pull/150";
        const url = pr + "#pullrequestreview-123";
        const unref = vi.fn();
        const kill = vi.fn();
        const spawn = vi.spyOn(Bun, "spawn").mockImplementation(() => {
          if (outcome === "spawn failure") throw new Error("Cannot launch");
          return {
            exited:
              outcome === "running"
                ? Promise.withResolvers<number>().promise
                : Promise.resolve(outcome === "success" ? 0 : 1),
            unref,
            kill,
          } as unknown as ReturnType<typeof Bun.spawn>;
        });
        vi.stubEnv("GH_BROWSER", process.execPath);
        try {
          exec.mockReturnValueOnce(ok(""));
          const fiber = yield* Effect.forkChild(
            provideBunServices(
              liveGitHubService.openPrInBrowser("/repo", 150, url),
            ),
          );
          if (outcome === "running") yield* TestClock.adjust("15 seconds");
          yield* Fiber.join(fiber);
          expect(spawn).toHaveBeenCalledWith([process.execPath, url], {
            cwd: "/repo",
            detached: true,
            stdio: ["ignore", "ignore", "ignore"],
          });
          if (outcome !== "spawn failure") expect(unref).toHaveBeenCalledOnce();
          expect(kill).not.toHaveBeenCalled();
          const fallback = outcome === "spawn failure" || outcome === "nonzero";
          expect(exec).toHaveBeenCalledTimes(fallback ? 1 : 0);
          if (fallback)
            expect(exec.mock.calls[0]).toEqual([
              "gh",
              ["pr", "view", "--web", pr],
              { cwd: "/repo" },
            ]);
        } finally {
          spawn.mockRestore();
          vi.unstubAllEnvs();
        }
      }),
  );

  test("openPrInBrowser reports a gh failure", async () => {
    exec.mockReturnValueOnce(
      Effect.fail(
        new ProcessExitError({
          command: "gh",
          args: [],
          stdout: "",
          stderr: "gh: not logged in",
          exitCode: 1,
        }),
      ),
    );
    await expect(
      runBunPromise(liveGitHubService.openPrInBrowser("/repo", 150)),
    ).rejects.toMatchObject({
      code: "pr_error",
      message: expect.stringContaining("Failed to open PR #150"),
    });
  });

  test("fetchBranch fetches into the remote-tracking ref", async () => {
    exec.mockReturnValueOnce(ok(""));
    await runBunPromise(
      liveGitHubService.fetchBranch("fix", "contributor", "/repo"),
    );
    expect(exec.mock.calls[0]?.slice(0, 2)).toEqual([
      "git",
      ["fetch", "contributor", "fix:refs/remotes/contributor/fix"],
    ]);
  });
});

describe("fork remotes", () => {
  let home: string;
  const previousHome = process.env.HOME;
  beforeEach(() => {
    exec.mockReset();
    // The repository mutation lock lives under HOME.
    home = mkdtempSync(join(tmpdir(), "wct-fork-remote-"));
    process.env.HOME = home;
  });
  afterEach(() => {
    process.env.HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  });

  function git(remotes: { origin: string; contributor?: string }) {
    const added: string[][] = [];
    exec.mockImplementation((command, args = []) => {
      if (command !== "git") return Effect.die(`unexpected ${command}`);
      if (args[0] === "rev-parse") return ok(`${home}/repo/.git\n`);
      if (args[0] === "remote" && args[1] === "get-url") {
        const url = remotes[args[2] as "origin" | "contributor"];
        return url === undefined
          ? Effect.fail(
              new ProcessExitError({
                command,
                args,
                stdout: "",
                stderr: "error: No such remote",
                exitCode: 2,
              }),
            )
          : ok(`${url}\n`);
      }
      if (args[0] === "remote" && args[1] === "add") {
        added.push(args.slice(2));
        return ok("");
      }
      return Effect.die(`unexpected git ${args.join(" ")}`);
    });
    return added;
  }

  const addFork = () =>
    runBunPromise(
      liveGitHubService.addForkRemote(
        "contributor",
        "contributor",
        "repo",
        "/repo",
      ),
    );

  test.each([
    ["git@github.com:owner/repo.git", "git@github.com:contributor/repo.git"],
    [
      "ssh://git@github.com/owner/repo.git",
      "git@github.com:contributor/repo.git",
    ],
    [
      "https://github.com/owner/repo.git",
      "https://github.com/contributor/repo.git",
    ],
  ])("follows origin's protocol: %s", async (origin, expected) => {
    const added = git({ origin });
    await addFork();
    expect(added).toEqual([["contributor", expected]]);
  });

  test("an existing remote for the same fork is reused under either protocol", async () => {
    for (const existing of [
      "git@github.com:contributor/repo.git",
      "https://github.com/contributor/repo.git",
    ]) {
      const added = git({
        origin: "git@github.com:owner/repo.git",
        contributor: existing,
      });
      await addFork();
      expect(added).toEqual([]);
    }
  });

  test("an existing remote of that name pointing elsewhere is an error", async () => {
    const added = git({
      origin: "git@github.com:owner/repo.git",
      contributor: "git@github.com:someone-else/repo.git",
    });
    await expect(addFork()).rejects.toMatchObject({
      code: "pr_error",
      message: expect.stringContaining(
        "Remote 'contributor' already exists with URL 'git@github.com:someone-else/repo.git'",
      ),
    });
    expect(added).toEqual([]);
  });
});
