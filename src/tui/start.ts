import { BunServices } from "@effect/platform-bun";
import { OpenTuiHost } from "@effect/ui-opentui";
import { Config, Console, Effect, Layer } from "effect";
import { loadRuntimeConfig } from "../effect/config";
import { WctServicesLayer } from "../effect/services";
import { AgentService, makeAgentService } from "../services/agent-service";
import {
  LocalObservationService,
  makeLocalObservationService,
} from "../services/local-observation-service";
import { App } from "./app/App";
import { CommandsLayer } from "./app/commands";
import {
  AgentObserverLayer,
  PrHubLayer,
  TuiObservationLayer,
  WaitCancellationsLayer,
} from "./app/services";

const dependencies = Layer.mergeAll(
  Layer.effect(AgentService, makeAgentService()),
  WctServicesLayer,
).pipe(Layer.provideMerge(BunServices.layer));

const observation = Layer.effect(
  LocalObservationService,
  makeLocalObservationService,
).pipe(Layer.provideMerge(dependencies));

const tuiServices = Layer.mergeAll(
  TuiObservationLayer,
  WaitCancellationsLayer,
  PrHubLayer,
  AgentObserverLayer,
).pipe(Layer.provideMerge(observation));

/**
 * Everything the TUI needs for one invocation. Building it opens the PR
 * refresh session; closing it ends observation after the renderer is gone.
 */
export const TuiLayer = CommandsLayer.pipe(Layer.provideMerge(tuiServices));

/**
 * Run the TUI until it quits. Quit drains mutations before destroying the
 * renderer, so reports print after the terminal is restored.
 */
export const startTui = Effect.gen(function* () {
  const reports: string[] = [];
  // Any nonempty value disables mouse reporting.
  const useMouse = !(yield* loadRuntimeConfig(
    Config.String("WCT_DISABLE_MOUSE").pipe(Config.withDefault("")),
  ));
  yield* OpenTuiHost.run(
    App,
    {
      width: process.stdout.columns || 80,
      height: process.stdout.rows || 24,
    },
    {
      onEmit: (event) => {
        reports.push(event.message);
      },
      renderer: {
        exitOnCtrlC: false,
        screenMode: "alternate-screen",
        useMouse,
        enableMouseMovement: useMouse,
      },
    },
  );
  for (const message of reports) yield* Console.error(message);
}).pipe(Effect.provide(TuiLayer));
