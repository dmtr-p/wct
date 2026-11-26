import { Effect } from "effect";
import type { SetStateAction } from "react";
import { beforeEach, describe, expect, type Mock, test, vi } from "vitest";
import { commandError } from "../../src/errors";
import {
  RegistrationId,
  type WorkspaceIdentityKey,
} from "../../src/services/identities";
import { workspaceSessionName } from "../../src/services/session-identity";
import {
  type WorkspaceCloseResult,
  type WorkspacePhase,
  type WorkspaceReporter,
  type WorkspaceUpResult,
} from "../../src/services/workspace-service";
import type { WorkspaceConfirmation } from "../../src/services/workspace-target";
import type { RepoInfo } from "../../src/tui/hooks/useRegistry";
import type { SessionActionDeps } from "../../src/tui/hooks/useSessionActions";
import {
  createExecuteClose,
  createExecuteDown,
  createHandleCloseSelectedWorktree,
  createHandleDownSelectedWorktree,
  createHandleSpaceSwitch,
  createStartWorkspace,
  createSwitchClientAway,
  createSwitchClientAwayFromSessions,
} from "../../src/tui/hooks/useSessionActions";
import type {
  TmuxClientDiscovery,
  TmuxSessionInfo,
} from "../../src/tui/hooks/useTmux";
import {
  createLifecycleClaims,
  type LifecycleEntry,
  lifecycleIdentityKey,
  type LifecyclePhase,
  lifecyclePhaseLabel,
  type LifecycleState,
  workspaceIdentityKey,
} from "../../src/tui/lifecycle";
import { createTuiLifetime } from "../../src/tui/lifetime";
import {
  buildTreeItems,
  buildTreeRows,
  isWorktreeEffectivelyExpanded,
} from "../../src/tui/tree-helpers";
import { Mode, type TreeItem } from "../../src/tui/types";
import { prFacts, prRowMeta } from "../helpers/pr";
import { verifiedSession } from "../helpers/session-projections";

const workspaceUp = vi.hoisted(() => vi.fn(() => "mock-workspace-effect"));
const workspaceDown = vi.hoisted(() => vi.fn(() => "mock-workspace-effect"));
const workspaceClose = vi.hoisted(() => vi.fn(() => "mock-workspace-effect"));
const workspaceUse = vi.hoisted(() =>
  vi.fn((f) =>
    f({ up: workspaceUp, down: workspaceDown, close: workspaceClose }),
  ),
);

const confirmationWithSession = {
  target: { mainRepoPath: "/repo", branch: "feat", worktreePath: "/tmp/wt" },
  checkout: null,
  registration: null,
  configFiles: "",
  session: { name: "target-session", id: "$1", server: "test-server" },
} satisfies WorkspaceConfirmation;

vi.mock("../../src/tui/runtime", () => ({
  tuiRuntime: {
    runPromise: vi.fn().mockResolvedValue(undefined),
  },
}));

vi.mock("../../src/services/workspace-service", () => ({
  WorkspaceService: {
    use: workspaceUse,
  },
}));

function makeDeps(
  overrides: Partial<SessionActionDeps> = {},
): SessionActionDeps {
  return {
    treeItems: [],
    filteredRepos: [],
    sessions: [],
    tmuxClient: { tty: "/dev/pts/0", session: "other" },
    selectedIndex: 0,
    mode: Mode.Navigate,
    lifecycle: new Map(),
    lifecycleClaims: createLifecycleClaims(),
    captureTreeReturnPosition: vi.fn(),
    restoreTreeReturnPosition: vi.fn(),
    setMode: vi.fn(),
    modeRef: { current: Mode.Navigate },
    setLifecycle: vi.fn(),
    waitForLifecyclePresentationCleanup: vi.fn().mockResolvedValue(undefined),
    showActionError: vi.fn(),
    clearActionError: vi.fn(),
    switchSession: vi.fn().mockResolvedValue(true),
    detachClient: vi.fn().mockResolvedValue(true),
    discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
    refreshSessions: vi.fn().mockResolvedValue([]),
    refreshAll: vi.fn().mockResolvedValue(undefined),
    confirmDownReturnModeRef: { current: Mode.Navigate },
    confirmCloseReturnModeRef: { current: Mode.Navigate },
    ...overrides,
  };
}

function makeWorkspaceUpResult(
  overrides: Partial<WorkspaceUpResult> = {},
): WorkspaceUpResult {
  return {
    operation: "up" as const,
    worktreePath: "/tmp/wt",
    mainRepoPath: "/tmp/repo",
    branch: "feat",
    sessionName: "wt-feat",
    projectName: "proj",
    env: {} as WorkspaceUpResult["env"],
    warnings: [],
    attempts: {
      tmux: { attempted: false, reason: "tmux_not_configured" },
    },
    ...overrides,
  };
}

function makeWorkspaceCloseResult(
  overrides: Partial<WorkspaceCloseResult> = {},
): WorkspaceCloseResult {
  return {
    operation: "close",
    worktreePath: "/tmp/wt",
    sessionName: "wt",
    existed: true,
    status: "removed",
    attempts: {
      down: { attempted: false as const, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
      remove: {
        attempted: true,
        ok: true,
        value: { _tag: "Removed", path: "/tmp/wt" },
      },
    },
    warnings: [],
    ...overrides,
  };
}

describe("createSwitchClientAway", () => {
  test("returns true when client is not attached to target session", async () => {
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const switchAway = createSwitchClientAway(deps);

    const result = await switchAway("my-session");
    expect(result).toBe(true);
  });

  test("returns false when multiple clients discovered (blocked)", async () => {
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "multiple" }),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "my-session" }]),
    });
    const switchAway = createSwitchClientAway(deps);

    const result = await switchAway("my-session");
    expect(result).toBe(false);
  });

  test("detaches client when it is attached to target and no fallback sessions", async () => {
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({
        type: "single",
        client: { tty: "/dev/pts/0", session: "my-session" },
      }),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "my-session" }]),
      detachClient: vi.fn().mockResolvedValue(true),
    });
    const switchAway = createSwitchClientAway(deps);

    const result = await switchAway("my-session");
    expect(result).toBe(true);
    expect(deps.detachClient).toHaveBeenCalledWith({
      tty: "/dev/pts/0",
      session: "my-session",
    });
  });

  test("switches to fallback session when one exists", async () => {
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({
        type: "single",
        client: { tty: "/dev/pts/0", session: "target" },
      }),
      refreshSessions: vi
        .fn()
        .mockResolvedValue([{ name: "target" }, { name: "fallback" }]),
      switchSession: vi.fn().mockResolvedValue(true),
    });
    const switchAway = createSwitchClientAway(deps);

    const result = await switchAway("target");
    expect(result).toBe(true);
    expect(deps.switchSession).toHaveBeenCalledWith("fallback", {
      tty: "/dev/pts/0",
      session: "target",
    });
  });
});

