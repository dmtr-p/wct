import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { ConfigProvider, Effect } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { tuiCommand } from "../src/commands/tui";
import { runBunPromise } from "../src/effect/runtime";
import { WctCommandError } from "../src/errors";
import { withTestServices } from "./helpers/services";

afterEach(() => {
  vi.doUnmock("../src/tui/start");
  vi.resetModules();
});

describe("tui command failures", () => {
  test("maps lazy import failures to command errors", async () => {
    const failure = new Error("TUI module unavailable");
    vi.doMock("../src/tui/start", () => {
      throw failure;
    });
    const error = await runBunPromise(
      Effect.flip(withTestServices(tuiCommand)),
    );
    expect(error).toBeInstanceOf(WctCommandError);
    expect(error.code).toBe("unexpected_error");
    expect(error.cause).toBeInstanceOf(Error);
  });

  test("maps startup failures to command errors", async () => {
    const failure = new Error("Terminal unavailable");
    vi.doMock("../src/tui/start", () => ({ startTui: Effect.fail(failure) }));
    const error = await runBunPromise(
      Effect.flip(withTestServices(tuiCommand)),
    );
    expect(error).toBeInstanceOf(WctCommandError);
    expect(error.code).toBe("unexpected_error");
    expect(error.message).toBe(failure.message);
    expect(error.cause).toBe(failure);
  });

  test("awaits successful startup", async () => {
    const started = vi.fn();
    vi.doMock("../src/tui/start", () => ({
      startTui: Effect.sync(started),
    }));
    await runBunPromise(withTestServices(tuiCommand));
    expect(started).toHaveBeenCalledOnce();
  });
});

const OPENTUI_PACKAGES = ["@opentui/", "@effect/ui-opentui"];

/** Packages reachable from src/index.ts; type-only imports are dropped. */
function reachablePackages(followDynamic: boolean): Set<string> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  const packages = new Set<string>();
  const seen = new Set<string>();
  const pending = [resolve(import.meta.dirname, "../src/index.ts")];
  for (let file = pending.pop(); file; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    for (const { kind, path } of transpiler.scanImports(
      readFileSync(file, "utf8"),
    )) {
      if (kind === "dynamic-import" && !followDynamic) continue;
      if (!path.startsWith(".")) {
        packages.add(path);
        continue;
      }
      const base = resolve(dirname(file), path);
      const target = [base, `${base}.ts`, `${base}/index.ts`].find(
        (candidate) => candidate.endsWith(".ts") && existsSync(candidate),
      );
      if (target) pending.push(target);
    }
  }
  return packages;
}

const loadsOpenTui = (packages: Set<string>) =>
  [...packages].filter((name) =>
    OPENTUI_PACKAGES.some((prefix) => name.startsWith(prefix)),
  );

describe("tui lazy loading", () => {
  test("only the tui subcommand loads OpenTUI", () => {
    expect(loadsOpenTui(reachablePackages(true))).not.toEqual([]);
    expect(loadsOpenTui(reachablePackages(false))).toEqual([]);
  });
});

describe("tui renderer options", () => {
  const options = async (env: Record<string, string>) => {
    const { rendererOptions } = await import("../src/tui/start");
    return runBunPromise(
      rendererOptions.pipe(
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
        ),
      ),
    );
  };

  test("mouse reporting is on by default", async () => {
    expect(await options({})).toMatchObject({
      useMouse: true,
      enableMouseMovement: true,
      exitOnCtrlC: false,
    });
  });

  test("any nonempty WCT_DISABLE_MOUSE turns mouse reporting off", async () => {
    for (const value of ["1", "true", "no"])
      expect(await options({ WCT_DISABLE_MOUSE: value })).toMatchObject({
        useMouse: false,
        enableMouseMovement: false,
      });
    expect(await options({ WCT_DISABLE_MOUSE: "" })).toMatchObject({
      useMouse: true,
    });
  });

  test("Nerd Font icons default on unless WCT_NERD_FONT is empty", async () => {
    expect((await options({})).nerdFont).toBe(true);
    expect((await options({ WCT_NERD_FONT: "" })).nerdFont).toBe(false);
    for (const value of ["1", "true", "0"])
      expect((await options({ WCT_NERD_FONT: value })).nerdFont).toBe(true);
  });
});
