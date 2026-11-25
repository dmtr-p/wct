import { PassThrough } from "node:stream";
import React from "react";
import { describe, expect, test } from "vitest";
import {
  RegistrationId,
  type WorkspaceIdentityKey,
} from "../../src/services/identities";
import { TreeView } from "../../src/tui/components/TreeView";
import type { RepoInfo } from "../../src/tui/hooks/useRegistry";
import {
  lifecycleIdentityKey,
  type LifecycleState,
} from "../../src/tui/lifecycle";
import {
  buildTreeItems,
  buildTreeRows,
  detachedPathsWithSharedNames,
} from "../../src/tui/tree-helpers";
import { renderWithInput } from "./keypress-harness";

type TestStdout = NodeJS.WriteStream & { columns: number; rows: number };
type TestStdin = NodeJS.ReadStream & {
  isTTY: boolean;
  setRawMode: (mode: boolean) => NodeJS.ReadStream;
};

function createStdoutStdin() {
  const stdout = new PassThrough() as unknown as TestStdout;
  stdout.columns = 80;
  stdout.rows = 24;
  const stdin = new PassThrough() as unknown as TestStdin;
  stdin.isTTY = false;
  stdin.setRawMode = () => stdin;
  return { stdout, stdin };
}

describe("TreeView maxWidth wiring", () => {
  test("passes maxWidth to RepoNode — long project name is truncated", async () => {
    const repos = [
      {
        id: RegistrationId("repo-1"),
        repoPath: "/tmp/very-long-project-name",
        project: "very-long-project-name",
        worktrees: [],
        profileNames: [],
      },
    ];
    const items = buildTreeItems({
      repos,
      expandedWorkspaceKeys: new Set<WorkspaceIdentityKey>(),
      prData: new Map(),
      panes: new Map(),
      jumpToPane: () => undefined,
    });
    // TreeView renders the row model its owner built — the same contract
    // App.tsx uses (one buildTreeRows call shared with hit-testing).
    const rows = buildTreeRows({
      items,
      repos,
      expandedWorkspaceKeys: new Set<WorkspaceIdentityKey>(),
      maxWidth: 15,
    });

    const { stdout, stdin } = createStdoutStdin();
    const chunks: string[] = [];
    stdout.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });

    const { render } = await import("ink");
    const instance = render(
      React.createElement(TreeView, {
        repos,
        detachedPaths: new Set<string>(),
        sessions: [],
        selectedIndex: 0,
        items,
        rows,
        prData: new Map(),
        panes: new Map(),
        expandedWorkspaceKeys: new Set<WorkspaceIdentityKey>(),
        maxWidth: 15,
      }),
      { stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false },
    );

    await new Promise((resolve) => setTimeout(resolve, 0));
    const output = chunks.join("");

    // The one-column tree inset leaves 14 columns for the project name.
    expect(output).toContain("very-long-pro…");
    expect(output).not.toContain("very-long-project-name");

    instance.unmount();
  });
});

