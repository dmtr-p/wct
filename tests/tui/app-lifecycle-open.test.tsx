import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { RegistrationId } from "../../src/services/identities";
import { sessionIdentity } from "../../src/services/session-identity";
import { createTuiLifetime, runTuiInvocation } from "../../src/tui/lifetime";
import { verifiedSession } from "../helpers/session-projections";
import {
  emitWorkspacePhase,
  lastWorkspaceCall,
  makeWorktree,
  openBranchFromModal,
  registryItems,
  renderApp,
  resetHarnessFixtures,
  selectedLine,
  sendKeys,
  tmuxFixtures,
  triggerRefresh,
  workspaceCalls,
  worktreeFixtures,
} from "./app-harness";

async function waitForFrame(
  app: Awaited<ReturnType<typeof renderApp>>,
  assertion: (lines: string[]) => void,
): Promise<void> {
  await vi.waitFor(async () => {
    await app.instance.waitUntilRenderFlush();
    assertion(app.lines());
  });
}

async function waitForText(
  app: Awaited<ReturnType<typeof renderApp>>,
  text: string,
): Promise<void> {
  await waitForFrame(app, (lines) => expect(lines.join("\n")).toContain(text));
}

async function waitForWorkspaceCall(
  operation: Parameters<typeof lastWorkspaceCall>[0],
) {
  await vi.waitFor(() => expect(lastWorkspaceCall(operation)).toBeDefined());
  return lastWorkspaceCall(operation);
}

