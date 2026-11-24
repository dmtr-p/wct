import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type {
  AgentObservation,
  AgentState,
} from "../../src/services/agent-model";
import type { AgentSnapshot } from "../../src/services/agent-service";
import { RegistrationId } from "../../src/services/identities";
import { workspaceSessionName } from "../../src/services/session-identity";
import type { TmuxPaneInfo } from "../../src/services/tmux";
import type { WorkspaceCloseResult } from "../../src/services/workspace-service";
import { buildAgentList as buildProjectedAgentList } from "../../src/tui/agent-view";
import type { WorkspaceAgentSnapshot } from "../../src/tui/hooks/useAgents";
import type { RepoInfo } from "../../src/tui/hooks/useRegistry";
import {
  type LifecycleEntry,
  workspaceIdentityKey,
} from "../../src/tui/lifecycle";
import { createTuiLifetime } from "../../src/tui/lifetime";
import { Mode } from "../../src/tui/types";
import { projectFixtureSessions } from "../helpers/session-projections";
import {
  emitWorkspacePhase,
  lastWorkspaceCall,
  makeWorktree,
  registryItems,
  renderApp,
  resetHarnessFixtures,
  selectedLine,
  sendKeys,
  sgrPress,
  tick,
  tmuxFixtures,
  triggerRefresh,
  workspaceCalls,
  worktreeFixtures,
} from "./app-harness";

const fixtures = vi.hoisted((): { snapshot: WorkspaceAgentSnapshot } => ({
  snapshot: {
    observations: new Map(),
    memberships: new Map(),
    summaries: new Map(),
  },
}));

vi.mock("../../src/tui/hooks/useAgents", () => ({
  useAgents: (repos: readonly RepoInfo[]) => ({
    ...fixtures.snapshot,
    memberships: projectFixtureSessions(repos, fixtures.snapshot.memberships),
  }),
  verifyAgentGeneration: vi.fn(
    async (_repos: unknown, paneId: string, generation: string) =>
      fixtures.snapshot.observations.get(paneId)?.generation === generation,
  ),
}));

const { App } = await import("../../src/tui/App");

function buildAgentList(
  repos: readonly RepoInfo[],
  snapshot: AgentSnapshot,
  panes: ReadonlyMap<string, readonly TmuxPaneInfo[]>,
) {
  return buildProjectedAgentList(
    repos,
    {
      ...snapshot,
      memberships: projectFixtureSessions(repos, snapshot.memberships),
    },
    projectFixtureSessions(repos, panes),
  );
}

function observation(
  pane: string,
  state: AgentState = "working",
): AgentObservation {
  return {
    agent: pane === "%2" ? "codex" : "claude",
    generation: `generation-${pane}`,
    state,
    freshness: "fresh",
    reason: "test",
    observedAt: 0,
  };
}

function pane(paneId: string, title: string): TmuxPaneInfo {
  return {
    paneId,
    paneIndex: Number(paneId.slice(1)),
    command: paneId === "%2" ? "codex" : "claude",
    window: "agent-window",
    title,
    zoomed: false,
    active: true,
  };
}

function closeResult(
  path: string,
  status: WorkspaceCloseResult["status"] = "removed",
): WorkspaceCloseResult {
  return {
    operation: "close",
    worktreePath: path,
    sessionName: path.split("/").at(-1) ?? "",
    existed: true,
    status,
    attempts: {
      down: { attempted: false, reason: "down_not_configured" },
      kill: { attempted: true, ok: true, value: null },
      remove: {
        attempted: true,
        ok: true,
        value: {
          _tag: status === "removed" ? "Removed" : "BlockedByChanges",
          path,
        },
      },
    },
    warnings: [],
  };
}

