import { Effect } from "effect";
import type { WctServices } from "../effect/services";
import { toWctError, type WctError } from "../errors";

export { tuiCommandDef as commandDef } from "../cli/command-metadata";

export const tuiCommand: Effect.Effect<void, WctError, WctServices> =
  Effect.gen(function* () {
    // Load OpenTUI and its native renderer only for this command.
    const { startTui } = yield* Effect.tryPromise({
      try: () => import("../tui/start"),
      catch: (error) => toWctError(error, "Failed to load TUI"),
    });
    // startTui owns mutation draining, terminal cleanup, and its own services.
    yield* startTui.pipe(
      Effect.mapError((error) => toWctError(error, "Failed to start TUI")),
    );
  });