describe("createSwitchClientAwayFromSessions", () => {
  test("discovers concurrently and switches outside the full target set", async () => {
    const client = { tty: "/dev/pts/0", session: "target" };
    const discovery = Promise.withResolvers<TmuxClientDiscovery>();
    const sessions = Promise.withResolvers<TmuxSessionInfo[]>();
    const deps = makeDeps({
      discoverClient: vi.fn(() => discovery.promise),
      refreshSessions: vi.fn(() => sessions.promise),
    });
    const result = createSwitchClientAwayFromSessions(deps)([
      "target",
      "sibling",
    ]);

    try {
      await vi.waitFor(() => {
        expect(deps.discoverClient).toHaveBeenCalledOnce();
        expect(deps.refreshSessions).toHaveBeenCalledOnce();
      });
      expect(deps.switchSession).not.toHaveBeenCalled();
      expect(deps.detachClient).not.toHaveBeenCalled();
    } finally {
      discovery.resolve({ type: "single", client });
      sessions.resolve([
        { name: "target", attached: true },
        { name: "sibling", attached: false },
        { name: "fallback", attached: false },
      ]);
      await result;
    }

    await expect(result).resolves.toBe(true);
    expect(deps.switchSession).toHaveBeenCalledWith("fallback", client);
    expect(deps.detachClient).not.toHaveBeenCalled();
  });

  test("detaches when all sessions are targets", async () => {
    const client = { tty: "/dev/pts/0", session: "target" };
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "single", client }),
      refreshSessions: vi.fn().mockResolvedValue([
        { name: "target", attached: true },
        { name: "sibling", attached: false },
      ]),
    });

    await expect(
      createSwitchClientAwayFromSessions(deps)(["target", "sibling"]),
    ).resolves.toBe(true);
    expect(deps.detachClient).toHaveBeenCalledWith(client);
    expect(deps.switchSession).not.toHaveBeenCalled();
  });

  test("can use a matching name when another shutdown confirmed no session", async () => {
    const fallback = workspaceSessionName(confirmationWithSession.target);
    const client = { tty: "/dev/pts/0", session: "target" };
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "single", client }),
      refreshSessions: vi.fn().mockResolvedValue([
        { name: "target", attached: true },
        { name: fallback, attached: false },
      ]),
    });
    expect(
      deps.lifecycleClaims.claim({
        operation: "close",
        repoPath: "/repo",
        branch: "feat",
        worktreePath: "/tmp/wt",
        shutdownSession: null,
        project: "proj",
        phase: { _tag: "Preparing" },
      }),
    ).toBe(true);

    await expect(
      createSwitchClientAwayFromSessions(deps)(["target"]),
    ).resolves.toBe(true);
    expect(deps.switchSession).toHaveBeenCalledWith(fallback, client);
    expect(deps.detachClient).not.toHaveBeenCalled();
  });

  test.each([
    {
      operation: "close",
      hasFallback: true,
      attachedTo: "target",
      releaseDuringRefresh: true,
      expected: "switch",
    },
    {
      operation: "down",
      hasFallback: false,
      attachedTo: "target",
      releaseDuringRefresh: false,
      expected: "detach",
    },
    {
      operation: "close",
      hasFallback: true,
      attachedTo: "closing",
      releaseDuringRefresh: false,
      expected: "stay",
    },
  ] as const)(
    "handoff with another active $operation: $expected",
    async ({
      operation,
      hasFallback,
      attachedTo,
      releaseDuringRefresh,
      expected,
    }) => {
      const client = { tty: "/dev/pts/0", session: attachedTo };
      const target = { name: "target", attached: attachedTo === "target" };
      const ownedSession = verifiedSession({
        mainRepoPath: "/repo",
        worktreePath: "/worktrees/closing",
        branch: "",
      });
      const closing = { ...ownedSession, attached: attachedTo === "closing" };
      // The listing can still include the session after ownership lookup fails.
      const closingRow = releaseDuringRefresh
        ? {
            name: closing.name,
            id: closing.id,
            server: closing.server,
            attached: closing.attached,
          }
        : closing;
      const sessions = [closingRow, target];
      const latestSessions = hasFallback
        ? [...sessions, { name: "safe", attached: false }]
        : sessions;
      const claim: LifecycleEntry = {
        operation,
        repoPath: "/repo",
        branch: "(detached)",
        worktreePath: "/worktrees/closing",
        ...(releaseDuringRefresh ? { shutdownSession: ownedSession } : {}),
        project: "proj",
        phase: { _tag: "Preparing" },
      };
      const lifecycleClaims = createLifecycleClaims();
      const deps = makeDeps({
        lifecycleClaims,
        discoverClient: vi.fn().mockResolvedValue({ type: "single", client }),
        refreshSessions: vi.fn(async () => {
          if (releaseDuringRefresh) lifecycleClaims.release(claim);
          return latestSessions;
        }),
      });
      expect(lifecycleClaims.claim(claim)).toBe(true);

      await expect(
        createSwitchClientAwayFromSessions(deps)(["target"]),
      ).resolves.toBe(true);
      if (expected === "switch")
        expect(deps.switchSession).toHaveBeenCalledExactlyOnceWith(
          "safe",
          client,
        );
      else expect(deps.switchSession).not.toHaveBeenCalled();
      if (expected === "detach")
        expect(deps.detachClient).toHaveBeenCalledExactlyOnceWith(client);
      else expect(deps.detachClient).not.toHaveBeenCalled();
    },
  );

  test.each([
    { type: "multiple", targetExists: true, expected: false },
    { type: "error", targetExists: true, expected: false },
    { type: "multiple", targetExists: false, expected: true },
    { type: "error", targetExists: false, expected: true },
  ] as const)(
    "returns $expected for $type discovery with targetExists=$targetExists",
    async ({ type, targetExists, expected }) => {
      const deps = makeDeps({
        discoverClient: vi.fn().mockResolvedValue({ type }),
        refreshSessions: vi
          .fn()
          .mockResolvedValue(
            targetExists ? [{ name: "target", attached: true }] : [],
          ),
      });

      await expect(
        createSwitchClientAwayFromSessions(deps)(["target"]),
      ).resolves.toBe(expected);
      expect(deps.switchSession).not.toHaveBeenCalled();
      expect(deps.detachClient).not.toHaveBeenCalled();
    },
  );

  describe.each(["discoverClient", "refreshSessions"] as const)(
    "%s failure",
    (dependency) => {
      test.each(["throw", "reject"] as const)(
        "handles %s and a later sibling rejection without taking action",
        async (failure) => {
          const pending = Promise.withResolvers<never>();
          const deps = makeDeps({
            discoverClient: vi.fn(() => pending.promise),
            refreshSessions: vi.fn(() => pending.promise),
          });
          deps[dependency] = vi.fn(() => {
            const error = new Error("discovery failed");
            if (failure === "throw") throw error;
            return Promise.reject(error);
          });

          try {
            await expect(
              createSwitchClientAwayFromSessions(deps)(["target"]),
            ).resolves.toBe(false);
            expect(deps.discoverClient).toHaveBeenCalledOnce();
            expect(deps.refreshSessions).toHaveBeenCalledOnce();
          } finally {
            pending.reject(new Error("later discovery failure"));
            // Let unhandled rejections surface before this test completes.
            await new Promise<void>((resolve) => setImmediate(resolve));
          }

          expect(deps.switchSession).not.toHaveBeenCalled();
          expect(deps.detachClient).not.toHaveBeenCalled();
        },
      );
    },
  );

  describe.each(["detach", "switch"] as const)("%s failure", (action) => {
    test.each(["false", "throw", "reject"] as const)(
      "returns false when the action produces %s",
      async (failure) => {
        const client = { tty: "/dev/pts/0", session: "target" };
        const deps = makeDeps({
          discoverClient: vi.fn().mockResolvedValue({ type: "single", client }),
          refreshSessions: vi
            .fn()
            .mockResolvedValue([
              { name: "target", attached: true },
              ...(action === "switch"
                ? [{ name: "fallback", attached: false }]
                : []),
            ]),
        });
        const actionMock = vi.fn(() => {
          if (failure === "false") return Promise.resolve(false);
          const error = new Error("action failed");
          if (failure === "throw") throw error;
          return Promise.reject(error);
        });
        deps[action === "detach" ? "detachClient" : "switchSession"] =
          actionMock;

        await expect(
          createSwitchClientAwayFromSessions(deps)(["target"]),
        ).resolves.toBe(false);
        expect(actionMock).toHaveBeenCalledOnce();
        if (action === "detach") {
          expect(actionMock).toHaveBeenCalledWith(client);
          expect(deps.switchSession).not.toHaveBeenCalled();
        } else {
          expect(actionMock).toHaveBeenCalledWith("fallback", client);
          expect(deps.detachClient).not.toHaveBeenCalled();
        }
      },
    );
  });
});

