import { BunServices } from "@effect/platform-bun";
import { OpenTuiHost } from "@effect/ui-opentui";
import { Config, Console, Effect, Layer, Terminal } from "effect";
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

/** An explicitly empty WCT_NERD_FONT selects plain Unicode icons. */
export const rendererOptions = Effect.map(
  loadRuntimeConfig(
    Config.all({
      disableMouse: Config.String("WCT_DISABLE_MOUSE").pipe(
        Config.withDefault(""),
      ),
      nerdFont: Config.String("WCT_NERD_FONT").pipe(Config.withDefault("1")),
    }),
  ),
  ({ disableMouse, nerdFont }) => ({
    nerdFont: Boolean(nerdFont),
    exitOnCtrlC: false,
    screenMode: "alternate-screen" as const,
    useMouse: !disableMouse,
    enableMouseMovement: !disableMouse,
  }),
);

/**
 * Run the TUI until it quits. Quit drains mutations before destroying the
 * renderer, so reports print after the terminal is restored.
 */
export const startTui = Effect.gen(function* () {
  const reports: string[] = [];
  const { nerdFont, ...renderer } = yield* rendererOptions;
  const terminal = yield* Terminal.Terminal;
  // A terminal that reports no size gets the conventional 80×24.
  const width = (yield* terminal.columns) || 80;
  const height = (yield* terminal.rows) || 24;
  yield* OpenTuiHost.run(
    App,
    { width, height, nerdFont },
    {
      onEmit: (event) => {
        reports.push(event.message);
      },
      renderer,
    },
  );
  for (const message of reports) yield* Console.error(message);
}).pipe(Effect.provide(TuiLayer));