describe("App agents view", () => {
  let root: string;

  beforeEach(() => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "wct-agents-view-")));
    mkdirSync(join(root, ".wct"));
    vi.stubEnv("HOME", root);
    resetHarnessFixtures();
    registryItems.items = ["alpha", "beta", "empty"].map((project) => {
      const repoPath = join(root, project);
      const worktree = makeWorktree(repoPath, `${project}-branch`);
      mkdirSync(worktree.path, { recursive: true });
      worktreeFixtures.byRepoPath.set(repoPath, [worktree]);
      return { id: RegistrationId(project), repo_path: repoPath, project };
    });
    tmuxFixtures.clients = [{ tty: "/dev/tty-test", session: "sidebar" }];
    tmuxFixtures.sessions = ["alpha-branch", "beta-branch"].map((name) => ({
      name,
      attached: false,
      windows: 1,
    }));
    tmuxFixtures.panes.set("alpha-branch", [
      pane("%1", "Add agents view toggle | wct"),
      pane("%2", "Fix navigation"),
    ]);
    tmuxFixtures.panes.set("beta-branch", [pane("%3", "Review changes")]);
    fixtures.snapshot = {
      observations: new Map([
        ["%1", observation("%1")],
        ["%2", observation("%2", "blocked")],
        ["%3", observation("%3", "idle")],
      ]),
      memberships: new Map([
        ["alpha-branch", new Set(["%1", "%2"])],
        ["beta-branch", new Set(["%3"])],
      ]),
      summaries: new Map(),
    };
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  test("shows checkout paths for detached agents with matching folder names", async () => {
    const { AgentsView } = await import("../../src/tui/components/AgentsView");
    const repoPath = join(root, "alpha");
    const worktreePaths = ["/work/first/scratch", "/work/second/scratch"];
    const sessionNames = worktreePaths.map((worktreePath) =>
      workspaceSessionName({
        mainRepoPath: repoPath,
        worktreePath,
        branch: "",
      }),
    );
    const [firstSession, secondSession] = sessionNames;
    if (!firstSession || !secondSession) throw new Error("Missing sessions");
    const repos: RepoInfo[] = [
      {
        id: RegistrationId("alpha"),
        project: "alpha",
        repoPath,
        profileNames: [],
        worktrees: worktreePaths.map((path) => ({
          path,
          branch: "(detached)",
          isMainWorktree: false,
          changedFiles: 0,
          sync: null,
        })),
      },
    ];
    const app = await renderApp(
      <AgentsView
        repos={repos}
        detachedPaths={new Set(worktreePaths)}
        agents={{
          ...fixtures.snapshot,
          memberships: new Map([
            [firstSession, new Set(["%2"])],
            [secondSession, new Set(["%3"])],
          ]),
        }}
        panes={
          new Map([
            [firstSession, [pane("%2", "Fix navigation")]],
            [secondSession, [pane("%3", "Review changes")]],
          ])
        }
        viewportRows={8}
        maxWidth={80}
        isActive={false}
        onJump={() => {}}
        onClose={() => {}}
        onKill={() => {}}
      />,
    );
    try {
      await vi.waitFor(() => {
        const frame = app.lines().join("\n");
        expect(frame).toContain(
          "/work/first/scratch (detached) · Fix navigation",
        );
        expect(frame).toContain(
          "/work/second/scratch (detached) · Review changes",
        );
      });
    } finally {
      app.unmount();
    }
  });

  test("waits filling the Agents viewport block hidden-agent actions but retain Escape cancellation", async () => {
    const { AgentsView } = await import("../../src/tui/components/AgentsView");
    const repoPath = join(root, "alpha");
    const repos: RepoInfo[] = [
      {
        id: RegistrationId("alpha"),
        project: "alpha",
        repoPath,
        profileNames: [],
        worktrees: [
          {
            ...makeWorktree(repoPath, "alpha-branch"),
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const lifecycle = new Map<
      ReturnType<typeof workspaceIdentityKey>,
      LifecycleEntry
    >();
    for (let i = 0; i < 6; i++) {
      const branch = `waiting-${i}`;
      lifecycle.set(workspaceIdentityKey(repoPath, branch), {
        repoPath,
        project: "alpha",
        branch,
        operation: "open",
        phase: { _tag: "Waiting", mainRepoPath: repoPath, branch },
      });
    }
    const onJump = vi.fn();
    const onKill = vi.fn();
    const onClose = vi.fn();
    const onCancelWait = vi.fn();
    const props = {
      repos,
      detachedPaths: new Set<string>(),
      agents: {
        ...fixtures.snapshot,
        memberships: projectFixtureSessions(
          repos,
          fixtures.snapshot.memberships,
        ),
      },
      panes: projectFixtureSessions(repos, tmuxFixtures.panes),
      viewportRows: 6,
      maxWidth: 60,
      isActive: true,
      onJump,
      onKill,
      onClose,
      onCancelWait,
    };
    const app = await renderApp(
      <AgentsView {...props} lifecycle={lifecycle} />,
      10,
      60,
    );
    try {
      await tick(30);
      expect(app.lines().join("\n")).toContain("waiting-0");
      expect(app.lines().join("\n")).not.toContain("Add agents view toggle");
      for (const key of ["\r", " ", "x", "c"]) await sendKeys(app.stdin, key);
      expect(onJump).not.toHaveBeenCalled();
      expect(onKill).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      await sendKeys(app.stdin, "\x1b");
      await vi.waitFor(() =>
        expect(onCancelWait).toHaveBeenCalledWith(
          expect.objectContaining({ repoPath, branch: "waiting-0" }),
        ),
      );

      app.instance.rerender(<AgentsView {...props} />);
      await tick(30);
      expect(app.lines().join("\n")).toContain("Add agents view toggle");
      await sendKeys(app.stdin, "\r");
      await vi.waitFor(() => expect(onJump).toHaveBeenCalledTimes(1));
    } finally {
      app.unmount();
    }
  });

  test("waiting rows cannot hide an active confirmation in a small Agents viewport", async () => {
    const { AgentsView } = await import("../../src/tui/components/AgentsView");
    const repoPath = join(root, "alpha");
    const repos: RepoInfo[] = [
      {
        id: RegistrationId("alpha"),
        project: "alpha",
        repoPath,
        profileNames: [],
        worktrees: [
          {
            ...makeWorktree(repoPath, "alpha-branch"),
            isMainWorktree: false,
            changedFiles: 0,
            sync: null,
          },
        ],
      },
    ];
    const list = buildAgentList(repos, fixtures.snapshot, tmuxFixtures.panes);
    const item = list.items[0];
    if (!item) throw new Error("Missing fixture agent");
    const lifecycle = new Map<
      ReturnType<typeof workspaceIdentityKey>,
      LifecycleEntry
    >();
    for (let i = 0; i < 12; i++) {
      const branch = `waiting-${i}`;
      lifecycle.set(workspaceIdentityKey(repoPath, branch), {
        repoPath,
        project: "alpha",
        branch,
        operation: "open",
        phase: { _tag: "Waiting", mainRepoPath: repoPath, branch },
      });
    }
    const confirmationMode = Mode.ConfirmAgentKill(
      item.id,
      item.paneId,
      item.observation.generation,
      "fixture agent",
    );
    if (confirmationMode.type !== "ConfirmAgentKill")
      throw new Error("Unexpected confirmation mode");
    const app = await renderApp(
      <AgentsView
        repos={repos}
        detachedPaths={new Set()}
        agents={fixtures.snapshot}
        panes={tmuxFixtures.panes}
        lifecycle={lifecycle}
        viewportRows={6}
        maxWidth={60}
        isActive={false}
        onJump={() => {}}
        onClose={() => {}}
        onKill={() => {}}
        confirmation={{
          itemId: item.id,
          mode: confirmationMode,
          width: 60,
          onConfirm: () => {},
          onCancel: () => {},
        }}
      />,
      10,
      60,
    );
    try {
      await tick(30);
      expect(app.lines().join("\n")).toContain("Kill Pane");
      expect(app.lines().join("\n")).toContain("enter:confirm");
      expect(app.lines().join("\n")).toContain("esc:cancel");
    } finally {
      app.unmount();
    }
  });

  test("toggles views, groups agents, and switches the selected pane without worktree actions", async () => {
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "\x1b[B");
      const worktreeSelection = selectedLine(app.lines());
      const header = app.lines()[0] ?? "";
      expect(header.indexOf("[Agents]")).toBeLessThan(header.indexOf("[+Add]"));
      await sendKeys(app.stdin, "g");
      expect(app.lines()[0]).toContain("[Worktrees]");
      expect(selectedLine(app.lines())).toContain(
        "alpha-branch · Add agents view toggle | wct",
      );
      expect(app.lines().join("\n")).not.toContain("%1");
      expect(app.lines().join("\n")).toContain("working · claude");
      expect(app.lines().join("\n")).toContain("blocked · codex");
      expect(app.lines().join("\n")).toContain("idle · claude");
      expect(app.lines().join("\n")).not.toContain("empty");
      await sendKeys(app.stdin, "\r");
      await sendKeys(app.stdin, "\x1b[B");
      await sendKeys(app.stdin, " ");
      expect(tmuxFixtures.switchCalls.map((call) => call.target)).toEqual([
        "%1",
        "%2",
      ]);
      for (const key of ["d", "u", "o", "\x7f"]) await sendKeys(app.stdin, key);
      expect(workspaceCalls()).toHaveLength(0);
      expect(app.lines().join("\n")).not.toContain("Confirm");
      await sendKeys(app.stdin, "g");
      expect(selectedLine(app.lines())).toBe(worktreeSelection);
    } finally {
      app.unmount();
    }
  });

  test.each(["keyboard", "mouse"] as const)(
    "%s close confirmation targets the selected agent's Workspace and preserves the Worktrees selection",
    async (input) => {
      const app = await renderApp(<App />, 14, 50);
      const act = async (label: string, key: string) => {
        if (input === "keyboard") {
          await sendKeys(app.stdin, key);
          if (key === "\x1b") await tick(30);
        } else {
          const row = app.lines().findIndex((line) => line.includes(label));
          expect(row).toBeGreaterThanOrEqual(0);
          await sendKeys(
            app.stdin,
            sgrPress((app.lines()[row] ?? "").indexOf(label) + 1, row + 1),
          );
        }
      };
      try {
        await tick(20);
        await sendKeys(app.stdin, "\x1b[B");
        const worktreeSelection = selectedLine(app.lines());
        await sendKeys(app.stdin, "g");
        await sendKeys(app.stdin, "\x1b[F");
        expect(selectedLine(app.lines())).toContain("beta-branch");
        await sendKeys(app.stdin, "c");
        const frame = app.lines();
        expect(frame.join("\n")).toContain("Close worktree beta-branch?");
        expect(frame.findIndex((line) => line.includes("Close Worktree"))).toBe(
          frame.findIndex((line) => line.includes("idle · claude")) + 1,
        );
        expect(workspaceCalls()).toHaveLength(0);
        await act("esc:cancel", "\x1b");
        expect(app.lines().join("\n")).not.toContain("Close Worktree");
        expect(selectedLine(app.lines())).toContain("beta-branch");

        await sendKeys(app.stdin, "c");
        await act("enter:confirm", "\r");
        await sendKeys(app.stdin, "\r");
        expect(workspaceCalls("close")).toHaveLength(1);
        const close = lastWorkspaceCall("close");
        const repoPath = join(root, "beta");
        const path = join(repoPath, "beta-branch");
        expect(close.options).toMatchObject({ path, cwd: repoPath });
        expect(close.options.force).toBeUndefined();
        expect(tmuxFixtures.killCalls).toHaveLength(0);
        worktreeFixtures.byRepoPath.set(repoPath, []);
        close.resolve(closeResult(path));
        await tick(20);
        expect(app.lines()[0]).toContain("[Worktrees]");
        expect(app.lines().join("\n")).not.toContain("beta-branch");
        await sendKeys(app.stdin, "g");
        expect(selectedLine(app.lines())).toBe(worktreeSelection);
      } finally {
        app.unmount();
      }
    },
  );

  test.each(["cancel", "confirm"] as const)(
    "can %s force close after shutdown removes every agent",
    async (action) => {
      const app = await renderApp(<App />, 8, 32);
      try {
        await tick(20);
        await sendKeys(app.stdin, "g");
        await sendKeys(app.stdin, "\x1b[F");
        await sendKeys(app.stdin, "c");
        await sendKeys(app.stdin, "\r");
        const close = lastWorkspaceCall("close");
        const path = join(root, "beta", "beta-branch");
        await sendKeys(app.stdin, "c");
        expect(workspaceCalls("close")).toHaveLength(1);
        expect(app.lines().join("\n")).toContain("is busy");

        fixtures.snapshot = {
          observations: new Map(),
          memberships: new Map(),
          summaries: new Map(),
        };
        tmuxFixtures.panes.clear();
        close.resolve(closeResult(path, "blocked_by_changes"));
        await tick(20);
        const frame = app.lines();
        expect(frame.join("\n")).toContain("Force Close Worktree");
        expect(frame.join("\n")).toContain("enter:force close");
        expect(frame.join("\n")).toContain("esc:cancel");
        expect(frame.slice(8).every((line) => !line.trim())).toBe(true);
        if (action === "cancel") {
          await sendKeys(app.stdin, "\x1b");
          await tick(30);
          expect(workspaceCalls("close")).toHaveLength(1);
        } else {
          await sendKeys(app.stdin, "\r");
          await sendKeys(app.stdin, "\r");
          expect(workspaceCalls("close")).toHaveLength(2);
          const forced = lastWorkspaceCall("close");
          expect(forced.options).toMatchObject({
            path,
            force: true,
            removalOnly: true,
          });
          worktreeFixtures.byRepoPath.set(join(root, "beta"), []);
          forced.resolve(closeResult(path));
          await tick(20);
        }
        expect(app.lines().join("\n")).not.toContain("Force Close Worktree");
        expect(app.lines().join("\n")).toContain("No running agents");
        expect(tmuxFixtures.killCalls).toHaveLength(0);
      } finally {
        app.unmount();
      }
    },
  );

  test("linked agent close keeps the selected project's Workspace across reordering and filtering", async () => {
    fixtures.snapshot = {
      observations: new Map([["%1", observation("%1")]]),
      memberships: new Map([
        ["alpha-branch", new Set(["%1"])],
        ["beta-branch", new Set(["%1"])],
      ]),
      summaries: new Map(),
    };
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "/");
      await sendKeys(app.stdin, "alpha");
      await sendKeys(app.stdin, "\r");
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[F");
      await sendKeys(app.stdin, "c");
      registryItems.items = registryItems.items.toReversed();
      await triggerRefresh();
      await tick(10);
      expect(app.lines().join("\n")).toContain("Close worktree beta-branch?");
      await sendKeys(app.stdin, "\r");
      const close = lastWorkspaceCall("close");
      const path = join(root, "beta", "beta-branch");
      expect(close.options).toMatchObject({ path, cwd: join(root, "beta") });
      close.resolve(closeResult(path));
      await tick(20);
    } finally {
      app.unmount();
    }
  });

  test("dismisses agent close when its Workspace disappears before confirmation", async () => {
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "c");
      expect(app.lines().join("\n")).toContain("Close Worktree");
      worktreeFixtures.byRepoPath.set(join(root, "alpha"), []);
      await triggerRefresh();
      await tick(10);
      expect(app.lines().join("\n")).not.toContain("Close Worktree");
      await sendKeys(app.stdin, "\r");
      expect(workspaceCalls("close")).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  test.each(["keyboard", "mouse"] as const)(
    "%s view changes invalidate a pending close's force confirmation",
    async (input) => {
      const app = await renderApp(<App />);
      try {
        await tick(20);
        await sendKeys(app.stdin, "\x1b[B");
        await sendKeys(app.stdin, "c");
        await sendKeys(app.stdin, "\r");
        const close = lastWorkspaceCall("close");
        expect(close.options.force).toBeUndefined();

        // Switching away and back must not restore the old prompt's ownership.
        for (let index = 0; index < 3; index += 1) {
          if (input === "keyboard") await sendKeys(app.stdin, "g");
          else {
            const header = app.lines()[0] ?? "";
            const label = header.includes("[Agents]")
              ? "[Agents]"
              : "[Worktrees]";
            await sendKeys(app.stdin, sgrPress(header.indexOf(label) + 1, 1));
          }
        }
        expect(app.lines()[0]).toContain("[Worktrees]");
        const worktreePath = join(root, "alpha", "alpha-branch");
        close.resolve({
          operation: "close",
          worktreePath,
          sessionName: "alpha-branch",
          existed: true,
          status: "blocked_by_changes",
          attempts: {
            down: { attempted: false, reason: "down_not_configured" },
            kill: { attempted: true, ok: true, value: null },
            remove: {
              attempted: true,
              ok: true,
              value: { _tag: "BlockedByChanges", path: worktreePath },
            },
          },
          warnings: [],
        } satisfies WorkspaceCloseResult);
        await tick(20);
        expect(app.lines().join("\n")).not.toContain("Force Close Worktree");
        expect(app.lines().join("\n")).toContain("uncommitted changes");
        await sendKeys(app.stdin, "\r");
        expect(workspaceCalls("close")).toHaveLength(1);
        expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe("%1");
      } finally {
        app.unmount();
      }
    },
  );

  test("header hit targets and both agent lines support mouse input; modals suspend the view", async () => {
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(
        app.stdin,
        sgrPress((app.lines()[0] ?? "").indexOf("[Agents]") + 1, 1),
      );
      const statusRow =
        app.lines().findIndex((line) => line.includes("blocked · codex")) + 1;
      await sendKeys(app.stdin, sgrPress(8, statusRow));
      expect(selectedLine(app.lines())).toContain("Fix navigation");
      await sendKeys(app.stdin, sgrPress(8, statusRow));
      expect(tmuxFixtures.switchCalls.map((call) => call.target)).toEqual([
        "%2",
      ]);
      await sendKeys(app.stdin, sgrPress(100, 1));
      expect(app.lines().join("\n")).toContain("Add Project");
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.switchCalls).toHaveLength(1);
      await sendKeys(app.stdin, "\x1b");
      await tick(30);
      expect(app.lines()[0]).toContain("[Worktrees]");
      await sendKeys(
        app.stdin,
        sgrPress((app.lines()[0] ?? "").indexOf("[Worktrees]") + 1, 1),
      );
      expect(app.lines()[0]).toContain("[Agents]");
    } finally {
      app.unmount();
    }
  });

  test.each([17, 18, 19, 20])(
    "keeps header and agent mouse targets aligned after resizing to %i columns",
    async (columns) => {
      const app = await renderApp(<App />, 16, 32);
      try {
        await tick(20);
        app.stdout.columns = columns;
        app.stdout.emit("resize");
        await tick(5);
        const worktreesHeader = app.lines()[0] ?? "";
        expect(worktreesHeader).toContain("[Agents]");
        expect(worktreesHeader.length).toBeLessThanOrEqual(columns);
        expect(app.lines()[1]?.trim()).toBe("");
        expect(app.lines()[2]).toContain("alpha");
        await sendKeys(
          app.stdin,
          sgrPress(worktreesHeader.indexOf("[Agents]") + 1, 1),
        );
        const agentsHeader = app.lines()[0] ?? "";
        expect(agentsHeader).toMatch(/\[(?:Worktrees|W)\]/);
        expect(agentsHeader.length).toBeLessThanOrEqual(columns);
        expect(app.lines()[1]?.trim()).toBe("");
        expect(app.lines()[2]?.trim()).toBe("alpha");

        // Exercise both lines of adjacent agents at their physical terminal rows.
        for (const [row, paneId] of [
          [4, "%1"],
          [5, "%1"],
          [6, "%2"],
          [7, "%2"],
        ] as const) {
          await sendKeys(app.stdin, sgrPress(5, row));
          await sendKeys(app.stdin, "\r");
          expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe(paneId);
        }

        const addColumn = agentsHeader.indexOf("[+]") + 1;
        expect(addColumn).toBeGreaterThan(0);
        await sendKeys(app.stdin, sgrPress(addColumn - 1, 1));
        expect(app.lines().join("\n")).not.toContain("Add Project");
        await sendKeys(app.stdin, sgrPress(addColumn, 1));
        expect(app.lines().join("\n")).toContain("Add Project");
        await sendKeys(app.stdin, "\x1b");
        await tick(30);
        const viewLabel = agentsHeader.includes("[Worktrees]")
          ? "[Worktrees]"
          : "[W]";
        await sendKeys(
          app.stdin,
          sgrPress(agentsHeader.indexOf(viewLabel) + 1, 1),
        );
        expect(app.lines()[0]).toContain("[Agents]");
        expect(app.lines()[2]).toContain("alpha");
      } finally {
        app.unmount();
      }
    },
  );

  test("selection follows its pane on refresh and empty projects disappear", async () => {
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[B");
      fixtures.snapshot = {
        ...fixtures.snapshot,
        observations: new Map([
          ["%2", { ...observation("%2", "unknown"), freshness: "unavailable" }],
          ["%3", observation("%3", "idle")],
        ]),
      };
      tmuxFixtures.panes.set("alpha-branch", [pane("%2", "Renamed task")]);
      await triggerRefresh();
      await tick(10);
      expect(selectedLine(app.lines())).toContain("Renamed task");
      expect(app.lines().join("\n")).toContain("unknown · codex (unavailable)");
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe("%2");
      fixtures.snapshot = {
        observations: new Map(),
        memberships: new Map(),
        summaries: new Map(),
      };
      await triggerRefresh();
      await tick(10);
      expect(app.lines().join("\n")).toContain("No running agents");
      expect(app.lines().join("\n")).not.toContain("alpha");
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.switchCalls).toHaveLength(1);
    } finally {
      app.unmount();
    }
  });

  test.each(["exits", "is replaced"] as const)(
    "clears selection when the selected agent %s until explicit reselection",
    async (change) => {
      const app = await renderApp(<App />);
      try {
        await tick(20);
        await sendKeys(app.stdin, "g");
        await sendKeys(app.stdin, "\x1b[B");
        expect(selectedLine(app.lines())).toContain("Fix navigation");
        const observations = new Map(fixtures.snapshot.observations);
        if (change === "exits") observations.delete("%2");
        else
          observations.set("%2", {
            ...observation("%2"),
            generation: "replacement",
          });
        fixtures.snapshot = { ...fixtures.snapshot, observations };
        await triggerRefresh();
        await tick(10);
        expect(selectedLine(app.lines())).toBeUndefined();
        for (const key of ["\r", " ", "x", "c"]) await sendKeys(app.stdin, key);
        expect(tmuxFixtures.switchCalls).toHaveLength(0);
        expect(tmuxFixtures.killCalls).toHaveLength(0);
        expect(workspaceCalls()).toHaveLength(0);
        expect(app.lines().join("\n")).not.toContain("Kill Pane");
        await triggerRefresh();
        await tick(10);
        expect(selectedLine(app.lines())).toBeUndefined();

        await sendKeys(app.stdin, "\x1b[B");
        expect(selectedLine(app.lines())).toContain(
          "Add agents view toggle | wct",
        );
        await sendKeys(app.stdin, "\r");
        expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe("%1");

        const title = change === "exits" ? "Review changes" : "Fix navigation";
        const row = app.lines().findIndex((line) => line.includes(title));
        expect(row).toBeGreaterThanOrEqual(0);
        await sendKeys(app.stdin, sgrPress(8, row + 1));
        expect(selectedLine(app.lines())).toContain(title);
        await sendKeys(app.stdin, "x");
        expect(app.lines().join("\n")).toContain("Kill Pane");
        await sendKeys(app.stdin, "\r");
        expect(tmuxFixtures.killCalls).toEqual([
          change === "exits" ? "%3" : "%2",
        ]);
      } finally {
        app.unmount();
      }
    },
  );

  test("selects initial arrivals but keeps a cleared selection empty when agents return", async () => {
    const populated = fixtures.snapshot;
    const empty: WorkspaceAgentSnapshot = {
      observations: new Map(),
      memberships: new Map(),
      summaries: new Map(),
    };
    fixtures.snapshot = empty;
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      fixtures.snapshot = populated;
      await triggerRefresh();
      await tick(10);
      expect(selectedLine(app.lines())).toContain(
        "Add agents view toggle | wct",
      );
      fixtures.snapshot = empty;
      await triggerRefresh();
      await tick(10);
      expect(selectedLine(app.lines())).toBeUndefined();
      fixtures.snapshot = populated;
      await triggerRefresh();
      await tick(10);
      expect(selectedLine(app.lines())).toBeUndefined();
      for (const key of ["\r", " ", "x", "c"]) await sendKeys(app.stdin, key);
      expect(tmuxFixtures.switchCalls).toHaveLength(0);
      expect(tmuxFixtures.killCalls).toHaveLength(0);
      expect(workspaceCalls()).toHaveLength(0);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
    } finally {
      app.unmount();
    }
  });

  test("a kill whose live generation check fails cancels without killing", async () => {
    const { verifyAgentGeneration } =
      await import("../../src/tui/hooks/useAgents");
    vi.mocked(verifyAgentGeneration).mockResolvedValueOnce(false);
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[B");
      await sendKeys(app.stdin, "x");
      expect(app.lines().join("\n")).toContain("Kill Pane");
      await sendKeys(app.stdin, "\r");
      expect(verifyAgentGeneration).toHaveBeenLastCalledWith(
        expect.anything(),
        "%2",
        "generation-%2",
      );
      expect(tmuxFixtures.killCalls).toHaveLength(0);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
      expect(app.lines().join("\n")).toContain(
        "Agent pane changed or could not be verified",
      );
    } finally {
      app.unmount();
    }
  });

  test("x confirms the selected agent pane, supports cancel, and returns to agents after killing", async () => {
    const app = await renderApp(<App />);
    tmuxFixtures.onKill = async (paneId) => {
      fixtures.snapshot = {
        ...fixtures.snapshot,
        observations: new Map(
          [...fixtures.snapshot.observations].filter(([id]) => id !== paneId),
        ),
      };
    };
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[B");
      await sendKeys(app.stdin, "x");
      expect(app.lines().join("\n")).toContain(
        "Kill pane alpha-branch · Fix navigation?",
      );
      const frame = app.lines();
      const confirmation = frame.findIndex((line) =>
        line.includes("Kill Pane"),
      );
      const agentStatus = frame.findIndex((line) =>
        line.includes("blocked · codex"),
      );
      const nextProject = frame.findIndex((line) => line.trim() === "beta");
      expect(confirmation).toBe(agentStatus + 1);
      expect(nextProject).toBeGreaterThan(confirmation);
      expect(tmuxFixtures.killCalls).toHaveLength(0);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[B");
      expect(app.lines().join("\n")).toContain("Kill Pane");
      expect(tmuxFixtures.switchCalls).toHaveLength(0);
      await sendKeys(app.stdin, "\x1b");
      await tick(30);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
      expect(selectedLine(app.lines())).toContain("Fix navigation");
      expect(tmuxFixtures.killCalls).toHaveLength(0);
      await sendKeys(app.stdin, "x");
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.killCalls).toEqual(["%2"]);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
      expect(app.lines()[0]).toContain("[Worktrees]");
      expect(app.lines().join("\n")).not.toContain("Fix navigation");
      expect(workspaceCalls()).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  test("linked-pane confirmation stays below the selected project's occurrence across refreshes", async () => {
    fixtures.snapshot = {
      observations: new Map([["%1", observation("%1")]]),
      memberships: new Map([
        ["alpha-branch", new Set(["%1"])],
        ["beta-branch", new Set(["%1"])],
      ]),
      summaries: new Map(),
    };
    for (const session of ["alpha-branch", "beta-branch"]) {
      tmuxFixtures.panes.set(session, [pane("%1", "Shared agent")]);
    }
    tmuxFixtures.onKill = async () => {
      fixtures.snapshot = { ...fixtures.snapshot, observations: new Map() };
    };
    const app = await renderApp(<App />);
    const expectConfirmationUnderBeta = () => {
      const frame = app.lines();
      const agent = frame.findIndex((line) => line.includes("● beta-branch"));
      const confirmation = frame.findIndex((line) =>
        line.includes("Kill Pane"),
      );
      expect(agent).toBeGreaterThanOrEqual(0);
      expect(confirmation).toBe(agent + 2);
      expect(frame.join("\n")).toContain(
        "Kill pane beta-branch · Shared agent?",
      );
    };
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[B");
      expect(selectedLine(app.lines())).toContain("beta-branch");
      await sendKeys(app.stdin, "x");
      expectConfirmationUnderBeta();
      expect(tmuxFixtures.killCalls).toHaveLength(0);

      registryItems.items = registryItems.items.toReversed();
      await triggerRefresh();
      await tick(10);
      expectConfirmationUnderBeta();
      await sendKeys(app.stdin, "\x1b");
      await tick(30);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
      expect(selectedLine(app.lines())).toContain("beta-branch");
      expect(tmuxFixtures.killCalls).toHaveLength(0);

      await sendKeys(app.stdin, "x");
      expectConfirmationUnderBeta();
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.killCalls).toEqual(["%1"]);
      expect(app.lines().join("\n")).toContain("No running agents");
      expect(workspaceCalls()).toHaveLength(0);
    } finally {
      app.unmount();
    }
  });

  test.each(["exits", "is replaced"] as const)(
    "kill confirmation closes if the target agent %s",
    async (change) => {
      const app = await renderApp(<App />);
      try {
        await tick(20);
        await sendKeys(app.stdin, "g");
        await sendKeys(app.stdin, "x");
        expect(app.lines().join("\n")).toContain("Kill Pane");
        const observations = new Map(fixtures.snapshot.observations);
        if (change === "exits") observations.delete("%1");
        else
          observations.set("%1", {
            ...observation("%1"),
            generation: "replacement",
          });
        fixtures.snapshot = { ...fixtures.snapshot, observations };
        await triggerRefresh();
        await tick(10);
        expect(app.lines().join("\n")).not.toContain("Kill Pane");
        expect(tmuxFixtures.killCalls).toHaveLength(0);
      } finally {
        app.unmount();
      }
    },
  );

  test("agent kill confirmation supports mouse cancel and confirm in a short viewport", async () => {
    const app = await renderApp(<App />, 14, 32);
    const clickLabel = async (label: string) => {
      const row = app.lines().findIndex((line) => line.includes(label));
      expect(row).toBeGreaterThanOrEqual(0);
      await sendKeys(
        app.stdin,
        sgrPress((app.lines()[row] ?? "").indexOf(label) + 1, row + 1),
      );
    };
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[B");
      await sendKeys(app.stdin, "x");
      expect(
        app.lines().filter((line) => line.trim()).length,
      ).toBeLessThanOrEqual(14);
      await clickLabel("esc:cancel");
      expect(tmuxFixtures.killCalls).toHaveLength(0);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
      await sendKeys(app.stdin, "x");
      await clickLabel("enter:confirm");
      expect(tmuxFixtures.killCalls).toEqual(["%2"]);
      expect(tmuxFixtures.switchCalls).toHaveLength(0);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
    } finally {
      app.unmount();
    }
  });

  test.each([8, 12])(
    "long kill questions keep mouse actions visible at 32×8 (initial height %i)",
    async (initialRows) => {
      tmuxFixtures.panes.set("alpha-branch", [
        pane("%1", `Review ${"x".repeat(100)}`),
        pane("%2", "Fix navigation"),
      ]);
      const app = await renderApp(<App />, initialRows, 32);
      const clickAction = async (label: string) => {
        const frame = app.lines();
        const row = frame.findIndex((line) => line.includes(label));
        expect(row).toBeGreaterThanOrEqual(2);
        expect(row).toBeLessThan(8);
        await sendKeys(
          app.stdin,
          sgrPress((frame[row] ?? "").indexOf(label) + 1, row + 1),
        );
      };
      try {
        await tick(20);
        await sendKeys(app.stdin, "g");
        const before = app.lines();
        await sendKeys(app.stdin, "x");
        if (initialRows !== 8) {
          app.stdout.rows = 8;
          app.stdout.emit("resize");
          await tick(5);
        }
        const frame = app.lines();
        expect(frame.join("\n")).toContain("Kill pane alpha-branch");
        expect(frame.join("\n")).toContain("Review …");
        expect(frame.join("\n")).toContain("enter:confirm");
        expect(frame.join("\n")).toContain("esc:cancel");
        expect(frame.slice(8).every((line) => !line.trim())).toBe(true);
        await clickAction("esc:cancel");
        expect(tmuxFixtures.killCalls).toHaveLength(0);
        expect(app.lines().join("\n")).not.toContain("Kill Pane");
        expect(app.lines().join("\n")).toContain("alpha-branch");
        if (initialRows === 8) expect(app.lines()).toEqual(before);
        await sendKeys(app.stdin, "x");
        await clickAction("enter:confirm");
        expect(tmuxFixtures.killCalls).toEqual(["%1"]);
        expect(app.lines().join("\n")).not.toContain("Kill Pane");
      } finally {
        app.unmount();
      }
    },
  );

  test.each(["kill", "jump"] as const)(
    "Ctrl+C drains a pending agent %s before exit",
    async (action) => {
      const pending = Promise.withResolvers<void>();
      if (action === "kill") tmuxFixtures.onKill = () => pending.promise;
      else tmuxFixtures.onSwitch = () => pending.promise;
      const dispose = vi.fn(async () => {});
      const lifetime = createTuiLifetime(dispose);
      const app = await renderApp(<App lifetime={lifetime} />);
      try {
        await tick(20);
        await sendKeys(app.stdin, "g");
        if (action === "kill") await sendKeys(app.stdin, "x");
        await sendKeys(app.stdin, "\r");
        expect(
          action === "kill" ? tmuxFixtures.killCalls : tmuxFixtures.switchCalls,
        ).toHaveLength(1);
        let exited = false;
        const exit = app.instance.waitUntilExit().then(() => {
          exited = true;
        });
        await sendKeys(app.stdin, "\x03");
        await sendKeys(app.stdin, "\x03");
        expect(exited).toBe(false);
        expect(dispose).not.toHaveBeenCalled();
        pending.resolve();
        await exit;
        await lifetime.finalize();
        expect(dispose).toHaveBeenCalledOnce();
        expect(lifetime.messages).toEqual([]);
      } finally {
        pending.resolve();
        app.unmount();
        await lifetime.finalize();
      }
    },
  );

  test("a pending kill keeps its confirmation and ignores duplicate submissions; failures allow retry", async () => {
    let finishKill: (() => void) | undefined;
    const pending = new Promise<void>((resolve) => {
      finishKill = resolve;
    });
    tmuxFixtures.onKill = () => pending;
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "x");
      await sendKeys(app.stdin, "\r");
      await sendKeys(app.stdin, "\r");
      await sendKeys(app.stdin, "\x1b");
      await tick(30);
      expect(tmuxFixtures.killCalls).toEqual(["%1"]);
      expect(app.lines().join("\n")).toContain("Kill Pane");
      finishKill?.();
      await tick(10);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");

      tmuxFixtures.onKill = async () => {
        throw new Error("tmux unavailable");
      };
      await sendKeys(app.stdin, "x");
      await sendKeys(app.stdin, "\r");
      expect(app.lines().join("\n")).toContain("Failed to kill pane");
      expect(app.lines().join("\n")).toContain("Kill Pane");
      tmuxFixtures.onKill = null;
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.killCalls).toEqual(["%1", "%1", "%1"]);
      expect(app.lines().join("\n")).not.toContain("Kill Pane");
    } finally {
      finishKill?.();
      app.unmount();
    }
  });

  test.each(["exits", "is replaced"] as const)(
    "a failed pending kill dismisses confirmation when its target %s",
    async (change) => {
      let rejectKill: ((error: Error) => void) | undefined;
      const pending = new Promise<void>((_resolve, reject) => {
        rejectKill = reject;
      });
      pending.catch(() => {});
      tmuxFixtures.onKill = () => pending;
      const app = await renderApp(<App />);
      try {
        await tick(20);
        await sendKeys(app.stdin, "g");
        await sendKeys(app.stdin, "x");
        await sendKeys(app.stdin, "\r");
        expect(tmuxFixtures.killCalls).toEqual(["%1"]);
        const observations = new Map(fixtures.snapshot.observations);
        if (change === "exits") observations.delete("%1");
        else
          observations.set("%1", {
            ...observation("%1"),
            generation: "replacement",
          });
        fixtures.snapshot = { ...fixtures.snapshot, observations };
        await triggerRefresh();
        await tick(10);
        expect(app.lines().join("\n")).toContain("Kill Pane");

        rejectKill?.(new Error("tmux unavailable"));
        await tick(10);
        expect(app.lines().join("\n")).toContain("Failed to kill pane");
        expect(app.lines().join("\n")).not.toContain("Kill Pane");
        await sendKeys(app.stdin, "\r");
        expect(tmuxFixtures.killCalls).toEqual(["%1"]);
        expect(tmuxFixtures.switchCalls).toHaveLength(0);
        expect(selectedLine(app.lines())).toBeUndefined();
        await sendKeys(app.stdin, "\x1b[B");
        await sendKeys(app.stdin, "\r");
        expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe(
          change === "exits" ? "%2" : "%1",
        );
      } finally {
        rejectKill?.(new Error("test cleanup"));
        app.unmount();
      }
    },
  );

  test("keyboard reveals offscreen agents and wheel scrolling preserves the target", async () => {
    tmuxFixtures.panes.set(
      "alpha-branch",
      Array.from({ length: 12 }, (_, i) => pane(`%${i}`, `Task ${i}`)),
    );
    fixtures.snapshot = {
      observations: new Map(
        Array.from({ length: 12 }, (_, i) => [`%${i}`, observation(`%${i}`)]),
      ),
      memberships: new Map([
        [
          "alpha-branch",
          new Set(Array.from({ length: 12 }, (_, i) => `%${i}`)),
        ],
      ]),
      summaries: new Map(),
    };
    const app = await renderApp(<App />, 8, 32);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[F");
      expect(selectedLine(app.lines())).toContain("Task 11");
      expect(app.lines().length).toBeLessThanOrEqual(9);
      await sendKeys(app.stdin, "\x1b[<64;5;4M");
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe("%11");
      await sendKeys(app.stdin, "\x1b[H");
      expect(selectedLine(app.lines())).toContain("Task 0");
    } finally {
      app.unmount();
    }
  });

  test("inline kill confirmation scrolls into view and cancel restores the previous agent viewport", async () => {
    tmuxFixtures.panes.set(
      "alpha-branch",
      Array.from({ length: 12 }, (_, i) => pane(`%${i}`, `Task ${i}`)),
    );
    fixtures.snapshot = {
      observations: new Map(
        Array.from({ length: 12 }, (_, i) => [`%${i}`, observation(`%${i}`)]),
      ),
      memberships: new Map([
        [
          "alpha-branch",
          new Set(Array.from({ length: 12 }, (_, i) => `%${i}`)),
        ],
      ]),
      summaries: new Map(),
    };
    const app = await renderApp(<App />, 10, 32);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "\x1b[F");
      const before = app.lines();
      await sendKeys(app.stdin, "x");
      const frame = app.lines();
      const confirmation = frame.findIndex((line) =>
        line.includes("Kill Pane"),
      );
      const target = frame.findIndex(
        (line) => line.includes("Task 11") && !line.includes("Kill pane"),
      );
      expect(target).toBeGreaterThanOrEqual(2);
      expect(confirmation).toBe(target + 2);
      expect(frame.join("\n")).toContain("enter:confirm");
      expect(frame.join("\n")).toContain("esc:cancel");
      expect(frame.slice(10).every((line) => !line.trim())).toBe(true);
      await sendKeys(app.stdin, "\x1b");
      await tick(30);
      expect(app.lines()).toEqual(before);
      expect(tmuxFixtures.killCalls).toHaveLength(0);
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.switchCalls.at(-1)?.target).toBe("%11");
    } finally {
      app.unmount();
    }
  });

  test("reports a missing tmux client when jumping", async () => {
    tmuxFixtures.clients = [];
    tmuxFixtures.panes.clear();
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      expect(selectedLine(app.lines())).toContain("alpha-branch");
      expect(selectedLine(app.lines())).not.toContain("%1");
      await sendKeys(app.stdin, "\r");
      expect(tmuxFixtures.switchCalls).toHaveLength(0);
      expect(app.lines().join("\n")).toContain("No tmux client selected");
    } finally {
      app.unmount();
    }
  });
  test("Agents view shows a cross-process close wait and Escape cancels its acquisition", async () => {
    const app = await renderApp(<App />);
    try {
      await tick(20);
      await sendKeys(app.stdin, "g");
      await sendKeys(app.stdin, "c");
      await sendKeys(app.stdin, "\r");
      const close = lastWorkspaceCall("close");
      const path = String(close.options.path);
      const repoPath = String(close.options.cwd);
      const branch = path.split("/").at(-1) ?? "";
      emitWorkspacePhase(close, {
        _tag: "Waiting",
        mainRepoPath: repoPath,
        branch,
      });
      await tick(10);
      expect(app.lines().join("\n")).toContain(
        "Waiting for Workspace ownership",
      );
      const signal = (
        close.options
          .reporter as import("../../src/services/workspace-service").WorkspaceReporter
      ).waitSignal;
      expect(signal?.aborted).toBe(false);
      await sendKeys(app.stdin, "\x1b");
      await vi.waitFor(() => expect(signal?.aborted).toBe(true));
      close.reject(new Error("Cancelled waiting for Workspace ownership"));
      await tick(20);
      expect(app.lines().join("\n")).not.toContain(
        "Waiting for Workspace ownership",
      );
    } finally {
      app.unmount();
    }
  });
});