describe("createHandleSpaceSwitch", () => {
  test.each([true, false, "inactive"] as const)(
    "quit drains existing-session switch (%s) and ignores inactivity",
    async (outcome) => {
      const pending = Promise.withResolvers<boolean | "inactive">();
      const dispose = vi.fn(async () => {});
      const lifetime = createTuiLifetime(dispose);
      const deps = makeDeps({
        lifecycleClaims: createLifecycleClaims(lifetime),
        treeItems: [{ type: "worktree", repoIndex: 0, worktreeIndex: 0 }],
        selectedIndex: 0,
        filteredRepos: [
          {
            id: RegistrationId("r1"),
            project: "proj",
            repoPath: "/repo",
            profileNames: [],
            worktrees: [
              {
                branch: "main",
                path: "/repo/main",
                isMainWorktree: true,
                changedFiles: 0,
                sync: null,
              },
            ],
          },
        ],
        sessions: [
          verifiedSession({
            mainRepoPath: "/repo",
            worktreePath: "/repo/main",
            branch: "main",
          }),
        ],
        switchSession: vi.fn(() => pending.promise),
      });
      const run = createHandleSpaceSwitch(deps);
      run();
      const done = lifetime.finalize();
      run();
      expect(deps.switchSession).toHaveBeenCalledOnce();
      expect(dispose).not.toHaveBeenCalled();
      pending.resolve(outcome);
      await done;
      expect(dispose).toHaveBeenCalledOnce();
      expect(deps.showActionError).toHaveBeenCalledTimes(
        outcome === false ? 1 : 0,
      );
    },
  );

  test("opens a PR detail action without a tmux client", () => {
    const action = vi.fn();
    const items: TreeItem[] = [
      {
        type: "detail",
        repoIndex: 0,
        worktreeIndex: 0,
        detailKind: "pr",
        label: "PR #42",
        meta: prRowMeta(),
        action,
      },
    ];
    const deps = makeDeps({
      treeItems: items,
      selectedIndex: 0,
      tmuxClient: null,
    });
    const handleSpace = createHandleSpaceSwitch(deps);

    handleSpace();
    expect(action).toHaveBeenCalled();
  });

  test("switches to an existing tmux session only with a selected client", () => {
    const items: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const repos = [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath: "/repo",
        profileNames: [],
        worktrees: [
          {
            branch: "main",
            path: "/repo/main",
            isMainWorktree: true,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const deps = makeDeps({
      treeItems: items,
      filteredRepos: repos,
      selectedIndex: 0,
      sessions: [
        verifiedSession({
          mainRepoPath: "/repo",
          worktreePath: "/repo/main",
          branch: "main",
        }),
      ],
      switchSession: vi.fn().mockResolvedValue(true),
    });

    createHandleSpaceSwitch({ ...deps, tmuxClient: null })();
    expect(deps.switchSession).not.toHaveBeenCalled();
    expect(deps.setLifecycle).not.toHaveBeenCalled();

    createHandleSpaceSwitch(deps)();
    expect(deps.clearActionError).toHaveBeenCalled();
    expect(deps.switchSession).toHaveBeenCalledWith("main", undefined, {
      mainRepoPath: "/repo",
      worktreePath: "/repo/main",
      branch: "main",
    });
  });

  test("starts a workspace without a tmux client", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");

    const upResult = makeWorkspaceUpResult({
      attempts: {
        tmux: {
          attempted: true,
          ok: true,
          value: { _tag: "Created", sessionName: "wt-feat" },
        },
      },
    });
    (tuiRuntime.runPromise as Mock).mockResolvedValue(upResult);

    const items: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const repos = [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath: "/repo",
        profileNames: [],
        worktrees: [
          {
            branch: "feat",
            path: "/repo/feat",
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const lifetime = createTuiLifetime(async () => {});
    const setLifecycle = vi.fn();
    const deps = makeDeps({
      treeItems: items,
      filteredRepos: repos,
      selectedIndex: 0,
      sessions: [],
      tmuxClient: null,
      lifecycleClaims: createLifecycleClaims(lifetime),
      setLifecycle,
    });
    const handleSpace = createHandleSpaceSwitch(deps);

    handleSpace();
    await lifetime.quit();

    expect(deps.clearActionError).toHaveBeenCalled();
    expect(setLifecycle).toHaveBeenCalled();
    expect(workspaceUse).toHaveBeenCalled();
    expect(workspaceUp).toHaveBeenCalledWith({
      path: "/repo/feat",
      reporter: expect.anything(),
    });
    expect(tuiRuntime.runPromise).toHaveBeenCalledWith("mock-workspace-effect");
    expect(deps.refreshAll).toHaveBeenCalled();
    expect(deps.waitForLifecyclePresentationCleanup).not.toHaveBeenCalled();
    expect(deps.switchSession).not.toHaveBeenCalled();
  });

  test("preserves successful WorkspaceService.up tmux result for auto-switch", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");

    const upResult = makeWorkspaceUpResult({
      sessionName: "wt-feat",
      attempts: {
        tmux: {
          attempted: true,
          ok: true,
          value: { _tag: "Created", sessionName: "wt-feat" },
        },
      },
    });
    (tuiRuntime.runPromise as Mock).mockResolvedValue(upResult);

    const items: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const repos = [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath: "/repo",
        profileNames: [],
        worktrees: [
          {
            branch: "feat",
            path: "/repo/feat",
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const deps = makeDeps({
      treeItems: items,
      filteredRepos: repos,
      selectedIndex: 0,
      sessions: [],
      discoverClient: vi.fn().mockResolvedValue({
        type: "single",
        client: { tty: "/dev/pts/0", session: "other" },
      }),
      switchSession: vi.fn().mockResolvedValue(true),
    });
    const handleSpace = createHandleSpaceSwitch(deps);

    handleSpace();

    await vi.waitFor(() => {
      expect(deps.switchSession).toHaveBeenCalledWith(
        "wt-feat",
        {
          tty: "/dev/pts/0",
          session: "other",
        },
        { mainRepoPath: "/repo", worktreePath: "/repo/feat", branch: "feat" },
      );
    });
  });

  test("shows error when start fails", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockRejectedValue(new Error("spawn fail"));

    const items: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const repos = [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath: "/repo",
        profileNames: [],
        worktrees: [
          {
            branch: "feat",
            path: "/repo/feat",
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const deps = makeDeps({
      treeItems: items,
      filteredRepos: repos,
      selectedIndex: 0,
      sessions: [],
    });
    const handleSpace = createHandleSpaceSwitch(deps);

    handleSpace();

    await vi.waitFor(() => {
      expect(deps.showActionError).toHaveBeenCalled();
    });
    await vi.waitFor(() => {
      expect(deps.refreshAll).toHaveBeenCalled();
    });
  });
});

describe("createExecuteClose", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("active-client safety failure prevents WorkspaceService.close", async () => {
    let lifecycle: LifecycleState = new Map();
    const setLifecycle = vi.fn((update: SetStateAction<LifecycleState>) => {
      lifecycle = typeof update === "function" ? update(lifecycle) : update;
    });
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "multiple" }),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "target-session" }]),
      setLifecycle,
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "target-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );
    expect(deps.showActionError).toHaveBeenCalledWith(
      expect.stringContaining("could not be moved away"),
    );
    expect(workspaceClose).not.toHaveBeenCalled();
    expect(setLifecycle).toHaveBeenCalled();
    expect(lifecycle.size).toBe(0);
    expect(deps.refreshAll).toHaveBeenCalledOnce();
  });

  test("claims the Workspace while client handoff is pending and refuses a duplicate close", async () => {
    let resolveDiscovery!: (value: { type: "multiple" }) => void;
    const discovery = new Promise<{ type: "multiple" }>((resolve) => {
      resolveDiscovery = resolve;
    });
    let lifecycle: LifecycleState = new Map();
    const setLifecycle = vi.fn((update: SetStateAction<LifecycleState>) => {
      lifecycle = typeof update === "function" ? update(lifecycle) : update;
    });
    const deps = makeDeps({
      discoverClient: vi.fn().mockReturnValue(discovery),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "target-session" }]),
      setLifecycle,
    });
    const executeClose = createExecuteClose(deps);

    const first = executeClose(
      "target-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
      undefined,
      undefined,
      confirmationWithSession,
    );

    expect(
      lifecycle.get(
        lifecycleIdentityKey({
          repoPath: "/repo",
          branch: "feat",
          worktreePath: "/tmp/wt",
        }),
      )?.shutdownSession,
    ).toEqual(confirmationWithSession.session);
    await executeClose(
      "target-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );
    expect(deps.showActionError).toHaveBeenCalledWith(
      expect.stringContaining("'feat' is busy"),
    );
    expect(deps.discoverClient).toHaveBeenCalledOnce();

    resolveDiscovery({ type: "multiple" });
    await first;

    expect(workspaceClose).not.toHaveBeenCalled();
    expect(lifecycle.size).toBe(0);
    expect(
      deps.lifecycleClaims.active({
        repoPath: "/repo",
        branch: "feat",
        worktreePath: "/tmp/wt",
      }),
    ).toBeUndefined();
  });

  test("uses WorkspaceService.close, refreshes, and tears the lifecycle down after success", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue(
      makeWorkspaceCloseResult(),
    );

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "my-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );
    expect(workspaceUse).toHaveBeenCalled();
    expect(workspaceClose).toHaveBeenCalledWith({
      path: "/tmp/wt",
      cwd: "/repo",
      reporter: expect.anything(),
    });
    expect(tuiRuntime.runPromise).toHaveBeenCalledWith("mock-workspace-effect");
    expect(deps.setLifecycle).toHaveBeenCalled();
    expect(deps.refreshAll).toHaveBeenCalled();
    expect(deps.restoreTreeReturnPosition).toHaveBeenCalledOnce();
    expect(deps.showActionError).not.toHaveBeenCalled();
  });

  test("reports optional down-script failures after close refresh", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue(
      makeWorkspaceCloseResult({
        warnings: [
          {
            _tag: "DownFailed",
            operation: "close",
            name: "cleanup",
            optional: true,
            error: { code: "optional_down_failed", message: "exit 1" },
          },
        ],
      }),
    );
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    await createExecuteClose(deps)(
      "wt",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );
    expect(deps.refreshAll).toHaveBeenCalledOnce();
    expect(deps.showActionError).toHaveBeenCalledWith(
      "Optional down script failed: cleanup: exit 1",
    );
  });

  test("passes selected repoPath as WorkspaceService.close cwd for multi-repo TUI close", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue(
      makeWorkspaceCloseResult(),
    );

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "my-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/registered/repo", "feat"),
      "/registered/repo",
      "proj",
      false,
    );

    expect(workspaceClose).toHaveBeenCalledWith({
      path: "/tmp/wt",
      cwd: "/registered/repo",
      reporter: expect.anything(),
    });
  });

  test("moves active client before WorkspaceService.close", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue(
      makeWorkspaceCloseResult(),
    );

    const calls: string[] = [];
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({
        type: "single",
        client: { tty: "/dev/pts/0", session: "my-session" },
      }),
      refreshSessions: vi
        .fn()
        .mockResolvedValue([{ name: "my-session" }, { name: "fallback" }]),
      switchSession: vi.fn().mockImplementation(async () => {
        calls.push("switch");
        return true;
      }),
    });
    workspaceClose.mockImplementationOnce(() => {
      calls.push("close");
      return "mock-workspace-effect";
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "my-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );

    expect(calls).toEqual(["switch", "close"]);
    expect(deps.switchSession).toHaveBeenCalledWith("fallback", {
      tty: "/dev/pts/0",
      session: "my-session",
    });
    expect(workspaceClose).toHaveBeenCalledWith({
      path: "/tmp/wt",
      cwd: "/repo",
      reporter: expect.anything(),
    });
  });

  test("blocked close enters force-confirm mode and refreshes", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue(
      makeWorkspaceCloseResult({
        status: "blocked_by_changes",
        attempts: {
          down: { attempted: false as const, reason: "down_not_configured" },
          kill: { attempted: true, ok: true, value: null },
          remove: {
            attempted: true,
            ok: true,
            value: { _tag: "BlockedByChanges", path: "/tmp/wt" },
          },
        },
      }),
    );

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "my-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );
    expect(workspaceClose).toHaveBeenCalledWith({
      path: "/tmp/wt",
      cwd: "/repo",
      reporter: expect.anything(),
    });
    expect(deps.setMode).toHaveBeenCalledWith(
      expect.objectContaining(
        Mode.ConfirmCloseForce(
          "my-session",
          "feat",
          "/tmp/wt",
          workspaceIdentityKey("/repo", "feat"),
          "/repo",
          "proj",
        ),
      ),
    );
    expect(deps.restoreTreeReturnPosition).toHaveBeenCalledOnce();
    expect(deps.captureTreeReturnPosition).toHaveBeenCalledWith("close", true);
    expect(
      vi.mocked(deps.restoreTreeReturnPosition).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(deps.setMode).mock.invocationCallOrder[0] ?? 0);
    expect(deps.refreshAll).toHaveBeenCalled();
  });

  test("force close calls WorkspaceService.close with force", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue(
      makeWorkspaceCloseResult(),
    );

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "my-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      true,
    );

    expect(workspaceClose).toHaveBeenCalledWith({
      path: "/tmp/wt",
      cwd: "/repo",
      force: true,
      reporter: expect.anything(),
    });
    expect(deps.refreshAll).toHaveBeenCalled();
  });

  test("surfaces WorkspaceService.close tmux kill failure", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockRejectedValue(
      commandError("tmux_error", "kill failed"),
    );

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeClose = createExecuteClose(deps);

    await executeClose(
      "my-session",
      "feat",
      "/tmp/wt",
      workspaceIdentityKey("/repo", "feat"),
      "/repo",
      "proj",
      false,
    );

    expect(workspaceClose).toHaveBeenCalledWith({
      path: "/tmp/wt",
      cwd: "/repo",
      reporter: expect.anything(),
    });
    expect(deps.showActionError).toHaveBeenCalledWith("kill failed");
    expect(deps.refreshAll).toHaveBeenCalled();
  });
});

