import { it } from "@effect/vitest";
import { Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";
import { describe, expect, test, vi } from "vitest";
import { provideBunServices, runBunPromise } from "../../src/effect/runtime";
import { commandError } from "../../src/errors";
import {
  ProcessExitError,
  ProcessOutputLimitError,
} from "../../src/services/process";

type ExecProcess = typeof import("../../src/services/process").execProcess;
type ProcessResult = ReturnType<ExecProcess>;

const exec = vi.hoisted(() =>
  vi.fn<
    (
      ...args: Parameters<ExecProcess>
    ) => Effect.Effect<
      Effect.Success<ProcessResult>,
      Error,
      Effect.Services<ProcessResult>
    >
  >(),
);
vi.mock("../../src/services/process", async () => ({
  ...(await vi.importActual<typeof import("../../src/services/process")>(
    "../../src/services/process",
  )),
  execProcess: (...args: Parameters<ExecProcess>) =>
    Effect.suspend(() => exec(...args)),
}));
const { captureAgentPane, discoverAgentPanes, liveTmuxService } =
  await import("../../src/services/tmux");

describe("native pane jump preflight", { concurrent: false }, () => {
  const client = {
    server: "/socket|1|2",
    session: "main",
    name: "client-3",
    tty: "",
    pid: "3",
    created: "4",
  };
  const identity = `${client.server}\tclient-3\t\t3\t4`;
  const steps = [
    ["probe", `${client.server}\t`],
    ["sessions", "$0"],
    ["target", identity],
    ["legacy snapshot", `\tmain\t${identity}\t$0\t`],
    ["switch", ""],
  ] as const;

  it.effect.each(steps.map(([name]) => name))(
    "only read operations time out when the %s is slow",
    (slow) =>
      Effect.gen(function* () {
        const start = exec.mock.calls.length;
        for (const [name, stdout] of steps) {
          const response = Effect.succeed({ stdout, stderr: "", exitCode: 0 });
          exec.mockReturnValueOnce(
            name === slow ? Effect.delay(response, "6 seconds") : response,
          );
          if (name === slow) break;
        }
        const jump = yield* Effect.forkChild(
          provideBunServices(
            liveTmuxService.switchClientToPane(client, "$0:.%42", "5 seconds"),
          ).pipe(Effect.result),
        );
        yield* TestClock.adjust("6 seconds");
        const result = yield* Fiber.join(jump);
        const commands = exec.mock.calls
          .slice(start)
          .map(([, args]) => args?.[0]);
        if (slow === "switch") {
          expect(commands.at(-1)).toBe("switch-client");
          expect(result._tag).toBe("Success");
        } else {
          expect(commands).not.toContain("switch-client");
          expect(result).toMatchObject({
            _tag: "Failure",
            failure: { code: "tmux_error", cause: { _tag: "TimeoutError" } },
          });
        }
      }),
  );
});

const processFailure = (
  stderr: string,
  exitCode: number | null = 1,
  cause?: unknown,
) =>
  new ProcessExitError({
    command: "tmux",
    args: ["list-panes", "-a"],
    stdout: "",
    stderr,
    exitCode,
    cause,
  });

describe("tmux observation primitives", () => {
  test("current-session lookup reads the tmux environment on each execution", async () => {
    const lookup = liveTmuxService.getCurrentSession;
    const previousCalls = exec.mock.calls.length;
    try {
      vi.stubEnv("TMUX", "");
      expect(await runBunPromise(lookup)).toBeNull();
      expect(exec).toHaveBeenCalledTimes(previousCalls);

      vi.stubEnv("TMUX", "/socket,123,0");
      vi.stubEnv("TMUX_PANE", "%42");
      exec.mockReturnValueOnce(
        Effect.succeed({ stdout: "workspace\n", stderr: "", exitCode: 0 }),
      );
      expect(await runBunPromise(lookup)).toBe("workspace");
      expect(exec).toHaveBeenLastCalledWith("tmux", [
        "display-message",
        "-t",
        "%42",
        "-p",
        "#S",
      ]);

      vi.stubEnv("TMUX", "");
      expect(await runBunPromise(lookup)).toBeNull();
      expect(exec).toHaveBeenCalledTimes(previousCalls + 1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
  test("captures the live base grid without alternate/copy/scrollback flags", async () => {
    exec.mockReturnValueOnce(
      Effect.succeed({ stdout: "one\n\ntwo\n", stderr: "", exitCode: 0 }),
    );
    expect(await runBunPromise(captureAgentPane("%42"))).toBe("one\n\ntwo\n");
    expect(exec).toHaveBeenLastCalledWith(
      "tmux",
      ["capture-pane", "-p", "-t", "%42"],
      { maxOutputBytes: 256 * 1024 },
    );
  });
  test("capture failure remains an error rather than an empty screen", async () => {
    exec.mockReturnValueOnce(
      Effect.fail(commandError("tmux_error", "pane disappeared")),
    );
    await expect(runBunPromise(captureAgentPane("%42"))).rejects.toThrow(
      "pane disappeared",
    );
  });
  test("batches server-wide metadata without changing attachments or clients", async () => {
    exec.mockReturnValueOnce(
      Effect.succeed({ stdout: "", stderr: "", exitCode: 0 }),
    );
    await runBunPromise(discoverAgentPanes);
    const call = exec.mock.calls.at(-1);
    if (!call) throw new Error("Missing tmux metadata command");
    const [command, args] = call;
    if (!args) throw new Error("Missing tmux metadata arguments");
    expect(command).toBe("tmux");
    expect(args.slice(0, 3)).toEqual(["list-panes", "-a", "-F"]);
    expect(args[3]).toContain("#{start_time}");
    expect(args[3]).toContain("#{pane_pb_state}");
  });
  test("unsupported metadata is a discovery failure, not confirmed pane removal", async () => {
    exec.mockReturnValueOnce(
      Effect.succeed({ stdout: "unsupported fields", stderr: "", exitCode: 0 }),
    );
    await expect(runBunPromise(discoverAgentPanes)).rejects.toThrow(
      "metadata unavailable",
    );
  });
  test.each([
    "no server running on /tmp/tmux-501/default\n",
    "error connecting to /tmp/tmux-501/default (No such file or directory)\n",
    "error connecting to /tmp/tmux-501/default (Connection refused)\n",
  ])("absent-server exit returns an empty pane list: %s", async (stderr) => {
    exec.mockReturnValueOnce(Effect.fail(processFailure(stderr)));
    expect(await runBunPromise(discoverAgentPanes)).toEqual([]);
  });
  test.each([
    [
      "permission denied",
      processFailure(
        "error connecting to /tmp/tmux-501/default (Permission denied)",
      ),
    ],
    [
      "operation not permitted",
      processFailure(
        "error connecting to /tmp/tmux-501/default (Operation not permitted)",
      ),
    ],
    [
      "connection timeout",
      processFailure(
        "error connecting to /tmp/tmux-501/default (Connection timed out)",
      ),
    ],
    ["other exit", processFailure("unknown option: -F")],
    ["plain error", new Error("no server running on /tmp/tmux-501/default")],
    [
      "spawn failure",
      processFailure("no server running on /tmp/tmux-501/default", null),
    ],
    ["output limit", processFailure("", null, new ProcessOutputLimitError())],
    [
      "exit with output-limit cause",
      processFailure(
        "no server running on /tmp/tmux-501/default",
        1,
        new ProcessOutputLimitError(),
      ),
    ],
  ])("discovery preserves %s as a failure", async (_label, error) => {
    exec.mockReturnValueOnce(Effect.fail(error));
    const result = await runBunPromise(
      discoverAgentPanes.pipe(
        Effect.match({
          onFailure: (failure) => failure,
          onSuccess: () => undefined,
        }),
      ),
    );
    expect(result).toBe(error);
  });
  test("discovery timeout remains a failure", async () => {
    exec.mockReturnValueOnce(Effect.never);
    const result = await runBunPromise(
      discoverAgentPanes.pipe(
        Effect.match({
          onFailure: (failure) => failure,
          onSuccess: () => undefined,
        }),
      ),
    );
    expect(result).toMatchObject({ _tag: "TimeoutError" });
  });
});