test("agent grouping deduplicates linked panes per project and keeps duplicate project names distinct", () => {
  const repo: RepoInfo = {
    id: RegistrationId("a"),
    project: "same-name",
    repoPath: "/a",
    profileNames: [],
    worktrees: ["one", "two"].map((branch) => ({
      branch,
      path: `/a/${branch}`,
      isMainWorktree: false,
      changedFiles: 0,
      sync: null,
    })),
  };
  const list = buildAgentList(
    [repo, { ...repo, id: RegistrationId("b"), repoPath: "/b" }],
    {
      observations: new Map([
        ["%1", observation("%1")],
        ["%outside", observation("%outside")],
      ]),
      memberships: new Map([
        ["one", new Set(["%1", "%shell"])],
        ["two", new Set(["%1"])],
      ]),
    },
    new Map([["one", [pane("%1", " Task\nname ")]]]),
  );
  expect(list.items.map((item) => item.paneId)).toEqual(["%1", "%1"]);
  expect(list.items.map((item) => item.title)).toEqual([
    "Task name",
    "Task name",
  ]);
  expect(new Set(list.items.map((item) => item.id)).size).toBe(2);
  expect(
    list.rows.filter((row) => row.kind === "project").map((row) => row.id),
  ).toEqual(["/a", "/b"]);
});

test("agent pane titles replace C0, DEL, and C1 control characters", () => {
  const repo: RepoInfo = {
    id: RegistrationId("a"),
    project: "p",
    repoPath: "/a",
    profileNames: [],
    worktrees: [
      {
        branch: "one",
        path: "/a/one",
        isMainWorktree: false,
        changedFiles: 0,
        sync: null,
      },
    ],
  };
  const list = buildAgentList(
    [repo],
    {
      observations: new Map([["%1", observation("%1")]]),
      memberships: new Map([["one", new Set(["%1"])]]),
    },
    new Map([["one", [pane("%1", "a\x1b]8;;x\x07b\x7fc\x9b31md\tz")]]]),
  );
  expect(list.items[0]?.title).toBe(
    "a\uFFFD]8;;x\uFFFDb\uFFFDc\uFFFD31md\uFFFDz",
  );
});