describe("createExecuteDown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("claims, validates, and releases the Workspace when client handoff fails", async () => {
    let lifecycle: LifecycleState = new Map();
    const setLifecycle = vi.fn((update: SetStateAction<LifecycleState>) => {
      lifecycle = typeof update === "function" ? update(lifecycle) : update;
    });
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "multiple" }),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "target-session" }]),
      setLifecycle,
    });
    const executeDown = createExecuteDown(deps);

    await executeDown("target-session", "feat", "/tmp/wt", "/repo", "proj");

    expect(deps.showActionError).toHaveBeenCalledWith(
      expect.stringContaining("could not be moved away"),
    );
    expect(workspaceDown).not.toHaveBeenCalled();
    expect(setLifecycle).toHaveBeenCalled();
    expect(lifecycle.size).toBe(0);
    expect(deps.refreshAll).toHaveBeenCalledOnce();
  });

  test("claims the Workspace while client handoff is pending and refuses a duplicate down", async () => {
    let resolveDiscovery!: (value: { type: "multiple" }) => void;
    const discovery = new Promise<{ type: "multiple" }>((resolve) => {
      resolveDiscovery = resolve;
    });
    let lifecycle: LifecycleState = new Map();
    const setLifecycle = vi.fn((update: SetStateAction<LifecycleState>) => {
      lifecycle = typeof update === "function" ? update(lifecycle) : update;
    });
    const deps = makeDeps({
      discoverClient: vi.fn().mockReturnValue(discovery),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "target-session" }]),
      setLifecycle,
    });
    const executeDown = createExecuteDown(deps);

    const first = executeDown(
      "target-session",
      "feat",
      "/tmp/wt",
      "/repo",
      "proj",
      confirmationWithSession,
    );

    expect(
      lifecycle.get(
        lifecycleIdentityKey({
          repoPath: "/repo",
          branch: "feat",
          worktreePath: "/tmp/wt",
        }),
      )?.shutdownSession,
    ).toEqual(confirmationWithSession.session);
    await executeDown("target-session", "feat", "/tmp/wt", "/repo", "proj");
    expect(deps.showActionError).toHaveBeenCalledWith(
      expect.stringContaining("'feat' is busy"),
    );
    expect(deps.discoverClient).toHaveBeenCalledOnce();

    resolveDiscovery({ type: "multiple" });
    await first;

    expect(workspaceDown).not.toHaveBeenCalled();
    expect(lifecycle.size).toBe(0);
    expect(
      deps.lifecycleClaims.active({
        repoPath: "/repo",
        branch: "feat",
        worktreePath: "/tmp/wt",
      }),
    ).toBeUndefined();
  });

  test("uses WorkspaceService.down and refreshes after kill success", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue({
      operation: "down",
      worktreePath: "/tmp/wt",
      sessionName: "wt",
      existed: true,
      status: "killed",
      attempts: {
        down: { attempted: false as const, reason: "down_not_configured" },
        kill: { attempted: true, ok: true, value: null },
      },
      warnings: [],
    });

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeDown = createExecuteDown(deps);

    await executeDown("wt", "feat", "/tmp/wt", "/repo", "proj");

    expect(workspaceUse).toHaveBeenCalled();
    expect(workspaceDown).toHaveBeenCalledWith({
      path: "/tmp/wt",
      reporter: expect.anything(),
    });
    expect(tuiRuntime.runPromise).toHaveBeenCalledWith("mock-workspace-effect");
    expect(deps.refreshAll).toHaveBeenCalled();
    expect(deps.restoreTreeReturnPosition).toHaveBeenCalledOnce();
    expect(
      vi.mocked(deps.restoreTreeReturnPosition).mock.invocationCallOrder[0],
    ).toBeLessThan(vi.mocked(deps.setMode).mock.invocationCallOrder[0] ?? 0);
    expect(deps.showActionError).not.toHaveBeenCalled();
    expect(deps.setLifecycle).toHaveBeenCalled();
  });

  test("reports optional down-script failures after down refresh", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue({
      operation: "down",
      worktreePath: "/tmp/wt",
      sessionName: "wt",
      existed: false,
      status: "absent",
      attempts: {
        kill: { attempted: false, reason: "session_absent" },
        down: {
          attempted: true,
          ok: true,
          value: [{ name: "cleanup", _tag: "OptionalFailed", error: "exit 1" }],
        },
      },
      warnings: [
        {
          _tag: "DownFailed",
          operation: "down",
          name: "cleanup",
          optional: true,
          error: { code: "optional_down_failed", message: "exit 1" },
        },
      ],
    });
    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    await createExecuteDown(deps)("wt", "feat", "/tmp/wt", "/repo", "proj");
    expect(deps.refreshAll).toHaveBeenCalledOnce();
    expect(deps.showActionError).toHaveBeenCalledWith(
      "Optional down script failed: cleanup: exit 1",
    );
  });

  test("treats absent-session down as informational success", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue({
      operation: "down",
      worktreePath: "/tmp/wt",
      sessionName: "wt",
      existed: false,
      status: "absent",
      attempts: {
        down: { attempted: false as const, reason: "down_not_configured" },
        kill: { attempted: false, reason: "session_absent" },
      },
      warnings: [],
    });

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeDown = createExecuteDown(deps);

    await executeDown("wt", "feat", "/tmp/wt", "/repo", "proj");

    expect(deps.refreshAll).toHaveBeenCalled();
    expect(deps.showActionError).not.toHaveBeenCalled();
  });

  test("reaches WorkspaceService.down for absent target session even with ambiguous clients", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockResolvedValue({
      operation: "down",
      worktreePath: "/tmp/wt",
      sessionName: "wt",
      existed: false,
      status: "absent",
      attempts: {
        down: { attempted: false as const, reason: "down_not_configured" },
        kill: { attempted: false, reason: "session_absent" },
      },
      warnings: [],
    });

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "multiple" }),
      refreshSessions: vi.fn().mockResolvedValue([{ name: "main" }]),
    });
    const executeDown = createExecuteDown(deps);

    await executeDown("wt", "feat", "/tmp/wt", "/repo", "proj");

    expect(workspaceDown).toHaveBeenCalledWith({
      path: "/tmp/wt",
      reporter: expect.anything(),
    });
    expect(deps.showActionError).not.toHaveBeenCalled();
    expect(deps.refreshAll).toHaveBeenCalled();
  });

  test("surfaces WorkspaceService.down failure and clears pending", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");
    (tuiRuntime.runPromise as Mock).mockRejectedValue(
      commandError("tmux_error", "kill failed"),
    );

    const deps = makeDeps({
      discoverClient: vi.fn().mockResolvedValue({ type: "none" }),
      refreshSessions: vi.fn().mockResolvedValue([]),
    });
    const executeDown = createExecuteDown(deps);

    await executeDown("wt", "feat", "/tmp/wt", "/repo", "proj");

    expect(deps.showActionError).toHaveBeenCalledWith("kill failed");
    expect(deps.refreshAll).toHaveBeenCalled();
  });
});

