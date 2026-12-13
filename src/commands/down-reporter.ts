import { Effect, Stdio } from "effect";
import type { WorkspaceReporter } from "../services/workspace-service";
import * as logger from "../utils/logger";
import { reportCommandResult } from "./command-result";

export function createDownHumanReporter(stdio: Stdio.Stdio): WorkspaceReporter {
  return {
    event: (event) => {
      let output: Effect.Effect<void, never, Stdio.Stdio> = Effect.void;
      if (event._tag === "ShutdownDelegated") {
        output = logger.info(
          `Shutdown continues independently; result: ${event.resultPath}`,
        );
      } else if (event._tag === "DownCommandStarted") {
        output = logger.step(event.current, event.total, `Down: ${event.name}`);
      } else if (event._tag === "DownCommandCompleted") {
        output = reportCommandResult(event.result);
      }
      return Effect.provideService(output, Stdio.Stdio, stdio);
    },
  };
}
