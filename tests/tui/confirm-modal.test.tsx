import { describe, expect, test, vi } from "vitest";
import {
  ConfirmModal,
  confirmModalRowCount,
  type ConfirmMode,
  copyFor,
} from "../../src/tui/components/ConfirmModal";
import { workspaceIdentityKey } from "../../src/tui/lifecycle";
import { Mode } from "../../src/tui/types";
import { renderWithInput, sendKeys } from "./keypress-harness";

const click = (col: number, row: number) => `\x1b[<0;${col};${row}M`;

describe("ConfirmModal", () => {
  test("identifies the path in detached checkout confirmations", () => {
    const target = {
      branch: "(detached)",
      worktreePath: "/tmp/other/scratch",
      repoPath: "/tmp/myapp",
      project: "myapp",
      sessionName: "scratch",
      workspaceKey: workspaceIdentityKey("/tmp/myapp", "(detached)"),
    };
    const label = "/tmp/other/scratch (detached)";
    expect(copyFor({ ...target, type: "ConfirmDown" }).question).toBe(
      `Stop session for ${label}?`,
    );
    expect(
      copyFor({ ...target, type: "ConfirmClose", changedFiles: 1 }).question,
    ).toBe(`Close worktree ${label}?`);
    expect(copyFor({ ...target, type: "ConfirmCloseForce" }).question).toBe(
      `${label} has uncommitted changes`,
    );
  });

  test("renders confirmation copy inside the shared modal chrome", async () => {
    const rendered = await renderWithInput(
      <ConfirmModal
        mode={
          Mode.ConfirmKill(
            "%1",
            "shell:1 vim",
            workspaceIdentityKey("/tmp/myapp", "branch"),
          ) as ConfirmMode
        }
        width={60}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );

    try {
      expect(rendered.output()).toContain("╭ Kill Pane");
      expect(rendered.output()).toContain("Kill pane shell:1 vim?");
      expect(rendered.output()).toContain("enter:confirm  esc:cancel");
    } finally {
      rendered.unmount();
    }
  });

  test("makes the enter and escape shortcut labels clickable", async () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const rendered = await renderWithInput(
      <ConfirmModal
        mode={
          Mode.ConfirmDown({
            sessionName: "myapp-feature",
            branch: "feature",
            worktreePath: "/tmp/myapp-feature",
            workspaceKey: workspaceIdentityKey("/tmp/myapp", "feature"),
            repoPath: "/tmp/myapp",
            project: "proj",
          }) as ConfirmMode
        }
        width={60}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );

    try {
      await sendKeys(rendered.stdin, click(3, 4));
      expect(onConfirm).toHaveBeenCalledTimes(1);
      expect(onCancel).not.toHaveBeenCalled();

      await sendKeys(rendered.stdin, click(18, 4));
      expect(onCancel).toHaveBeenCalledTimes(1);
    } finally {
      rendered.unmount();
    }
  });

  test("wraps long confirmation copy without hiding the actions", async () => {
    const rendered = await renderWithInput(
      <ConfirmModal
        mode={
          Mode.ConfirmDown({
            sessionName: "myapp-feature",
            branch: `feature/with-a-very-long-name-${"x".repeat(80)}`,
            worktreePath: "/tmp/myapp-feature",
            workspaceKey: workspaceIdentityKey("/tmp/myapp", "feature"),
            repoPath: "/tmp/myapp",
            project: "proj",
          }) as ConfirmMode
        }
        width={40}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );

    try {
      expect(rendered.output().trimEnd().split("\n").length).toBeGreaterThan(5);
      expect(rendered.output()).toContain("xxxxxxxxxxxxxxxx");
      expect(rendered.output()).toContain("enter:confirm  esc:cancel");
    } finally {
      rendered.unmount();
    }
  });

  test("explains that removing a project preserves worktrees", async () => {
    const rendered = await renderWithInput(
      <ConfirmModal
        mode={Mode.ConfirmRemoveProject("/tmp/myapp", "myapp") as ConfirmMode}
        width={60}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );

    try {
      expect(rendered.output()).toContain("╭ Remove Project");
      expect(rendered.output()).toContain("Its sessions will be stopped");
      expect(rendered.output()).toContain("worktrees will be kept");
      expect(rendered.output()).toContain("enter:remove  esc:cancel");
    } finally {
      rendered.unmount();
    }
  });

  test("keeps row accounting exact when narrow actions cannot fit side by side", async () => {
    const mode = Mode.ConfirmCloseForce(
      "myapp-feature",
      "feature",
      "/tmp/myapp-feature",
      workspaceIdentityKey("/tmp/myapp", "feature"),
      "/tmp/myapp",
      "proj",
    ) as ConfirmMode;
    const width = 20;
    const rendered = await renderWithInput(
      <ConfirmModal
        mode={mode}
        width={width}
        onConfirm={() => {}}
        onCancel={() => {}}
      />,
    );

    try {
      expect(rendered.output().trimEnd().split("\n")).toHaveLength(
        confirmModalRowCount(mode, width),
      );
    } finally {
      rendered.unmount();
    }
  });
});