describe("createHandleDownSelectedWorktree", () => {
  test("no-op when selected item is not a worktree", () => {
    const items: TreeItem[] = [{ type: "repo", repoIndex: 0 }];
    const deps = makeDeps({
      treeItems: items,
      selectedIndex: 0,
    });
    const handleDown = createHandleDownSelectedWorktree(deps);

    handleDown();
    expect(deps.setMode).not.toHaveBeenCalled();
  });

  test.each([false, true])(
    "allows cleanup without an active session (retry=%s)",
    async (retry) => {
      const items: TreeItem[] = [
        { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
      ];
      const repos = [
        {
          id: RegistrationId("r1"),
          project: "proj",
          repoPath: "/repo",
          profileNames: [],
          worktrees: [
            {
              branch: "feat",
              path: "/repo/feat",
              isMainWorktree: false,
              changedFiles: 0,
              sync: null,
            },
          ],
        },
      ];
      const deps = makeDeps({
        treeItems: items,
        filteredRepos: repos,
        selectedIndex: 0,
        sessions: [],
        refreshAll: vi.fn().mockResolvedValue(repos),
      });
      const { tuiRuntime } = await import("../../src/tui/runtime");
      const runtime = tuiRuntime.runPromise as Mock;
      runtime.mockReset();
      workspaceDown.mockClear();
      const executeDown = createExecuteDown(deps);
      if (retry) {
        runtime.mockRejectedValueOnce(
          commandError("down_failed", "Cleanup failed; worktree preserved"),
        );
        await executeDown("feat", "feat", "/repo/feat", "/repo", "proj");
        expect(deps.showActionError).toHaveBeenCalledWith(
          "Cleanup failed; worktree preserved",
        );
        expect(
          deps.lifecycleClaims.active({
            repoPath: "/repo",
            branch: "feat",
            worktreePath: "/repo/feat",
          }),
        ).toBeUndefined();
        deps.setMode = vi.fn();
      }

      createHandleDownSelectedWorktree(deps)();
      expect(deps.captureTreeReturnPosition).toHaveBeenCalledWith("down");
      expect(deps.setMode).toHaveBeenCalledWith(
        expect.objectContaining(
          Mode.ConfirmDown({
            sessionName: expect.stringMatching(/^feat-[0-9a-f]{10}$/),
            branch: "feat",
            worktreePath: "/repo/feat",
            workspaceKey: workspaceIdentityKey("/repo", "feat"),
            repoPath: "/repo",
            project: "proj",
          }),
        ),
      );

      runtime.mockResolvedValueOnce({ warnings: [] });
      await executeDown("feat", "feat", "/repo/feat", "/repo", "proj");
      expect(workspaceDown).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(workspaceDown).toHaveBeenLastCalledWith({
        path: "/repo/feat",
        reporter: expect.anything(),
      });
      expect(deps.refreshAll).toHaveBeenCalledTimes(retry ? 2 : 1);
      expect(deps.showActionError).toHaveBeenCalledTimes(retry ? 1 : 0);
      expect(deps.switchSession).not.toHaveBeenCalled();
      expect(deps.detachClient).not.toHaveBeenCalled();
    },
  );

  test("saves return refs and sets ConfirmDown mode when session exists", () => {
    const items: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const repos = [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath: "/repo",
        profileNames: [],
        worktrees: [
          {
            branch: "feat",
            path: "/repo/feat",
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const returnModeRef = { current: Mode.Navigate };
    const deps = makeDeps({
      treeItems: items,
      filteredRepos: repos,
      selectedIndex: 0,
      sessions: [
        verifiedSession({
          mainRepoPath: "/repo",
          worktreePath: "/repo/feat",
          branch: "feat",
        }),
      ],
      confirmDownReturnModeRef: returnModeRef,
    });
    const handleDown = createHandleDownSelectedWorktree(deps);

    handleDown();
    expect(deps.captureTreeReturnPosition).toHaveBeenCalledWith("down");
    expect(returnModeRef.current).toEqual(Mode.Navigate);
    expect(deps.setMode).toHaveBeenCalledWith(
      expect.objectContaining(
        Mode.ConfirmDown({
          sessionName: "feat",
          branch: "feat",
          worktreePath: "/repo/feat",
          workspaceKey: workspaceIdentityKey("/repo", "feat"),
          repoPath: "/repo",
          project: "proj",
        }),
      ),
    );
  });

  test("preserves Expanded mode in return ref", () => {
    const workspaceKey = workspaceIdentityKey("/repo", "feat");
    const items: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const repos = [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath: "/repo",
        profileNames: [],
        worktrees: [
          {
            branch: "feat",
            path: "/repo/feat",
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const returnModeRef = { current: Mode.Navigate };
    const deps = makeDeps({
      treeItems: items,
      filteredRepos: repos,
      selectedIndex: 0,
      mode: Mode.Expanded(workspaceKey),
      sessions: [
        verifiedSession({
          mainRepoPath: "/repo",
          worktreePath: "/repo/feat",
          branch: "feat",
        }),
      ],
      confirmDownReturnModeRef: returnModeRef,
    });
    const handleDown = createHandleDownSelectedWorktree(deps);

    handleDown();
    expect(returnModeRef.current).toEqual(Mode.Expanded(workspaceKey));
  });
});

describe("a Workspace under an active lifecycle", () => {
  const repoPath = "/repo";
  const branch = "main";

  function repos(): RepoInfo[] {
    return [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath,
        profileNames: [],
        worktrees: [
          {
            branch,
            path: "/repo/main",
            isMainWorktree: true,
            changedFiles: 3,
            sync: { ahead: 1, behind: 0 },
          },
        ],
      },
    ];
  }

  function lifecycleFor(): LifecycleState {
    const entry: LifecycleEntry = {
      operation: "open",
      repoPath,
      project: "proj",
      branch,
      phase: { _tag: "CreatingWorktree" },
    };
    return new Map([[workspaceIdentityKey(repoPath, branch), entry]]);
  }

  test("is presented expanded with details hidden, stays selectable, and refuses actions", () => {
    const lifecycle = lifecycleFor();
    const repoList = repos();
    const workspaceKey = workspaceIdentityKey("/repo", branch);

    const items = buildTreeItems({
      repos: repoList,
      expandedWorkspaceKeys: new Set([workspaceKey]),
      lifecycle,
      prData: new Map([
        [
          workspaceIdentityKey(repoPath, branch),
          prFacts({
            number: 7,
            title: "Add thing",
            state: "OPEN" as const,
            headRefName: branch,
            checks: [],
          }),
        ],
      ]),
      panes: new Map([
        [
          "main",
          [
            {
              paneId: "%1",
              paneIndex: 0,
              command: "vim",
              window: "0",
              zoomed: false,
              active: true,
            },
          ],
        ],
      ]),
      jumpToPane: () => undefined,
    });
    expect(items.some((item) => item.type === "detail")).toBe(false);

    const rows = buildTreeRows({
      items,
      repos: repoList,
      expandedWorkspaceKeys: new Set([workspaceKey]),
      lifecycle,
      maxWidth: 80,
    });
    expect(rows.some((row) => row.kind === "worktree-stats")).toBe(false);
    expect(
      rows.filter((row) => row.kind === "lifecycle-progress"),
    ).toHaveLength(1);
    const worktreeItemIndex = items.findIndex(
      (item) => item.type === "worktree",
    );
    expect(worktreeItemIndex).toBeGreaterThan(-1);
    expect(
      rows.some(
        (row) => row.kind === "worktree" && row.itemIndex === worktreeItemIndex,
      ),
    ).toBe(true);

    const treeItems: TreeItem[] = [
      { type: "worktree", repoIndex: 0, worktreeIndex: 0 },
    ];
    const deps = makeDeps({
      treeItems,
      filteredRepos: repoList,
      selectedIndex: 0,
      sessions: [
        verifiedSession({
          mainRepoPath: "/repo",
          worktreePath: "/repo/main",
          branch: "main",
        }),
      ],
      lifecycle,
      switchSession: vi.fn().mockResolvedValue(true),
    });

    createHandleSpaceSwitch(deps)();
    createHandleDownSelectedWorktree(deps)();
    createHandleCloseSelectedWorktree(deps)();

    expect(deps.switchSession).not.toHaveBeenCalled();
    expect(deps.setMode).not.toHaveBeenCalled();
    expect(deps.showActionError).toHaveBeenCalledTimes(3);
    for (const call of (deps.showActionError as Mock).mock.calls) {
      expect(String(call[0])).toContain(branch);
    }

    // Control: without a lifecycle, the same actions go through.
    const free = makeDeps({
      treeItems,
      filteredRepos: repoList,
      selectedIndex: 0,
      sessions: [
        verifiedSession({
          mainRepoPath: "/repo",
          worktreePath: "/repo/main",
          branch: "main",
        }),
      ],
      switchSession: vi.fn().mockResolvedValue(true),
    });
    createHandleSpaceSwitch(free)();
    expect(free.switchSession).toHaveBeenCalled();
  });
});

// `createStartWorkspace` is the single `up` path behind both the space-bar
// start and the up modal, so driving it here covers both entry points.
describe("up and down lifecycle progress", () => {
  const repoPath = "/repo";
  const branch = "feat";
  const workspaceKey = workspaceIdentityKey("/repo", branch);

  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** A live `setLifecycle` stand-in: applies updates exactly as React would. */
  function trackLifecycle() {
    const tracker = {
      state: new Map() as LifecycleState,
      phases: [] as Array<LifecyclePhase | null>,
      setLifecycle: (
        update: LifecycleState | ((prev: LifecycleState) => LifecycleState),
      ) => {
        const next =
          typeof update === "function" ? update(tracker.state) : update;
        // React bails out on an updater returning the identical state.
        if (next === tracker.state) return tracker.state;
        tracker.state = next;
        tracker.phases.push(tracker.entry()?.phase ?? null);
        return tracker.state;
      },
      entry: (): LifecycleEntry | undefined =>
        tracker.state.get(
          lifecycleIdentityKey({
            repoPath,
            branch,
            worktreePath: "/repo/feat",
          }),
        ),
      labels: () =>
        tracker.phases.map((phase) =>
          phase ? lifecyclePhaseLabel(phase) : null,
        ),
    };
    return tracker;
  }

  // Emits the given phases through the reporter the handler passed in, then settles.
  function serviceEmitting(
    serviceMock: typeof workspaceUp,
    operation: "up" | "down",
    phases: WorkspacePhase[],
    settle: () => Promise<unknown>,
  ) {
    return async () => {
      const options = (serviceMock as unknown as Mock).mock.calls.at(
        -1,
      )?.[0] as { reporter?: WorkspaceReporter } | undefined;
      const reporter = options?.reporter;
      if (!reporter) {
        throw new Error("service was called without a progress reporter");
      }
      for (const phase of phases) {
        await Effect.runPromise(
          reporter.event({ operation, _tag: "PhaseStarted", phase }),
        );
      }
      return settle();
    };
  }

  function repos(): RepoInfo[] {
    return [
      {
        id: RegistrationId("r1"),
        project: "proj",
        repoPath,
        profileNames: [],
        worktrees: [
          {
            branch,
            path: "/repo/feat",
            isMainWorktree: false,
            changedFiles: 3,
            sync: { ahead: 1, behind: 0 },
          },
        ],
      },
    ];
  }

  function target(overrides: Record<string, unknown> = {}) {
    return {
      worktreePath: "/repo/feat",
      repoPath,
      project: "proj",
      branch,
      autoSwitch: false,
      ...overrides,
    };
  }

  test("up shows Preparing, and Starting tmux session only when attempted", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");

    const configured = trackLifecycle();
    (tuiRuntime.runPromise as Mock).mockImplementation(
      serviceEmitting(
        workspaceUp,
        "up",
        [{ _tag: "StartingTmuxSession" }],
        () =>
          Promise.resolve(
            makeWorkspaceUpResult({
              attempts: {
                tmux: {
                  attempted: true,
                  ok: true,
                  value: { _tag: "Created", sessionName: "wt-feat" },
                },
              },
            }),
          ),
      ),
    );

    await createStartWorkspace(
      makeDeps({ setLifecycle: configured.setLifecycle }),
    )(target());

    expect(configured.labels()).toEqual([
      "Preparing Workspace…",
      "Starting tmux session…",
      "Validating Workspace…",
      null,
    ]);

    const skipped = trackLifecycle();
    (tuiRuntime.runPromise as Mock).mockImplementation(
      serviceEmitting(workspaceUp, "up", [], () =>
        Promise.resolve(makeWorkspaceUpResult()),
      ),
    );

    await createStartWorkspace(
      makeDeps({ setLifecycle: skipped.setLifecycle }),
    )(target());

    expect(skipped.labels()).toEqual([
      "Preparing Workspace…",
      "Validating Workspace…",
      null,
    ]);
    expect(skipped.labels()).not.toContain("Starting tmux session…");
  });

  test("down shows Preparing, and Stopping tmux session only when a kill is attempted", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");

    const killed = trackLifecycle();
    (tuiRuntime.runPromise as Mock).mockImplementation(
      serviceEmitting(
        workspaceDown,
        "down",
        [{ _tag: "StoppingTmuxSession" }],
        () =>
          Promise.resolve({
            operation: "down",
            worktreePath: "/repo/feat",
            sessionName: "wt-feat",
            existed: true,
            status: "killed",
            attempts: {
              down: {
                attempted: false as const,
                reason: "down_not_configured",
              },
              kill: { attempted: true, ok: true, value: null },
            },
            warnings: [],
          }),
      ),
    );

    await createExecuteDown(makeDeps({ setLifecycle: killed.setLifecycle }))(
      "wt-feat",
      branch,
      "/repo/feat",
      repoPath,
      "proj",
    );

    expect(killed.labels()).toEqual([
      "Preparing Workspace…",
      "Stopping tmux session…",
      "Validating Workspace…",
      null,
    ]);

    const absent = trackLifecycle();
    (tuiRuntime.runPromise as Mock).mockImplementation(
      serviceEmitting(workspaceDown, "down", [], () =>
        Promise.resolve({
          operation: "down",
          worktreePath: "/repo/feat",
          sessionName: "wt-feat",
          existed: false,
          status: "absent",
          attempts: {
            down: { attempted: false as const, reason: "down_not_configured" },
            kill: { attempted: false, reason: "session_absent" },
          },
          warnings: [],
        }),
      ),
    );

    await createExecuteDown(makeDeps({ setLifecycle: absent.setLifecycle }))(
      "wt-feat",
      branch,
      "/repo/feat",
      repoPath,
      "proj",
    );

    expect(absent.labels()).toEqual([
      "Preparing Workspace…",
      "Validating Workspace…",
      null,
    ]);
    expect(absent.labels()).not.toContain("Stopping tmux session…");
  });

  test("a running up/down is inert, presented expanded without details, and validates on success and failure", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");

    const repoList = repos();
    const lifecycle: LifecycleState = new Map([
      [
        workspaceIdentityKey(repoPath, branch),
        {
          operation: "up",
          repoPath,
          project: "proj",
          branch,
          phase: { _tag: "StartingTmuxSession" },
        } satisfies LifecycleEntry,
      ],
    ]);
    const items = buildTreeItems({
      repos: repoList,
      expandedWorkspaceKeys: new Set([workspaceKey]),
      lifecycle,
      prData: new Map([
        [
          workspaceIdentityKey(repoPath, branch),
          prFacts({
            number: 7,
            title: "Add thing",
            state: "OPEN" as const,
            headRefName: branch,
            checks: [],
          }),
        ],
      ]),
      panes: new Map([
        [
          "feat",
          [
            {
              paneId: "%1",
              paneIndex: 0,
              command: "vim",
              window: "0",
              zoomed: false,
              active: true,
            },
          ],
        ],
      ]),
      jumpToPane: () => undefined,
    });
    expect(items.some((item) => item.type === "detail")).toBe(false);

    const rows = buildTreeRows({
      items,
      repos: repoList,
      expandedWorkspaceKeys: new Set([workspaceKey]),
      lifecycle,
      maxWidth: 80,
    });
    expect(rows.some((row) => row.kind === "worktree-stats")).toBe(false);
    expect(
      rows.filter((row) => row.kind === "lifecycle-progress"),
    ).toHaveLength(1);

    const inertDeps = makeDeps({
      treeItems: [{ type: "worktree", repoIndex: 0, worktreeIndex: 0 }],
      filteredRepos: repoList,
      selectedIndex: 0,
      sessions: [
        verifiedSession({
          mainRepoPath: "/repo",
          worktreePath: "/repo/feat",
          branch: "feat",
        }),
      ],
      lifecycle,
    });
    createHandleSpaceSwitch(inertDeps)();
    createHandleDownSelectedWorktree(inertDeps)();
    expect(inertDeps.showActionError).toHaveBeenCalledTimes(2);
    expect(inertDeps.setMode).not.toHaveBeenCalled();
    expect(workspaceUp).not.toHaveBeenCalled();

    const failedUp = trackLifecycle();
    (tuiRuntime.runPromise as Mock).mockRejectedValue(new Error("tmux boom"));
    await createStartWorkspace(
      makeDeps({ setLifecycle: failedUp.setLifecycle }),
    )(target());
    expect(failedUp.labels()).toContain("Validating Workspace…");

    const failedDown = trackLifecycle();
    (tuiRuntime.runPromise as Mock).mockRejectedValue(new Error("kill boom"));
    await createExecuteDown(
      makeDeps({ setLifecycle: failedDown.setLifecycle }),
    )("wt-feat", branch, "/repo/feat", repoPath, "proj");
    expect(failedDown.labels()).toContain("Validating Workspace…");
  });

  test("finishing up/down removes progress, restores prior expansion, and defers errors and the tmux switch", async () => {
    const { tuiRuntime } = await import("../../src/tui/runtime");

    const tracker = trackLifecycle();
    let lifecycleSizeAtSwitch = -1;
    const switchSession = vi.fn(async () => {
      lifecycleSizeAtSwitch = tracker.state.size;
      return false;
    });
    let releasePresentation!: () => void;
    const presentation = new Promise<void>((resolve) => {
      releasePresentation = resolve;
    });
    const waitForLifecyclePresentationCleanup = vi.fn(() => {
      expect(tracker.state.size).toBe(0);
      expect(
        deps.lifecycleClaims.active({
          repoPath,
          branch,
          worktreePath: "/repo/feat",
        }),
      ).toBeUndefined();
      return presentation;
    });
    const deps = makeDeps({
      setLifecycle: tracker.setLifecycle,
      waitForLifecyclePresentationCleanup,
      discoverClient: vi.fn().mockResolvedValue({
        type: "single",
        client: { tty: "/dev/pts/0", session: "other" },
      }),
      switchSession,
    });

    (tuiRuntime.runPromise as Mock).mockImplementation(
      serviceEmitting(
        workspaceUp,
        "up",
        [{ _tag: "StartingTmuxSession" }],
        () =>
          Promise.resolve(
            makeWorkspaceUpResult({
              sessionName: "wt-feat",
              attempts: {
                tmux: {
                  attempted: true,
                  ok: true,
                  value: { _tag: "Created", sessionName: "wt-feat" },
                },
              },
            }),
          ),
      ),
    );

    const started = createStartWorkspace(deps)(target({ autoSwitch: true }));
    await vi.waitFor(() => {
      expect(waitForLifecyclePresentationCleanup).toHaveBeenCalledWith(
        expect.objectContaining({
          repoPath,
          branch,
          worktreePath: "/repo/feat",
        }),
      );
    });
    expect(deps.discoverClient).not.toHaveBeenCalled();
    expect(switchSession).not.toHaveBeenCalled();
    releasePresentation();
    await started;

    expect(tracker.state.size).toBe(0);
    expect(tracker.phases[tracker.phases.length - 1]).toBeNull();

    expect(deps).not.toHaveProperty("setExpandedWorkspaceKeys");
    for (const stored of [
      new Set<WorkspaceIdentityKey>(),
      new Set([workspaceKey]),
    ]) {
      expect(
        isWorktreeEffectivelyExpanded({
          expandedWorkspaceKeys: stored,
          lifecycle: tracker.state,
          repoPath,
          branch,
        }),
      ).toBe(stored.has(workspaceKey));
    }

    const refreshOrder = vi.mocked(deps.refreshAll).mock
      .invocationCallOrder[0] as number;
    const switchOrder = switchSession.mock.invocationCallOrder[0] as number;
    const errorOrder = vi.mocked(deps.showActionError).mock
      .invocationCallOrder[0] as number;
    expect(refreshOrder).toBeLessThan(switchOrder);
    expect(lifecycleSizeAtSwitch).toBe(0);
    expect(errorOrder).toBeGreaterThan(switchOrder);
    expect(deps.showActionError).toHaveBeenCalledWith(
      expect.stringContaining("failed to switch client"),
    );

    // Same teardown for down, and no outcome noise on a clean stop.
    const downTracker = trackLifecycle();
    const downDeps = makeDeps({ setLifecycle: downTracker.setLifecycle });
    (tuiRuntime.runPromise as Mock).mockImplementation(
      serviceEmitting(
        workspaceDown,
        "down",
        [{ _tag: "StoppingTmuxSession" }],
        () =>
          Promise.resolve({
            operation: "down",
            worktreePath: "/repo/feat",
            sessionName: "wt-feat",
            existed: true,
            status: "killed",
            attempts: {
              down: {
                attempted: false as const,
                reason: "down_not_configured",
              },
              kill: { attempted: true, ok: true, value: null },
            },
            warnings: [],
          }),
      ),
    );

    await createExecuteDown(downDeps)(
      "wt-feat",
      branch,
      "/repo/feat",
      repoPath,
      "proj",
    );

    expect(downTracker.state.size).toBe(0);
    expect(downDeps.refreshAll).toHaveBeenCalled();
    expect(downDeps.showActionError).not.toHaveBeenCalled();
  });
});
