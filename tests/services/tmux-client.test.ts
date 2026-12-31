import { chmod } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, vi } from "vitest";
import { runBunPromise } from "../../src/effect/runtime";
import { makeTmuxService, type TmuxClient } from "../../src/services/tmux";
import {
  parseTmuxClients,
  tmuxClientAction,
} from "../../src/services/tmux-client";
import { test } from "../helpers/temp-dir";

const state = vi.hoisted(() => ({ executable: "" }));
vi.mock("../../src/services/process", async () => {
  const actual = await vi.importActual<
    typeof import("../../src/services/process")
  >("../../src/services/process");
  const { Effect } = await import("effect");
  return {
    ...actual,
    execProcess: (
      program: string,
      args: string[],
      options?: import("../../src/services/process").ProcessOptions,
    ) =>
      // The client listing is built at import, before a test sets its fixture.
      Effect.suspend(() => {
        if (program !== "tmux")
          return actual.execProcess(program, args, options);
        if (!state.executable)
          return Effect.die(new Error("Missing isolated tmux fixture"));
        return actual.execProcess(state.executable, args, options);
      }),
  };
});

const tmuxPath = Bun.which("tmux");
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

describe("tmux client metadata", () => {
  test("preserves control clients without a tty and rejects missing identity", () => {
    expect(parseTmuxClients("main\t/socket|1|2\tclient-3\t\t3\t4\n")).toEqual([
      {
        tty: "",
        session: "main",
        server: "/socket|1|2",
        name: "client-3",
        pid: "3",
        created: "4",
      },
    ]);
    expect(parseTmuxClients("")).toEqual([]);
    expect(parseTmuxClients("main\t/dev/tty\n")).toEqual([]);
  });
});

test.skipIf(!tmuxPath)(
  "client actions reach only the observed connection",
  async ({ tempDir }) => {
    const executable = join(tempDir, "tmux");
    await Bun.write(
      executable,
      `#!/bin/sh\nexec ${quote(tmuxPath ?? "")} -S ${quote(join(tempDir, "server.sock"))} -f /dev/null "$@"\n`,
    );
    await chmod(executable, 0o755);
    state.executable = executable;
    const env = { ...process.env, TMUX: "", TERM: "xterm-256color" };
    const processes: Bun.Subprocess[] = [];
    const terminals: Bun.Terminal[] = [];
    function openTerminal() {
      const terminal = new Bun.Terminal({ cols: 80, rows: 24, data() {} });
      terminals.push(terminal);
      return terminal;
    }
    async function command(...args: string[]) {
      const child = Bun.spawn([executable, ...args], {
        stdout: "pipe",
        stderr: "pipe",
        env,
      });
      const [stderr, code] = await Promise.all([
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(`Isolated tmux ${args[0]}: ${stderr}`);
    }
    const tmux = await runBunPromise(makeTmuxService());
    const clients = () => runBunPromise(tmux.listClients);
    async function attach(
      terminal: Bun.Terminal,
    ): Promise<[Bun.Subprocess, TmuxClient]> {
      const child = Bun.spawn([executable, "attach-session", "-t", "=first"], {
        terminal,
        env,
      });
      processes.push(child);
      const client = await vi.waitFor(async () => {
        const found = (await clients()).find(
          ({ pid }) => pid === String(child.pid),
        );
        if (!found) throw new Error("Client is not attached yet");
        return found;
      });
      return [child, client];
    }
    try {
      await command("new-session", "-d", "-s", "first");
      await command("new-session", "-d", "-s", "second");
      expect(await clients()).toEqual([]);

      const shared = openTerminal();
      const [original, client] = await attach(shared);
      expect(client.session).toBe("first");
      await runBunPromise(tmux.switchClientToPane(client, "=second:"));
      expect((await clients()).map(({ session }) => session)).toEqual([
        "second",
      ]);

      // A replacement connection can reuse the observed tty.
      for (const stale of [
        { ...client, pid: "9999999" },
        { ...client, created: "1" },
        { ...client, server: "/other|1|2" },
      ])
        await expect(
          runBunPromise(tmuxClientAction(stale, "=first:")),
        ).rejects.toThrow("disappeared");
      expect((await clients())[0]?.session).toBe("second");

      // tmux resolves a shared tty to the older suspended client, so an action
      // on the visible one must not be redirected to it.
      await command("suspend-client", "-t", client.name ?? "");
      const [visible, visibleClient] = await attach(shared);
      await expect(
        runBunPromise(tmuxClientAction(visibleClient, "=second:")),
      ).rejects.toThrow("shadowed");
      await expect(
        runBunPromise(tmuxClientAction(visibleClient)),
      ).rejects.toThrow("shadowed");
      expect((await clients()).map(({ session }) => session)).toEqual([
        "first",
      ]);
      // SIGKILL also ends the suspended client.
      for (const child of [visible, original]) {
        child.kill("SIGKILL");
        await child.exited;
      }

      const [last, lastClient] = await attach(openTerminal());
      await runBunPromise(tmux.detachClient(lastClient));
      await last.exited;
      expect(await clients()).toEqual([]);
      await expect(runBunPromise(tmuxClientAction(lastClient))).rejects.toThrow(
        "disappeared",
      );
    } finally {
      for (const child of processes) child.kill("SIGKILL");
      await Promise.all(processes.map((child) => child.exited));
      for (const terminal of terminals) terminal.close();
      await command("kill-server").catch(() => undefined);
      state.executable = "";
    }
  },
  30_000,
);