describe("TUI open lifecycle", () => {
  let homeDir: string;
  let repoPath: string;

  beforeEach(() => {
    homeDir = realpathSync(
      mkdtempSync(join(tmpdir(), "wct-app-lifecycle-home-")),
    );
    repoPath = realpathSync(
      mkdtempSync(join(tmpdir(), "wct-app-lifecycle-repo-")),
    );
    mkdirSync(join(homeDir, ".wct"), { recursive: true });
    vi.stubEnv("HOME", homeDir);
    resetHarnessFixtures();
    worktreeFixtures.byRepoPath.set(repoPath, [makeWorktree(repoPath, "main")]);
    registryItems.items = [
      { id: RegistrationId("repo-1"), repo_path: repoPath, project: "alpha" },
    ];
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(homeDir, { recursive: true, force: true });
    rmSync(repoPath, { recursive: true, force: true });
  });

  test("unmount during Open releases presentation handoff and drains", async () => {
    const { App } = await import("../../src/tui/App");
    const dispose = vi.fn(async () => {});
    const lifetime = createTuiLifetime(dispose);
    const app = await renderApp(<App lifetime={lifetime} />);
    await waitForText(app, "main");
    await openBranchFromModal(app.stdin, "feature/new");
    await waitForText(app, "Preparing Workspace…");
    const call = await waitForWorkspaceCall("open");
    app.unmount();
    expect(lifetime.closing).toBe(true);
    const done = lifetime.finalize();
    call.resolve({
      operation: "open",
      worktreePath: join(repoPath, "feature-new"),
      mainRepoPath: repoPath,
      branch: "feature/new",
      sessionName: "feature-new",
      projectName: "alpha",
      created: true,
      env: {},
      warnings: [],
      attempts: {
        worktree: { attempted: true, ok: true, value: {} },
        copy: { attempted: false, reason: "not_configured" },
        setup: { attempted: false, reason: "not_configured" },
        tmux: {
          attempted: true,
          ok: true,
          value: { _tag: "Created", sessionName: "feature-new" },
        },
      },
    });
    await done;
    expect(dispose).toHaveBeenCalledOnce();
    expect(tmuxFixtures.switchCalls).toEqual([]);
  });

  test.each([
    { key: "q", operation: "open" as const, blocked: false, phase: "active" },
    {
      key: "\x03",
      operation: "open" as const,
      blocked: false,
      phase: "active",
    },
    { key: "q", operation: "close" as const, blocked: false, phase: "active" },
    {
      key: "\x03",
      operation: "close" as const,
      blocked: false,
      phase: "active",
    },
    { key: "q", operation: "close" as const, blocked: true, phase: "active" },
    {
      key: "\x03",
      operation: "close" as const,
      blocked: true,
      phase: "active",
    },
    {
      key: "\x03",
      operation: "close" as const,
      blocked: true,
      phase: "dialog",
    },
    {
      key: "\x03",
      operation: "close" as const,
      blocked: true,
      phase: "unmount",
    },
  ])(
    "quit $key reports $operation outcome (blocked=$blocked, phase=$phase) after terminal cleanup",
    async ({ key, operation, blocked, phase }) => {
      if (operation === "close") {
        worktreeFixtures.byRepoPath.set(repoPath, [
          makeWorktree(repoPath, "main"),
          makeWorktree(repoPath, "feature/new"),
        ]);
      }
      const { App } = await import("../../src/tui/App");
      let app: Awaited<ReturnType<typeof renderApp>> | undefined;
      const events: string[] = [];
      const invocation = runTuiInvocation({
        start: async (lifetime) => {
          app = await renderApp(<App lifetime={lifetime} />);
          return app.instance;
        },
        cleanup: () => {
          app?.unmount();
          events.push("terminal restored");
        },
        dispose: async () => {
          events.push("disposed");
        },
        report: (message) => {
          events.push(message);
        },
      });
      await vi.waitFor(() => expect(app).toBeDefined());
      const view = app;
      if (!view) throw new Error("App did not render");
      await vi.waitFor(() => expect(view.lines().join("\n")).toContain("main"));
      if (operation === "open") {
        await openBranchFromModal(view.stdin, "feature/new");
      } else {
        await sendKeys(view.stdin, "\x1b[B");
        await sendKeys(view.stdin, "\x1b[B");
        await sendKeys(view.stdin, "c");
        await sendKeys(view.stdin, "\r");
      }
      const call = await waitForWorkspaceCall(operation);
      if (phase === "dialog") {
        call.resolve({ status: "blocked_by_changes", warnings: [] });
        await vi.waitFor(() =>
          expect(view.lines().join("\n")).toContain("Force Close Worktree"),
        );
        await sendKeys(view.stdin, key);
        await sendKeys(view.stdin, key);
      } else {
        if (phase === "unmount") view.unmount();
        else {
          await sendKeys(view.stdin, key);
          await sendKeys(view.stdin, key);
        }
        expect(events).toEqual([]);
        if (blocked)
          call.resolve({ status: "blocked_by_changes", warnings: [] });
        else call.reject(new Error("required down script failed"));
      }
      await invocation;
      if (operation === "close") {
        expect(
          worktreeFixtures.byRepoPath
            .get(repoPath)
            ?.some((tree) => tree.branch === "feature/new"),
        ).toBe(true);
      }
      expect(events[0]).toBe("terminal restored");
      expect(events[1]).toBe("disposed");
      expect(events.slice(2)).toHaveLength(1);
      expect(events.slice(2).join("\n")).toContain(
        blocked
          ? "was retained because it has uncommitted changes"
          : "required down script failed",
      );
    },
  );

  test("Escape cancels a visible Pending Open wait before a checkout exists", async () => {
    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    try {
      await waitForText(app, "main");
      await openBranchFromModal(app.stdin, "feature/waiting");
      const call = await waitForWorkspaceCall("open");
      emitWorkspacePhase(call, {
        _tag: "Waiting",
        mainRepoPath: repoPath,
        branch: "feature/waiting",
      });
      await waitForText(app, "(Esc cancels)");
      const signal = (
        call.options
          .reporter as import("../../src/services/workspace-service").WorkspaceReporter
      ).waitSignal;
      expect(signal?.aborted).toBe(false);
      await sendKeys(app.stdin, "?");
      await waitForText(app, "Shortcuts");
      await sendKeys(app.stdin, "\x1b");
      await waitForFrame(app, (lines) =>
        expect(lines.join("\n")).not.toContain("Shortcuts"),
      );
      expect(signal?.aborted).toBe(false);
      await sendKeys(app.stdin, "\x1b");
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      call.reject(new Error("Cancelled pending wait"));
      await waitForFrame(app, (lines) =>
        expect(lines.join("\n")).not.toContain(
          "Waiting for Workspace ownership",
        ),
      );
      expect(worktreeFixtures.byRepoPath.get(repoPath)).toHaveLength(1);
    } finally {
      app.unmount();
    }
  });

  test("shows an inert Pending Workspace reading 'Preparing Workspace…' before the worktree exists", async () => {
    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    await vi.waitFor(() => expect(app.lines().join("\n")).toContain("main"));
    expect(app.lines().join("\n")).not.toContain("feature/new");

    await openBranchFromModal(app.stdin, "feature/new");
    await waitForText(app, "Preparing Workspace…");

    const frame = app.lines();
    const text = frame.join("\n");
    expect(worktreeFixtures.byRepoPath.get(repoPath)).toHaveLength(1);
    expect(text).toContain("feature/new");
    expect(text).toContain("Preparing Workspace…");

    // Placed directly beneath the repository's last worktree row block.
    const repoRow = frame.findIndex((line) => line.includes("alpha"));
    const mainRow = frame.findIndex((line) => line.includes("main"));
    const pendingRow = frame.findIndex((line) => line.includes("feature/new"));
    const progressRow = frame.findIndex((line) =>
      line.includes("Preparing Workspace…"),
    );
    expect(repoRow).toBeLessThan(mainRow);
    expect(mainRow).toBeLessThan(pendingRow);
    expect(progressRow).toBe(pendingRow + 1);

    const call = await waitForWorkspaceCall("open");
    expect(call.options.branch).toBe("feature/new");
    expect(call.options.cwd).toBe(repoPath);
    emitWorkspacePhase(call, { _tag: "CreatingWorktree" });
    await waitForText(app, "Creating worktree…");
    expect(app.lines().join("\n")).toContain("Creating worktree…");
    expect(app.lines().join("\n")).not.toContain("Preparing Workspace…");

    app.unmount();
  });

  test("removes the Pending Workspace when validation finds no managed worktree", async () => {
    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    await vi.waitFor(() => expect(app.lines().join("\n")).toContain("main"));

    await openBranchFromModal(app.stdin, "feature/new");
    await vi.waitFor(() =>
      expect(app.lines().join("\n")).toContain("Preparing Workspace…"),
    );

    // Fails before git creates anything, so validation's refresh finds the
    // repository exactly as it was.
    const call = await waitForWorkspaceCall("open");
    call.reject(new Error("worktree add failed"));
    await waitForText(app, "worktree add failed");

    const text = app.lines().join("\n");
    expect(text).not.toContain("feature/new");
    expect(text).not.toContain("Preparing Workspace…");
    expect(text).not.toContain("Validating Workspace…");
    expect(text).toContain("worktree add failed");
    expect(text).toContain("main");

    app.unmount();
  });

  test("sorts pending and existing checkouts together as Git discovers them out of order", async () => {
    const main = makeWorktree(repoPath, "main");
    const existing = makeWorktree(repoPath, "feature/existing");
    const earlier = makeWorktree(repoPath, "feature/alpha");
    const later = makeWorktree(repoPath, "feature/zulu");
    worktreeFixtures.byRepoPath.set(repoPath, [main, existing]);

    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    const checkoutOrder = () =>
      app
        .lines()
        .flatMap(
          (line) => line.match(/feature\/(?:alpha|existing|zulu)/g) ?? [],
        );
    const expectedOrder = [earlier.branch, existing.branch, later.branch];
    try {
      await waitForText(app, "feature/existing");
      await openBranchFromModal(app.stdin, earlier.branch);
      const earlierCall = await waitForWorkspaceCall("open");
      await openBranchFromModal(app.stdin, later.branch);
      await vi.waitFor(() => expect(workspaceCalls("open")).toHaveLength(2));
      const laterCall = lastWorkspaceCall("open");
      await waitForFrame(app, () =>
        expect(checkoutOrder()).toEqual(expectedOrder),
      );

      worktreeFixtures.byRepoPath.set(repoPath, [main, later, existing]);
      await triggerRefresh();
      await app.instance.waitUntilRenderFlush();
      expect(checkoutOrder()).toEqual(expectedOrder);

      worktreeFixtures.byRepoPath.set(repoPath, [
        main,
        later,
        existing,
        earlier,
      ]);
      earlierCall.reject(new Error("earlier setup failed"));
      await waitForText(app, "earlier setup failed");
      laterCall.reject(new Error("later setup failed"));
      await waitForText(app, "later setup failed");
      expect(checkoutOrder()).toEqual(expectedOrder);
    } finally {
      app.unmount();
    }
  });

  test("replaces the Pending Workspace with the discovered Workspace when a later phase failed", async () => {
    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    await waitForText(app, "main");

    await openBranchFromModal(app.stdin, "feature/new");
    await waitForText(app, "Preparing Workspace…");

    const call = await waitForWorkspaceCall("open");
    emitWorkspacePhase(call, { _tag: "CreatingWorktree" });
    await waitForText(app, "Creating worktree…");
    expect(app.lines().join("\n")).toContain("Creating worktree…");

    // The worktree was created; a later phase then failed fatally.
    worktreeFixtures.byRepoPath.set(repoPath, [
      makeWorktree(repoPath, "main"),
      makeWorktree(repoPath, "feature/new"),
    ]);
    call.reject(new Error("setup command failed"));
    await waitForText(app, "setup command failed");

    const text = app.lines().join("\n");
    expect(text).toContain("feature/new");
    expect(text).not.toContain("Creating worktree…");
    expect(text).not.toContain("Validating Workspace…");
    expect(text).toContain("setup command failed");

    // The discovered Workspace, not the inert Pending Workspace: the cursor
    // can reach it.
    await sendKeys(app.stdin, "\x1b[B");
    await sendKeys(app.stdin, "\x1b[B");
    expect(selectedLine(app.lines())).toContain("feature/new");
    expect(selectedLine(app.lines())).toContain("▼");

    app.unmount();
  });

  test("leaves the discovered Workspace expanded after a successful open", async () => {
    const otherRepoPath = join(repoPath, "other");
    mkdirSync(otherRepoPath, { recursive: true });
    registryItems.items.push({
      id: RegistrationId("repo-2"),
      repo_path: otherRepoPath,
      project: "alpha",
    });
    worktreeFixtures.byRepoPath.set(otherRepoPath, [
      makeWorktree(otherRepoPath, "feature/new"),
    ]);
    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    await waitForText(app, "main");

    // `main` is collapsed, so expansion isn't simply on for every row.
    expect(app.lines().find((line) => line.includes("main"))).not.toContain(
      "▼",
    );

    await openBranchFromModal(app.stdin, "feature/new");
    await waitForText(app, "Preparing Workspace…");
    expect(app.lines().join("\n")).toContain("Preparing Workspace…");

    const call = await waitForWorkspaceCall("open");
    worktreeFixtures.byRepoPath.set(repoPath, [
      makeWorktree(repoPath, "main"),
      makeWorktree(repoPath, "feature/new"),
    ]);
    call.resolve({
      operation: "open",
      worktreePath: join(repoPath, "feature-new"),
      mainRepoPath: repoPath,
      branch: "feature/new",
      sessionName: "feature-new",
      projectName: "alpha",
      created: true,
      env: {},
      warnings: [],
      attempts: {
        worktree: { attempted: true, ok: true, value: {} },
        copy: { attempted: false, reason: "not_configured" },
        setup: { attempted: false, reason: "not_configured" },
        tmux: { attempted: false, reason: "not_configured" },
      },
    });
    await waitForFrame(app, (lines) => {
      expect(lines.find((line) => line.includes("feature/new"))).toContain("▼");
      expect(lines.join("\n")).not.toContain("Preparing Workspace…");
      expect(lines.join("\n")).not.toContain("Validating Workspace…");
    });

    const frame = app.lines();
    const text = frame.join("\n");
    expect(text).not.toContain("Preparing Workspace…");
    expect(text).not.toContain("Validating Workspace…");
    expect(frame.find((line) => line.includes("feature/new"))).toContain("▼");
    expect(frame.find((line) => line.includes("main"))).not.toContain("▼");
    const matchingBranches = frame.filter((line) =>
      line.includes("feature/new"),
    );
    expect(matchingBranches).toHaveLength(2);
    expect(matchingBranches[0]).toContain("▼");
    expect(matchingBranches[1]).not.toContain("▼");

    await sendKeys(app.stdin, "\x1b[B");
    await sendKeys(app.stdin, "\x1b[B");
    await sendKeys(app.stdin, "\x1b[D");
    expect(selectedLine(app.lines())).toContain("feature/new");
    expect(selectedLine(app.lines())).not.toContain("▼");
    await triggerRefresh();
    expect(selectedLine(app.lines())).not.toContain("▼");

    app.unmount();
  });

  test("cleans up rendered progress before automatically switching the tmux client", async () => {
    tmuxFixtures.clients = [{ tty: "/dev/pts/1", session: "outside" }];
    tmuxFixtures.sessions = [{ name: "outside", attached: true, windows: 1 }];

    const { App } = await import("../../src/tui/App");
    const app = await renderApp(<App />);
    await waitForText(app, "main");

    let frameAtSwitch = "";
    tmuxFixtures.onSwitch = () => {
      frameAtSwitch = app.lines().join("\n");
    };

    await openBranchFromModal(app.stdin, "feature/new");
    await waitForText(app, "Preparing Workspace…");
    expect(app.lines().join("\n")).toContain("Preparing Workspace…");

    const call = await waitForWorkspaceCall("open");
    worktreeFixtures.byRepoPath.set(repoPath, [
      makeWorktree(repoPath, "main"),
      makeWorktree(repoPath, "feature/new"),
    ]);
    tmuxFixtures.sessions?.push({
      ...verifiedSession({
        mainRepoPath: repoPath,
        worktreePath: join(repoPath, "feature-new"),
        branch: "feature/new",
      }),
      id: "$2",
    });
    call.resolve({
      operation: "open",
      worktreePath: join(repoPath, "feature-new"),
      mainRepoPath: repoPath,
      branch: "feature/new",
      sessionName: "feature-new",
      projectName: "alpha",
      created: true,
      env: {},
      warnings: [],
      attempts: {
        worktree: { attempted: true, ok: true, value: {} },
        copy: { attempted: false, reason: "not_configured" },
        setup: { attempted: false, reason: "not_configured" },
        tmux: {
          attempted: true,
          ok: true,
          value: { _tag: "Created", sessionName: "feature-new" },
        },
      },
    });
    await vi.waitFor(() =>
      expect(tmuxFixtures.switchCalls).toEqual([
        { clientTty: "/dev/pts/1", target: "$2" },
      ]),
    );
    expect(frameAtSwitch).toContain("feature/new");
    expect(frameAtSwitch).not.toContain("Preparing Workspace…");
    expect(frameAtSwitch).not.toContain("Validating Workspace…");
    expect(app.lines().find((line) => line.includes("feature/new"))).toContain(
      "▼",
    );

    app.unmount();
  });

  test.each([false, true])(
    "Start and Open clean up only their own rendered progress (switch fails: %s)",
    async (switchFails) => {
      const otherRepoPath = join(repoPath, "other");
      mkdirSync(otherRepoPath);
      registryItems.items.push({
        id: RegistrationId("repo-2"),
        repo_path: otherRepoPath,
        project: "beta",
      });
      worktreeFixtures.byRepoPath.set(otherRepoPath, [
        makeWorktree(otherRepoPath, "main"),
      ]);
      tmuxFixtures.clients = [{ tty: "/dev/pts/1", session: "outside" }];
      tmuxFixtures.sessions = [{ name: "outside", attached: true, windows: 1 }];

      const { App } = await import("../../src/tui/App");
      const app = await renderApp(<App />, 32, 100, {
        debug: false,
        maxFps: 1,
      });
      try {
        await waitForText(app, "main");
        const framesAtSwitch: string[] = [];
        tmuxFixtures.onSwitch = () => {
          framesAtSwitch.push(app.lines().join("\n"));
          if (switchFails) throw new Error("switch failed");
        };

        await sendKeys(app.stdin, "\x1b[B");
        await app.instance.waitUntilRenderFlush();
        expect(selectedLine(app.lines())).toContain("main");
        await sendKeys(app.stdin, " ");
        const start = await waitForWorkspaceCall("up");
        expect(start.options.path).toBe(join(repoPath, "main"));

        await sendKeys(app.stdin, "\x1b[B");
        await app.instance.waitUntilRenderFlush();
        expect(selectedLine(app.lines())).toContain("beta");
        await openBranchFromModal(app.stdin, "main");
        await waitForFrame(app, (lines) =>
          expect(
            lines.filter((line) => line.includes("Preparing Workspace…")),
          ).toHaveLength(2),
        );
        const open = await waitForWorkspaceCall("open");
        expect(open.options.cwd).toBe(otherRepoPath);
        expect(
          app.lines().filter((line) => line.includes("Preparing Workspace…")),
        ).toHaveLength(2);

        const startTarget = {
          mainRepoPath: repoPath,
          worktreePath: join(repoPath, "main"),
          branch: "main",
        };
        tmuxFixtures.sessions?.push({
          ...verifiedSession(startTarget),
          name: "alpha-main",
          id: "$2",
          ownership: { ...startTarget, identity: sessionIdentity(startTarget) },
        });
        start.resolve({
          operation: "up",
          worktreePath: join(repoPath, "main"),
          mainRepoPath: repoPath,
          branch: "main",
          sessionName: "alpha-main",
          projectName: "alpha",
          env: {},
          warnings: [],
          attempts: {
            tmux: {
              attempted: true,
              ok: true,
              value: { _tag: "Created", sessionName: "alpha-main" },
            },
          },
        });
        await vi.waitFor(() =>
          expect(tmuxFixtures.switchCalls).toEqual([
            { clientTty: "/dev/pts/1", target: "$2" },
          ]),
        );
        expect(
          framesAtSwitch[0]
            ?.split("\n")
            .filter((line) => line.includes("Preparing Workspace…")),
        ).toHaveLength(1);
        expect(framesAtSwitch[0]).not.toContain("Validating Workspace…");
        await app.instance.waitUntilRenderFlush();
        if (switchFails) await waitForText(app, "failed to switch client");

        const openTarget = {
          mainRepoPath: otherRepoPath,
          worktreePath: join(otherRepoPath, "main"),
          branch: "main",
        };
        tmuxFixtures.sessions?.push({
          ...verifiedSession(openTarget),
          name: "beta-main",
          id: "$3",
          ownership: { ...openTarget, identity: sessionIdentity(openTarget) },
        });
        open.resolve({
          operation: "open",
          worktreePath: join(otherRepoPath, "main"),
          mainRepoPath: otherRepoPath,
          branch: "main",
          sessionName: "beta-main",
          projectName: "beta",
          created: false,
          env: {},
          warnings: [],
          attempts: {
            worktree: { attempted: true, ok: true, value: {} },
            copy: { attempted: false, reason: "not_configured" },
            setup: { attempted: false, reason: "not_configured" },
            tmux: {
              attempted: true,
              ok: true,
              value: { _tag: "AlreadyExists", sessionName: "beta-main" },
            },
          },
        });
        await vi.waitFor(() =>
          expect(tmuxFixtures.switchCalls.at(-1)).toEqual({
            clientTty: "/dev/pts/1",
            target: "$3",
          }),
        );
        expect(framesAtSwitch).toHaveLength(2);
        expect(framesAtSwitch[1]).not.toContain("Preparing Workspace…");
        expect(framesAtSwitch[1]).not.toContain("Validating Workspace…");
        await app.instance.waitUntilRenderFlush();
        expect(app.lines().join("\n")).not.toContain("Preparing Workspace…");
        expect(app.lines().join("\n")).not.toContain("Validating Workspace…");
        if (switchFails)
          await waitForText(
            app,
            "Opened session 'beta-main', but failed to switch client",
          );
      } finally {
        app.unmount();
      }
    },
  );
});