describe("TreeView windowing", () => {
  function emptyRepos(): RepoInfo[] {
    return Array.from({ length: 6 }, (_, i) => ({
      id: RegistrationId(`repo-${i}`),
      repoPath: `/tmp/repo-${i}`,
      project: `project-${i}`,
      worktrees: [],
      profileNames: [],
    }));
  }

  async function renderTree(
    props: Partial<React.ComponentProps<typeof TreeView>>,
  ) {
    const repos = emptyRepos();
    const items = buildTreeItems({
      repos,
      expandedWorkspaceKeys: new Set<WorkspaceIdentityKey>(),
      prData: new Map(),
      panes: new Map(),
      jumpToPane: () => undefined,
    });
    const rows = buildTreeRows({
      items,
      repos,
      expandedWorkspaceKeys: new Set<WorkspaceIdentityKey>(),
      maxWidth: 80,
    });
    const { stdout, stdin } = createStdoutStdin();
    const chunks: string[] = [];
    stdout.on("data", (chunk) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
    });
    const { render } = await import("ink");
    const instance = render(
      React.createElement(TreeView, {
        repos,
        detachedPaths: new Set<string>(),
        sessions: [],
        selectedIndex: 0,
        items,
        rows,
        prData: new Map(),
        panes: new Map(),
        expandedWorkspaceKeys: new Set<WorkspaceIdentityKey>(),
        maxWidth: 80,
        ...props,
      }),
      { stdout, stdin, debug: true, patchConsole: false, exitOnCtrlC: false },
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    return { output: chunks.join(""), unmount: () => instance.unmount() };
  }

  test("renders all rows when no viewport is supplied", async () => {
    const { output, unmount } = await renderTree({});
    for (let i = 0; i < 6; i++) {
      expect(output).toContain(`project-${i}`);
    }
    unmount();
  });

  test("renders only the windowed slice", async () => {
    // Rows [2,3,4] contain project-1, its empty row, and project-2.
    const { output, unmount } = await renderTree({
      scrollOffset: 2,
      viewportRows: 3,
    });
    expect(output).not.toContain("project-0");
    expect(output).toContain("project-1");
    expect(output).toContain("project-2");
    expect(output).toContain("(no worktrees)");
    expect(output).not.toContain("project-3");
    expect(output).not.toContain("project-4");
    expect(output).not.toContain("project-5");
    unmount();
  });

  test("removes detached worktree rows as they scroll out of view", async () => {
    const detached = "(detached)";
    const repos: RepoInfo[] = [
      {
        id: RegistrationId("repo-1"),
        repoPath: "/tmp/repo",
        project: "project",
        profileNames: [],
        worktrees: [
          detached,
          detached,
          detached,
          detached,
          "feature",
          "main",
        ].map((branch, index) => ({
          branch,
          path:
            index < 2
              ? `/tmp/repo/parent-${index}/scratch`
              : `/tmp/repo/worktree-${index}`,
          isMainWorktree: false,
          changedFiles: 0,
          sync: null,
        })),
      },
    ];
    const expandedWorkspaceKeys = new Set<WorkspaceIdentityKey>();
    const prData = new Map();
    const panes = new Map();
    const items = buildTreeItems({
      repos,
      expandedWorkspaceKeys,
      prData,
      panes,
      jumpToPane: () => undefined,
    });
    const rows = buildTreeRows({
      items,
      repos,
      expandedWorkspaceKeys,
      maxWidth: 80,
    });
    const tree = (
      scrollOffset: number,
      visibleRowCount = 3,
      treeRows = rows,
    ) => (
      <TreeView
        repos={repos}
        detachedPaths={detachedPathsWithSharedNames(repos)}
        sessions={[]}
        selectedIndex={0}
        items={items}
        rows={treeRows}
        prData={prData}
        panes={panes}
        maxWidth={80}
        viewportRows={visibleRowCount}
        scrollOffset={scrollOffset}
      />
    );

    const view = await renderWithInput(tree(1));
    try {
      expect(view.lastFrame()).toContain(
        "/tmp/repo/parent-0/scratch (detached)",
      );
      expect(view.lastFrame()).toContain(
        "/tmp/repo/parent-1/scratch (detached)",
      );
      expect(view.lastFrame()).toContain("worktree-2 (detached)");
      expect(view.lastFrame().match(/\(detached\)/g)).toHaveLength(3);
      await view.rerender(tree(4));
      expect(view.lastFrame()).toContain("feature");
      expect(view.lastFrame().match(/worktree-\d+ \(detached\)/g)).toEqual([
        "worktree-3 (detached)",
      ]);
      await view.rerender(tree(1));
      expect(view.lastFrame()).not.toContain("feature");
      expect(view.lastFrame().match(/\(detached\)/g)).toHaveLength(3);

      const lifecycle: LifecycleState = new Map([
        [
          lifecycleIdentityKey({
            repoPath: "/tmp/repo",
            branch: detached,
            worktreePath: "/tmp/repo/worktree-3",
          }),
          {
            operation: "down",
            repoPath: "/tmp/repo",
            project: "project",
            branch: detached,
            worktreePath: "/tmp/repo/worktree-3",
            phase: { _tag: "RunningDown", name: "Stop containers" },
          },
        ],
      ]);
      const progressRows = buildTreeRows({
        items,
        repos,
        expandedWorkspaceKeys,
        lifecycle,
        maxWidth: 80,
      });
      await view.rerender(tree(1, 3, progressRows));
      expect(view.lastFrame()).not.toContain("Down: Stop containers");
      await view.rerender(tree(4, 4, progressRows));
      const frame = view.lastFrame();
      expect(frame).toMatch(
        /worktree-3 \(detached\)\s+└ Down: Stop containers/,
      );
      expect(frame.match(/Down: Stop containers/g)).toHaveLength(1);
    } finally {
      view.unmount();
    }
  });
});
