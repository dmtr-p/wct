// Lifecycle tests for `close`: "rendered progress rows" drive the real App
// through Ink's input pipeline; the rest drive `createExecuteClose` directly
// since a rendered frame can't observe a transition React coalesces.
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  RegistrationId,
  type WorkspaceIdentityKey,
} from "../../src/services/identities";
import type { WorkspaceCloseResult } from "../../src/services/workspace-service";
import type { SessionActionDeps } from "../../src/tui/hooks/useSessionActions";
import type {
  LifecycleEntry,
  LifecyclePhase,
  LifecycleState,
} from "../../src/tui/lifecycle";
import {
  createLifecycleClaims,
  lifecycleIdentityKey,
  lifecyclePhaseLabel,
  workspaceIdentityKey,
} from "../../src/tui/lifecycle";
import { isWorktreeEffectivelyExpanded } from "../../src/tui/tree-helpers";
import { Mode } from "../../src/tui/types";
import {
  emitWorkspacePhase,
  githubFixtures,
  lastWorkspaceCall,
  makeWorktree,
  registryItems,
  renderApp,
  resetHarnessFixtures,
  selectedLine,
  sendKeys,
  tick,
  triggerRefresh,
  workspaceCalls,
  worktreeFixtures,
} from "./app-harness";

const ENTER = "\r";
const ESCAPE = "\x1b";
const ARROW_DOWN = "\x1b[B";
const ARROW_RIGHT = "\x1b[C";

const REPO_PATH = "/repo";
const BRANCH = "feat";
const PROJECT = "proj";
const WORKTREE_PATH = "/repo/feat";
const WORKTREE_KEY = workspaceIdentityKey(REPO_PATH, BRANCH);

async function selectFeatureWorkspace(
  app: Awaited<ReturnType<typeof renderApp>>,
) {
  await vi.waitFor(() => {
    expect(app.lines().join("\n")).toContain("feature/x");
    expect(selectedLine(app.lines())).toContain("alpha");
  });
  await sendKeys(app.stdin, ARROW_DOWN);
  await vi.waitFor(() => expect(selectedLine(app.lines())).toContain("main"));
  await sendKeys(app.stdin, ARROW_DOWN);
  await vi.waitFor(() =>
    expect(selectedLine(app.lines())).toContain("feature/x"),
  );
}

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
      // React bails out on an identical state, so a repeat teardown records
      // no phase.
      if (next === tracker.state) return tracker.state;
      tracker.state = next;
      tracker.phases.push(tracker.entry()?.phase ?? null);
      return tracker.state;
    },
    entry: (): LifecycleEntry | undefined =>
      tracker.state.get(
        lifecycleIdentityKey({
          repoPath: REPO_PATH,
          branch: BRANCH,
          worktreePath: WORKTREE_PATH,
        }),
      ),
    labels: () =>
      tracker.phases.map((phase) =>
        phase ? lifecyclePhaseLabel(phase) : null,
      ),
  };
  return tracker;
}

function makeDeps(overrides: Partial<SessionActionDeps> = {}) {
  return {
    treeItems: [],
    filteredRepos: [],
    sessions: [],
    tmuxClient: null,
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
    refreshAll: vi.fn().mockResolvedValue([]),
    confirmDownReturnModeRef: { current: Mode.Navigate },
    confirmCloseReturnModeRef: { current: Mode.Navigate },
    ...overrides,
  } satisfies SessionActionDeps;
}

