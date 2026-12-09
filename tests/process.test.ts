import { Effect, Fiber } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runBunPromise } from "../src/effect/runtime";
import { WctCommandError } from "../src/errors";
import {
  execProcess,
  execShell,
  ProcessExitError,
  ProcessOutputLimitError,
  runProcess,
  spawnInteractive,
} from "../src/services/process";

describe("process", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });
  test("bounded output fails without retaining oversized stdout", async () => {
    let failure: unknown;
    try {
      await runBunPromise(
        execProcess(
          process.execPath,
          ["-e", 'process.stdout.write("x".repeat(300000))'],
          { maxOutputBytes: 1024 },
        ),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(ProcessExitError);
    expect((failure as ProcessExitError).cause).toBeInstanceOf(
      ProcessOutputLimitError,
    );
    expect((failure as ProcessExitError).cause).toMatchObject({
      _tag: "ProcessOutputLimitError",
      message: "Process output limit exceeded",
      name: "ProcessOutputLimitError",
    });
    expect((failure as ProcessExitError).stdout).toBe("");
  });

  test("nonzero exits preserve output in tagged errors and runProcess results", async () => {
    const args = [
      "-e",
      'process.stdout.write("out"); process.stderr.write(" err\\n"); process.exit(7)',
    ];
    const failure = await runBunPromise(
      Effect.flip(execProcess(process.execPath, args)),
    );
    expect(failure).toBeInstanceOf(ProcessExitError);
    expect(failure).toMatchObject({
      _tag: "ProcessExitError",
      name: "ProcessExitError",
      message: "err",
      command: process.execPath,
      args,
      stdout: "out",
      stderr: " err\n",
      exitCode: 7,
    });
    expect(await runBunPromise(runProcess(process.execPath, args))).toEqual({
      stdout: "out",
      stderr: " err\n",
      exitCode: 7,
      success: false,
    });
  });

  test("signal termination preserves output and reports the signal", async () => {
    const script =
      'process.stdout.write("out"); process.kill(process.pid, "SIGKILL")';
    const failure = await runBunPromise(
      Effect.flip(execProcess(process.execPath, ["-e", script])),
    );
    expect(failure).toBeInstanceOf(ProcessExitError);
    expect(failure).toMatchObject({
      stdout: "out",
      exitCode: null,
      signal: "SIGKILL",
    });
    expect(failure).not.toHaveProperty("cause");

    const silent = await runBunPromise(
      Effect.flip(
        execProcess(process.execPath, [
          "-e",
          'process.kill(process.pid, "SIGTERM")',
        ]),
      ),
    );
    expect(silent).toMatchObject({ exitCode: null, signal: "SIGTERM" });
    expect(silent.message).toBe(
      `Command terminated by signal SIGTERM: ${process.execPath} -e process.kill(process.pid, "SIGTERM")`,
    );
  });

  test("signal termination does not wait for descendants holding the pipes", async () => {
    const started = Date.now();
    const failure = await runBunPromise(
      Effect.flip(execShell("echo before; sleep 30 & kill -KILL $$")),
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(failure).toMatchObject({
      stdout: "before\n",
      exitCode: null,
      signal: "SIGKILL",
    });
  });

  test("spawnInteractive uses Bun.spawn with inherited stdio", async () => {
    const kill = vi.fn();
    const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({
      exited: Promise.resolve(0),
      exitCode: 0,
      kill,
    } as unknown as ReturnType<typeof Bun.spawn>);
    const originalSentinel = process.env.SENTINEL_TEST;
    process.env.SENTINEL_TEST = "1";

    try {
      const exitCode = await runBunPromise(
        spawnInteractive("/bin/sh", ["-c", "exit 0"], {
          cwd: "/tmp/worktree",
          env: {
            WCT_BRANCH: "main",
          },
        }),
      );

      expect(exitCode).toBe(0);
      expect(kill).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledWith(["/bin/sh", "-c", "exit 0"], {
        cwd: "/tmp/worktree",
        env: expect.objectContaining({
          WCT_BRANCH: "main",
          SENTINEL_TEST: "1",
        }),
        stdin: "inherit",
        stdout: "inherit",
        stderr: "inherit",
      });
    } finally {
      if (originalSentinel === undefined) {
        delete process.env.SENTINEL_TEST;
      } else {
        process.env.SENTINEL_TEST = originalSentinel;
      }
    }
  });

  test("spawnInteractive can replace the environment when extendEnv is false", async () => {
    const spawn = vi.spyOn(Bun, "spawn").mockReturnValue({
      exited: Promise.resolve(0),
      exitCode: 0,
    } as unknown as ReturnType<typeof Bun.spawn>);

    await runBunPromise(
      spawnInteractive("/bin/sh", [], {
        extendEnv: false,
        env: {
          WCT_BRANCH: "feature",
          EMPTY: undefined,
        },
      }),
    );

    expect(spawn).toHaveBeenCalledWith(["/bin/sh"], {
      cwd: undefined,
      env: {
        WCT_BRANCH: "feature",
      },
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
  });

  test("spawnInteractive interruption waits for the child to exit", async () => {
    const started = Promise.withResolvers<ReturnType<typeof Bun.spawn>>();
    const spawn = Bun.spawn;
    vi.spyOn(Bun, "spawn").mockImplementation((command, options) => {
      const child = spawn(command, options);
      started.resolve(child);
      return child;
    });
    const fiber = Effect.runFork(
      spawnInteractive(process.execPath, ["-e", "setInterval(() => {}, 1000)"]),
    );
    const child = await started.promise;
    let exited = false;
    void child.exited.then(() => {
      exited = true;
    });
    try {
      expect(child.exitCode).toBeNull();
      await Effect.runPromise(Fiber.interrupt(fiber));
      expect(exited).toBe(true);
      expect(child.signalCode).toBe("SIGKILL");
    } finally {
      await Effect.runPromise(Fiber.interrupt(fiber));
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await child.exited;
    }
  });

  test("spawnInteractive wraps spawn failures with their message and cause", async () => {
    const failure = new Error("Executable unavailable");
    vi.spyOn(Bun, "spawn").mockImplementation(() => {
      throw failure;
    });
    const error = await Effect.runPromise(
      Effect.flip(spawnInteractive("missing-shell")),
    );
    expect(error).toBeInstanceOf(WctCommandError);
    expect(error.code).toBe("unexpected_error");
    expect(error.message).toBe(failure.message);
    expect(error.cause).toBe(failure);
  });

  test.each([new Error("Exit unavailable"), "Exit unavailable"])(
    "spawnInteractive wraps exit rejection %s with its cause",
    async (failure) => {
      const kill = vi.fn();
      vi.spyOn(Bun, "spawn").mockReturnValue({
        // eslint-disable-next-line typescript/prefer-promise-reject-errors -- verify external non-Error rejections preserve their cause
        exited: Promise.reject(failure),
        exitCode: 1,
        signalCode: null,
        kill,
      } as unknown as ReturnType<typeof Bun.spawn>);
      const error = await Effect.runPromise(
        Effect.flip(spawnInteractive("shell")),
      );
      expect(error).toBeInstanceOf(WctCommandError);
      expect(error.code).toBe("unexpected_error");
      expect(error.message).toBe("Exit unavailable");
      expect(error.cause).toBe(failure);
      expect(kill).not.toHaveBeenCalled();
    },
  );
});
