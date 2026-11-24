import { describe, expect, test, vi } from "vitest";
import type { WorkspaceUpResult } from "../../src/services/workspace-service";
import type { TmuxClientDiscovery } from "../../src/tui/hooks/useTmux";
import { createSessionHandoff } from "../../src/tui/session-handoff";

const client = { tty: "/dev/pts/0", session: "other" };
const tmux: WorkspaceUpResult["attempts"]["tmux"] = {
  attempted: true,
  ok: true,
  value: { _tag: "Created", sessionName: "wt-feat" },
};

function makeDeps() {
  return {
    isPresentationActive: vi.fn(() => true),
    waitForLifecyclePresentationCleanup: vi.fn().mockResolvedValue(undefined),
    discoverClient: vi
      .fn<() => Promise<TmuxClientDiscovery>>()
      .mockResolvedValue({ type: "single", client }),
    switchSession: vi.fn().mockResolvedValue(true),
    refreshSessions: vi.fn().mockResolvedValue([]),
  };
}

describe.each([
  { action: "open", completed: "Opened" },
  { action: "start", completed: "Started" },
] as const)("$action session handoff", (wording) => {
  const options = {
    lifecycleTarget: {
      repoPath: "/repo",
      branch: "feat",
      ...(wording.action === "start" ? { worktreePath: "/repo/feat" } : {}),
    },
    sessionName: "wt-feat",
    tmux,
    autoSwitch: true,
    wording,
  };

  test.each([true, false])(
    "presentation ending during an attempted switch preserves failure (success=%s)",
    async (success) => {
      const deps = makeDeps();
      const pending = Promise.withResolvers<boolean>();
      deps.switchSession.mockImplementation(() => pending.promise);
      const handoff = createSessionHandoff(deps)(options);
      await vi.waitFor(() => expect(deps.switchSession).toHaveBeenCalledOnce());
      deps.isPresentationActive.mockReturnValue(false);
      pending.resolve(success);
      await expect(handoff).resolves.toBe(
        success
          ? undefined
          : `${wording.completed} session 'wt-feat', but failed to switch client`,
      );
      expect(deps.refreshSessions).not.toHaveBeenCalled();
    },
  );

  test("skips refresh and failure reporting for an inactive switch", async () => {
    const deps = makeDeps();
    deps.switchSession.mockResolvedValue("inactive");
    await expect(createSessionHandoff(deps)(options)).resolves.toBeUndefined();
    expect(deps.refreshSessions).not.toHaveBeenCalled();
  });

  test("skips switching when presentation ends during client discovery", async () => {
    const deps = makeDeps();
    let resolve!: (value: TmuxClientDiscovery) => void;
    deps.discoverClient.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const handoff = createSessionHandoff(deps)(options);
    await vi.waitFor(() => expect(deps.discoverClient).toHaveBeenCalledOnce());
    deps.isPresentationActive.mockReturnValue(false);
    resolve({ type: "single", client });
    await expect(handoff).resolves.toBeUndefined();
    expect(deps.switchSession).not.toHaveBeenCalled();
    expect(deps.refreshSessions).not.toHaveBeenCalled();
  });

  test("waits for presentation cleanup before discovering and switching the client", async () => {
    const deps = makeDeps();
    let release!: () => void;
    deps.waitForLifecyclePresentationCleanup.mockReturnValue(
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    const handedOff = createSessionHandoff(deps)(options);
    expect(deps.waitForLifecyclePresentationCleanup).toHaveBeenCalledWith(
      options.lifecycleTarget,
    );
    expect(deps.discoverClient).not.toHaveBeenCalled();
    expect(deps.switchSession).not.toHaveBeenCalled();
    release();
    await expect(handedOff).resolves.toBeUndefined();
    expect(deps.switchSession).toHaveBeenCalledWith("wt-feat", client);
    expect(deps.refreshSessions).toHaveBeenCalledOnce();
  });

  test.each([
    { autoSwitch: false, tmux },
    {
      autoSwitch: true,
      tmux: { attempted: false, reason: "tmux_not_configured" },
    },
    {
      autoSwitch: true,
      tmux: {
        attempted: true,
        ok: false,
        error: { code: "tmux_error", message: "no server" },
      },
    },
  ] satisfies Array<{
    autoSwitch: boolean;
    tmux: WorkspaceUpResult["attempts"]["tmux"];
  }>)(
    "skips handoff for $tmux when autoSwitch is $autoSwitch",
    async (override) => {
      const deps = makeDeps();
      await expect(
        createSessionHandoff(deps)({ ...options, ...override }),
      ).resolves.toBeUndefined();
      expect(deps.waitForLifecyclePresentationCleanup).not.toHaveBeenCalled();
      expect(deps.discoverClient).not.toHaveBeenCalled();
      expect(deps.switchSession).not.toHaveBeenCalled();
    },
  );

  test.each(["none", "multiple", "error"] as const)(
    "explains %s client discovery",
    async (type) => {
      const deps = makeDeps();
      deps.discoverClient.mockResolvedValue({ type });
      const expected =
        type === "none"
          ? "No tmux client found — start tmux in the other pane"
          : type === "error"
            ? `${wording.completed} session 'wt-feat' but failed to query tmux clients to switch`
            : `Cannot switch tmux client after ${wording.action} because multiple tmux clients are attached`;
      await expect(createSessionHandoff(deps)(options)).resolves.toBe(expected);
      expect(deps.switchSession).not.toHaveBeenCalled();
    },
  );

  test("returns an operation-specific failed switch message", async () => {
    const deps = makeDeps();
    deps.switchSession.mockResolvedValue(false);
    await expect(createSessionHandoff(deps)(options)).resolves.toBe(
      `${wording.completed} session 'wt-feat', but failed to switch client`,
    );
  });

  test("propagates thrown handoff failures to the lifecycle action error handler", async () => {
    const deps = makeDeps();
    deps.switchSession.mockRejectedValue(new Error("switch failed"));
    await expect(createSessionHandoff(deps)(options)).rejects.toThrow(
      "switch failed",
    );
  });
});