function makeCloseResult(
  overrides: Partial<WorkspaceCloseResult> = {},
): WorkspaceCloseResult {
  const worktreePath = overrides.worktreePath ?? WORKTREE_PATH;
  return {
    operation: "close",
    worktreePath,
    sessionName: "feat",
    existed: true,
    status: "removed",
    attempts: {
      down: { attempted: false as const, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
      remove: {
        attempted: true,
        ok: true,
        value: { _tag: "Removed", path: worktreePath },
      },
    },
    warnings: [],
    ...overrides,
  };
}

const blockedResult = (worktreePath = WORKTREE_PATH) =>
  makeCloseResult({
    worktreePath,
    status: "blocked_by_changes",
    attempts: {
      down: { attempted: false as const, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
      remove: {
        attempted: true,
        ok: true,
        value: { _tag: "BlockedByChanges", path: worktreePath },
      },
    },
  });

/**
 * Start a close and stop as soon as the service call is in flight, so the test
 * owns every phase event and the moment the call settles.
 */
async function startClose(
  deps: SessionActionDeps,
  force = false,
): Promise<{
  settled: Promise<void>;
  call: ReturnType<typeof lastWorkspaceCall>;
}> {
  const { createExecuteClose } =
    await import("../../src/tui/hooks/useSessionActions");
  const settled = createExecuteClose(deps)(
    "feat",
    BRANCH,
    WORKTREE_PATH,
    WORKTREE_KEY,
    REPO_PATH,
    PROJECT,
    force,
  );
  await tick(2);
  return { settled, call: lastWorkspaceCall("close") };
}

describe("TUI close lifecycle", () => {
  beforeEach(() => {
    resetHarnessFixtures();
  });

  describe("rendered progress rows", () => {
    let homeDir: string;
    let repoPath: string;

    beforeEach(() => {
      homeDir = realpathSync(
        mkdtempSync(join(tmpdir(), "wct-app-close-home-")),
      );
      repoPath = realpathSync(
        mkdtempSync(join(tmpdir(), "wct-app-close-repo-")),
      );
      mkdirSync(join(homeDir, ".wct"), { recursive: true });
      vi.stubEnv("HOME", homeDir);
      worktreeFixtures.byRepoPath.set(repoPath, [
        makeWorktree(repoPath, "main"),
        makeWorktree(repoPath, "feature/x"),
      ]);
      registryItems.items = [
        { id: RegistrationId("repo-1"), repo_path: repoPath, project: "alpha" },
      ];
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      rmSync(homeDir, { recursive: true, force: true });
      rmSync(repoPath, { recursive: true, force: true });
    });

    test.each([
      ["normal", false],
      ["force", true],
    ] as const)(
      "cancels the %s close confirmation through the App",
      async (_name, force) => {
        const { App } = await import("../../src/tui/App");
        const app = await renderApp(<App />);
        try {
          await selectFeatureWorkspace(app);
          await sendKeys(app.stdin, "c");
          expect(app.lines().join("\n")).toContain("Close worktree feature/x?");

          if (force) {
            await sendKeys(app.stdin, ENTER);
            await tick(4);
            lastWorkspaceCall("close").resolve(blockedResult());
            await tick(8);
            expect(app.lines().join("\n")).toContain(
              "feature/x has uncommitted changes",
            );
          }

          const callsBeforeCancel = workspaceCalls("close").length;
          await sendKeys(app.stdin, ESCAPE);
          // Ink waits 20ms before treating a lone ESC as an Escape key.
          await new Promise((resolve) => setTimeout(resolve, 30));
          await tick(8);
          const frame = app.lines().join("\n");
          expect(frame).not.toContain("Close worktree feature/x?");
          expect(frame).not.toContain("feature/x has uncommitted changes");
          expect(frame).not.toContain("Preparing Workspace…");
          expect(selectedLine(app.lines())).toContain("feature/x");
          expect(workspaceCalls("close")).toHaveLength(callsBeforeCancel);

          await sendKeys(app.stdin, "c");
          expect(app.lines().join("\n")).toContain("Close worktree feature/x?");
        } finally {
          app.unmount();
        }
      },
    );

    test("confirms distinct closes while an earlier close is still running", async () => {
      const main = makeWorktree(repoPath, "main");
      const first = makeWorktree(repoPath, "feature/x");
      const second = makeWorktree(repoPath, "feature/y");
      worktreeFixtures.byRepoPath.set(repoPath, [main, first, second]);

      const { App } = await import("../../src/tui/App");
      const app = await renderApp(<App />);
      try {
        await selectFeatureWorkspace(app);
        await sendKeys(app.stdin, "c");
        await sendKeys(app.stdin, ENTER);
        await vi.waitFor(() => expect(workspaceCalls("close")).toHaveLength(1));
        const firstClose = lastWorkspaceCall("close");
        expect(firstClose.options.path).toBe(first.path);

        await sendKeys(app.stdin, ARROW_DOWN);
        await vi.waitFor(() =>
          expect(selectedLine(app.lines())).toContain("feature/y"),
        );
        await sendKeys(app.stdin, "c");
        expect(app.lines().join("\n")).toContain("Close worktree feature/y?");
        await sendKeys(app.stdin, ENTER);
        await vi.waitFor(() => expect(workspaceCalls("close")).toHaveLength(2));
        const secondClose = lastWorkspaceCall("close");
        expect(secondClose.options.path).toBe(second.path);
        emitWorkspacePhase(secondClose, { _tag: "RemovingWorktree" });

        firstClose.resolve(blockedResult(first.path));
        await vi.waitFor(() => {
          const frame = app.lines().join("\n");
          expect(frame).toContain("Removing worktree…");
          expect(frame).toContain(
            "Worktree 'feature/x' has uncommitted changes",
          );
          expect(frame).not.toContain("feature/x has uncommitted changes");
        });

        worktreeFixtures.byRepoPath.set(repoPath, [main, first]);
        secondClose.resolve(makeCloseResult({ worktreePath: second.path }));
        await vi.waitFor(() =>
          expect(app.lines().join("\n")).not.toContain("feature/y"),
        );
      } finally {
        app.unmount();
      }
    });

    test("offers Force Close after a later close confirmation is cancelled", async () => {
      const first = makeWorktree(repoPath, "feature/x");
      const second = makeWorktree(repoPath, "feature/y");
      worktreeFixtures.byRepoPath.set(repoPath, [
        makeWorktree(repoPath, "main"),
        first,
        second,
      ]);

      const { App } = await import("../../src/tui/App");
      const app = await renderApp(<App />);
      try {
        await selectFeatureWorkspace(app);
        await sendKeys(app.stdin, "c");
        await sendKeys(app.stdin, ENTER);
        await vi.waitFor(() => expect(workspaceCalls("close")).toHaveLength(1));
        const firstClose = lastWorkspaceCall("close");

        await sendKeys(app.stdin, ARROW_DOWN);
        await vi.waitFor(() =>
          expect(selectedLine(app.lines())).toContain("feature/y"),
        );
        await sendKeys(app.stdin, "c");
        expect(app.lines().join("\n")).toContain("Close worktree feature/y?");
        await sendKeys(app.stdin, ESCAPE);
        await vi.waitFor(() =>
          expect(app.lines().join("\n")).not.toContain(
            "Close worktree feature/y?",
          ),
        );

        firstClose.resolve(blockedResult(first.path));
        await vi.waitFor(() =>
          expect(app.lines().join("\n")).toContain(
            "feature/x has uncommitted changes",
          ),
        );
        expect(workspaceCalls("close")).toHaveLength(1);
      } finally {
        app.unmount();
      }
    });

    test("moves the cursor to the branch row when a lifecycle suppresses the selected detail row", async () => {
      // A branch after feature/x, so the index the vanished detail row leaves
      // behind belongs to a different Workspace: a plain clamp would land there.
      worktreeFixtures.byRepoPath.set(repoPath, [
        makeWorktree(repoPath, "main"),
        makeWorktree(repoPath, "feature/x"),
        makeWorktree(repoPath, "feature/y"),
      ]);
      githubFixtures.prsByRepoPath.set(repoPath, [
        {
          number: 42,
          title: "Add x",
          state: "OPEN",
          headRefName: "feature/x",
          rollupState: null,
        },
      ]);

      const { App } = await import("../../src/tui/App");
      const app = await renderApp(<App />);
      await selectFeatureWorkspace(app);
      await sendKeys(app.stdin, "r");
      await tick(6);
      await sendKeys(app.stdin, ARROW_RIGHT);
      await tick(4);
      await sendKeys(app.stdin, ARROW_DOWN);
      await tick(2);
      expect(selectedLine(app.lines())).toContain("#42");

      await sendKeys(app.stdin, "c");
      await sendKeys(app.stdin, ENTER);
      await tick(8);

      const frame = app.lines();
      expect(frame.join("\n")).toContain("Preparing Workspace…");
      expect(frame.join("\n")).not.toContain("#42");
      expect(selectedLine(frame)).toContain("feature/x");
      expect(selectedLine(frame)).not.toContain("feature/y");

      app.unmount();
    });

    test("shows shutdown and down-script progress before worktree removal", async () => {
      const { App } = await import("../../src/tui/App");
      const app = await renderApp(<App />);
      await selectFeatureWorkspace(app);

      await sendKeys(app.stdin, "c");
      expect(app.lines().join("\n")).toContain("Close worktree feature/x?");
      await sendKeys(app.stdin, ENTER);
      await tick(8);

      expect(app.lines().join("\n")).toContain("Preparing Workspace…");
      const call = lastWorkspaceCall("close");
      expect(call.options.path).toBe(join(repoPath, "feature-x"));
      expect(call.options.cwd).toBe(repoPath);

      emitWorkspacePhase(call, { _tag: "StoppingTmuxSession" });
      await tick(3);
      expect(app.lines().join("\n")).toContain("Stopping tmux session…");

      emitWorkspacePhase(call, {
        _tag: "RunningDown",
        name: "Stop containers",
      });
      await tick(3);
      expect(app.lines().join("\n")).toContain("Down: Stop containers…");
      expect(app.lines().join("\n")).not.toContain("Stopping tmux session…");

      emitWorkspacePhase(call, { _tag: "RemovingWorktree" });
      await tick(3);
      const midFlight = app.lines().join("\n");
      expect(midFlight).toContain("Removing worktree…");
      expect(midFlight).not.toContain("Stopping tmux session…");
      expect(midFlight).not.toContain("Down: Stop containers…");
      expect(midFlight).toContain("feature/x");

      worktreeFixtures.byRepoPath.set(repoPath, [
        makeWorktree(repoPath, "main"),
      ]);
      call.resolve({
        operation: "close",
        worktreePath: join(repoPath, "feature-x"),
        sessionName: "feature-x",
        existed: true,
        status: "removed",
        attempts: {
          down: { attempted: false as const, reason: "down_not_configured" },
          kill: { attempted: true, ok: true, value: null },
          remove: {
            attempted: true,
            ok: true,
            value: { _tag: "Removed", path: join(repoPath, "feature-x") },
          },
        },
        warnings: [],
      });
      await tick(14);

      const after = app.lines().join("\n");
      expect(after).not.toContain("feature/x");
      expect(after).not.toContain("Removing worktree…");
      expect(after).not.toContain("Validating Workspace…");
      app.unmount();

      // No session to kill: no kill row is ever painted.
      worktreeFixtures.byRepoPath.set(repoPath, [
        makeWorktree(repoPath, "main"),
        makeWorktree(repoPath, "feature/x"),
      ]);
      const second = await renderApp(<App />);
      await selectFeatureWorkspace(second);
      await sendKeys(second.stdin, "c");
      await sendKeys(second.stdin, ENTER);
      await tick(8);
      expect(second.lines().join("\n")).toContain("Preparing Workspace…");

      const skipKill = lastWorkspaceCall("close");
      emitWorkspacePhase(skipKill, { _tag: "RemovingWorktree" });
      await tick(3);
      expect(second.lines().join("\n")).toContain("Removing worktree…");
      expect(second.output()).not.toContain("Stopping tmux session…");
      second.unmount();
    });

    test("presents forced expansion across a mid-operation poll and writes no stored preference", async () => {
      const { App } = await import("../../src/tui/App");
      const app = await renderApp(<App />);
      await selectFeatureWorkspace(app);

      const workspaceLine = () =>
        app.lines().find((line) => line.includes("feature/x")) ?? "";

      expect(workspaceLine()).not.toContain("▼");

      await sendKeys(app.stdin, "c");
      await sendKeys(app.stdin, ENTER);
      await tick(8);
      const call = lastWorkspaceCall("close");
      emitWorkspacePhase(call, { _tag: "RemovingWorktree" });
      await tick(3);
      expect(app.lines().join("\n")).toContain("Removing worktree…");
      expect(workspaceLine()).toContain("▼");

      // A registry poll mid-operation prunes the stored preference on every
      // `repos` change, but can't disturb this since nothing was ever stored.
      await triggerRefresh();
      await tick(6);
      expect(workspaceLine()).toContain("▼");
      expect(app.lines().join("\n")).toContain("Removing worktree…");

      call.reject(new Error("worktree busy"));
      await tick(14);
      expect(workspaceLine()).toContain("feature/x");
      expect(workspaceLine()).not.toContain("▼");
      expect(app.lines().join("\n")).not.toContain("Removing worktree…");
      app.unmount();
    });
  });

  test("validates after success, failure and a blocked removal, and only then drops the Workspace", async () => {
    // refreshAll's callback runs while the lifecycle entry is still present,
    // so it can capture phase/size mid-validation, before teardown.
    const removed = trackLifecycle();
    let phaseAtRefresh: string | null = null;
    let entriesAtRefresh = -1;
    const removedDeps = makeDeps({
      setLifecycle: removed.setLifecycle,
      refreshAll: vi.fn(async () => {
        const entry = removed.entry();
        phaseAtRefresh = entry ? lifecyclePhaseLabel(entry.phase) : null;
        entriesAtRefresh = removed.state.size;
        return [];
      }),
    });
    const success = await startClose(removedDeps);
    emitWorkspacePhase(success.call, { _tag: "RemovingWorktree" });
    success.call.resolve(makeCloseResult());
    await success.settled;

    expect(removed.labels()).toEqual([
      "Preparing Workspace…",
      "Removing worktree…",
      "Validating Workspace…",
      null,
    ]);
    expect(phaseAtRefresh).toBe("Validating Workspace…");
    expect(entriesAtRefresh).toBe(1);
    expect(removed.state.size).toBe(0);

    const failed = trackLifecycle();
    const failure = await startClose(
      makeDeps({ setLifecycle: failed.setLifecycle }),
    );
    failure.call.reject(new Error("worktree busy"));
    await failure.settled;
    expect(failed.labels()).toContain("Validating Workspace…");
    expect(failed.labels().at(-1)).toBeNull();

    const blocked = trackLifecycle();
    const blockedRun = await startClose(
      makeDeps({ setLifecycle: blocked.setLifecycle }),
    );
    blockedRun.call.resolve(blockedResult());
    await blockedRun.settled;
    expect(blocked.labels()).toContain("Validating Workspace…");
    expect(blocked.labels().at(-1)).toBeNull();
  });

  test("an unsuccessful close removes progress, restores expansion, and reports afterwards", async () => {
    const tracker = trackLifecycle();
    const deps = makeDeps({ setLifecycle: tracker.setLifecycle });
    const run = await startClose(deps);
    expect(tracker.state.size).toBe(1);
    // Snapshot the mid-flight lifecycle state before teardown clears it.
    const midFlight: LifecycleState = new Map(tracker.state);

    run.call.reject(new Error("worktree has untracked files"));
    await run.settled;

    expect(tracker.state.size).toBe(0);
    expect(tracker.labels().at(-1)).toBeNull();

    // Expansion is a presentation override, never a stored write: mid-flight
    // it's expanded regardless of the stored preference; once the entry is
    // gone, the preference alone decides.
    expect(deps).not.toHaveProperty("setExpandedWorkspaceKeys");
    for (const stored of [
      new Set<WorkspaceIdentityKey>(),
      new Set([WORKTREE_KEY]),
    ]) {
      const forThisPreference = (lifecycle: LifecycleState) =>
        isWorktreeEffectivelyExpanded({
          expandedWorkspaceKeys: stored,
          lifecycle,
          repoPath: REPO_PATH,
          branch: BRANCH,
          worktreePath: WORKTREE_PATH,
        });
      expect(forThisPreference(midFlight)).toBe(true);
      expect(forThisPreference(tracker.state)).toBe(stored.has(WORKTREE_KEY));
    }

    expect(deps.showActionError).toHaveBeenCalledWith(
      "worktree has untracked files",
    );
    const refreshOrder = vi.mocked(deps.refreshAll).mock
      .invocationCallOrder[0] as number;
    const errorOrder = vi.mocked(deps.showActionError).mock
      .invocationCallOrder[0] as number;
    expect(errorOrder).toBeGreaterThan(refreshOrder);
  });

  test("a blocked close hands over to the force confirmation with no lifecycle left behind", async () => {
    const tracker = trackLifecycle();
    let entriesAtConfirm = -1;
    const setMode = vi.fn((mode) => {
      if (mode.type === "ConfirmCloseForce") {
        entriesAtConfirm = tracker.state.size;
      }
    });
    const deps = makeDeps({ setLifecycle: tracker.setLifecycle, setMode });

    const run = await startClose(deps);
    emitWorkspacePhase(run.call, { _tag: "RemovingWorktree" });
    run.call.resolve(blockedResult());
    await run.settled;

    expect(setMode).toHaveBeenCalledWith(
      expect.objectContaining(
        Mode.ConfirmCloseForce(
          "feat",
          BRANCH,
          WORKTREE_PATH,
          WORKTREE_KEY,
          REPO_PATH,
          PROJECT,
        ),
      ),
    );
    expect(entriesAtConfirm).toBe(0);
    expect(tracker.state.size).toBe(0);
    const refreshOrder = vi.mocked(deps.refreshAll).mock
      .invocationCallOrder[0] as number;
    const confirmOrder = setMode.mock.invocationCallOrder.at(-1) as number;
    expect(confirmOrder).toBeGreaterThan(refreshOrder);

    // Confirming force starts a distinct new lifecycle presentation.
    const forced = trackLifecycle();
    const forcedDeps = makeDeps({ setLifecycle: forced.setLifecycle });
    const forcedRun = await startClose(forcedDeps, true);
    expect(forcedRun.call.options.force).toBe(true);
    expect(forcedRun.call.options.reporter).toBeDefined();
    expect(forced.labels()).toEqual(["Preparing Workspace…"]);
    forcedRun.call.resolve(makeCloseResult());
    await forcedRun.settled;
    expect(forced.state.size).toBe(0);
  });

  test("does not present the force confirmation over whatever the user moved on to", async () => {
    const tracker = trackLifecycle();
    const modeRef = { current: Mode.Navigate };
    const setMode = vi.fn((next: Mode) => {
      modeRef.current = next;
    });
    const deps = makeDeps({
      setLifecycle: tracker.setLifecycle,
      setMode,
      modeRef,
      // Simulates the user starting a search while slow validation runs.
      refreshAll: vi.fn(async () => {
        modeRef.current = Mode.Search;
        return [];
      }),
    });

    const run = await startClose(deps);
    run.call.resolve(blockedResult());
    await run.settled;

    expect(setMode).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "ConfirmCloseForce" }),
    );
    expect(modeRef.current).toEqual(Mode.Search);
    expect(deps.showActionError).toHaveBeenCalledWith(
      `Worktree '${BRANCH}' has uncommitted changes — press c to close it with force`,
    );
    expect(tracker.state.size).toBe(0);
  });
});
