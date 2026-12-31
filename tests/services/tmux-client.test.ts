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

const state = vi.hoisted(() => ({
  executable: "",
  beforeAction: undefined as (() => Promise<void>) | undefined,
}));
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
        const run = actual.execProcess(state.executable, args, options);
        const beforeAction = state.beforeAction;
        if (args[0] !== "if-shell" || !beforeAction) return run;
        state.beforeAction = undefined;
        return Effect.andThen(Effect.promise(beforeAction), run);
      }),
  };
});

const tmuxPath = Bun.which("tmux");
const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

describe("tmux client metadata", () => {
  test("preserves control clients without a tty and rejects missing identity", () => {
    expect(
      parseTmuxClients(
        "main\t/socket|1|2\tclient-3\t\t3\t4\tattached,control-mode\n",
      ),
    ).toEqual([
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

  test("skips suspended clients that older tmux versions still list", () => {
    const row = "main\t/socket|1|2\t/dev/tty1\t/dev/tty1";
    expect(
      parseTmuxClients(
        `${row}\t3\t4\tattached,suspended\n${row}\t5\t6\tattached,focused\n`,
      ).map(({ pid }) => pid),
    ).toEqual(["5"]);
  });
});

test.skipIf(!tmuxPath)(
  "client actions reach only the observed connection",
  async ({ tempDir, skip }) => {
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
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      if (code !== 0) throw new Error(`Isolated tmux ${args[0]}: ${stderr}`);
      return stdout.trim();
    }
    const tmux = await runBunPromise(makeTmuxService());
    const clients = () => runBunPromise(tmux.listClients);
    const observed = (child: Bun.Subprocess) =>
      vi.waitFor(async () => {
        const found = (await clients()).find(
          ({ pid }) => pid === String(child.pid),
        );
        if (!found) throw new Error("Client is not attached yet");
        return found;
      });
    async function attach(
      terminal: Bun.Terminal,
    ): Promise<[Bun.Subprocess, TmuxClient]> {
      const child = Bun.spawn([executable, "attach-session", "-t", "=first"], {
        terminal,
        env,
      });
      processes.push(child);
      return [child, await observed(child)];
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
        ).rejects.toThrow("replaced");
      expect((await clients())[0]?.session).toBe("second");

      // tmux resolves a shared tty to the older suspended client, so an action
      // on the visible one must not be redirected to it.
      await command("suspend-client", "-t", client.name);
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

      // Control-mode clients have no tty and are addressed by name.
      const control = Bun.spawn(
        [executable, "-C", "attach-session", "-t", "=first"],
        { stdin: "pipe", stdout: "ignore", stderr: "ignore", env },
      );
      processes.push(control);
      const controlClient = await observed(control);
      expect(controlClient.tty).toBe("");
      await runBunPromise(tmux.switchClientToPane(controlClient, "=second:"));
      expect((await clients())[0]?.session).toBe("second");
      await runBunPromise(tmux.detachClient(controlClient));
      await control.exited;

      // The connection can be replaced after the preflight reads.
      const reused = openTerminal();
      const [replaced, replacedClient] = await attach(reused);
      if (!(await command("display-message", "-p", "#{L:1}")))
        skip("Installed tmux has no client loops to guard the action");
      let replacement: Bun.Subprocess | undefined;
      state.beforeAction = async () => {
        [replacement] = await attach(reused);
        replaced.kill("SIGKILL");
        await replaced.exited;
        await vi.waitFor(async () => expect(await clients()).toHaveLength(1));
      };
      await expect(
        runBunPromise(tmuxClientAction(replacedClient, "=second:")),
      ).rejects.toThrow("disappeared");
      expect(state.beforeAction).toBeUndefined();
      expect(
        (await clients()).map(({ pid, session }) => [pid, session]),
      ).toEqual([[String(replacement?.pid), "first"]]);
    } finally {
      state.beforeAction = undefined;
      for (const child of processes) child.kill("SIGKILL");
      await Promise.all(processes.map((child) => child.exited));
      for (const terminal of terminals) terminal.close();
      await command("kill-server").catch(() => undefined);
      state.executable = "";
    }
  },
  30_000,
);
