import { Effect, Match } from "effect";
import type { CommandResult } from "../services/command-runner";
import * as logger from "../utils/logger";

export const reportCommandResult = Match.type<CommandResult>().pipe(
  Match.tagsExhaustive({
    Succeeded: () => Effect.void,
    OptionalFailed: ({ name, error }) =>
      logger.warn(`${name} failed (optional): ${error}`),
    Failed: ({ name, error }) => logger.error(`${name} failed: ${error}`),
  }),
);
