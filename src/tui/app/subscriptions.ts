import { OpenTuiSubscription } from "@effect/ui-opentui";
import { Clock, Effect, FileSystem, Schedule, Stream } from "effect";
import { Subscription } from "effect/ui";
import { getWctDir } from "../../services/db";
import { isLiveWorkingAgent } from "../agent-view";
import { nextAgentExpiry } from "../agents";
import { prMenuOptions } from "../pr-actions";
import { derive, visibleAgentRows } from "./derive";
import { memo } from "./memo";
import { AppMessage } from "./messages";
import type { AppModel } from "./model";
import { AgentObserver, agentSessionNames, PrHub } from "./services";

const POLL_INTERVAL = "5 seconds";
const GITHUB_POLL_INTERVAL = "120 seconds";
const ACTION_ERROR_TIMEOUT = "5 seconds";
/**
 * How long repeated input must stop before it can act on a new menu screen.
 * Terminals do not mark repeated keys without protocols that tmux lacks, and
 * system settings can delay or space repeats by almost two seconds.
 */
const MENU_PAUSE = { enter: "2 seconds", click: "400 millis" } as const;
const WATCH_DEBOUNCE = "150 millis";
const agentSpinner = Subscription.make(
  "agent-spinner",
  Stream.fromSchedule(Schedule.spaced("120 millis")).pipe(
    Stream.as(AppMessage.AdvancedAgentSpinner()),
  ),
);

function showSpinner(model: AppModel) {
  if (model.loading || model.quitting) return false;
  const menu = model.prMenu?.state;
  if (menu && prMenuOptions(menu).some((option) => option.progress))
    return true;
  if (!model.agentsView || model.width < 3) return false;
  const view = derive(model).agentView;
  return visibleAgentRows(view).some((row) => {
    if (row.kind !== "agent" || row.part !== "status") return false;
    const item = view.items[row.itemIndex];
    return item !== undefined && isLiveWorkingAgent(item);
  });
}

/**
 * Registry database and WAL changes. A missing directory leaves polling to
 * cover changes.
 */
export const registryChanges = (directory: string) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      return fs.watch(directory);
    }),
  ).pipe(
    Stream.filter(({ path }) => path.endsWith(".db") || path.endsWith("-wal")),
    Stream.catch(() => Stream.empty),
    Stream.debounce(WATCH_DEBOUNCE),
  );

// Subscriptions are rebuilt after every message; scans replace these arrays.
const agentSessionsKey = memo(
  (repos: AppModel["repos"], sessions: AppModel["sessions"]) =>
    JSON.stringify(agentSessionNames(repos, sessions)),
);

export function subscriptions({ model }: { readonly model: AppModel }) {
  const sessionsKey = agentSessionsKey(model.repos, model.sessions);
  const pauses = model.prMenu?.pauses;
  const agentExpiry = nextAgentExpiry(model.agents, model.agentsObservedAt);
  return [
    OpenTuiSubscription.onKeyPress(({ key, ctrl }) =>
      AppMessage.PressedKey({ key, ctrl }),
    ),
    OpenTuiSubscription.onResize(({ width, height }) =>
      AppMessage.ResizedTerminal({ width, height }),
    ),
    !model.quitIssued &&
      Subscription.make(
        "poll",
        Stream.fromSchedule(Schedule.spaced(POLL_INTERVAL)).pipe(
          Stream.as(AppMessage.RequestedRefresh()),
        ),
      ),
    !model.quitIssued &&
      Subscription.make(
        "registry-watch",
        registryChanges(getWctDir()).pipe(
          Stream.as(AppMessage.RequestedRefresh()),
        ),
      ),
    Subscription.make(
      "pr-state",
      Stream.unwrap(
        PrHub.useSync((hub) =>
          hub.state.pipe(
            Stream.map((state) => AppMessage.ChangedPrState({ state })),
          ),
        ),
      ),
    ),
    Subscription.make(
      "pr-poll",
      Stream.fromSchedule(Schedule.spaced(GITHUB_POLL_INTERVAL)).pipe(
        Stream.as(AppMessage.RequestedPrPoll()),
      ),
    ),
    Subscription.make("agents", sessionsKey, (key) =>
      Stream.unwrap(
        AgentObserver.useSync((observer) =>
          observer
            .observe(new Set<string>(JSON.parse(key) as string[]))
            .pipe(
              Stream.map((observation) =>
                AppMessage.ObservedAgents({ observation }),
              ),
            ),
        ),
      ),
    ),
    showSpinner(model) && agentSpinner,
    ...(["enter", "click"] as const).map((input) => {
      const pause = pauses?.[input] ?? null;
      return (
        pause !== null &&
        Subscription.make(`pr-menu-${input}`, pause, (id) =>
          Stream.fromEffect(
            Effect.as(
              Effect.sleep(MENU_PAUSE[input]),
              AppMessage.ResumedPrMenuInput({ id }),
            ),
          ),
        )
      );
    }),
    agentExpiry !== undefined &&
      Subscription.make("agent-expiry", agentExpiry, (deadline) =>
        Stream.fromEffect(
          Effect.gen(function* () {
            const start = yield* Clock.currentTimeMillis;
            yield* Effect.sleep(Math.max(0, deadline - start));
            const now = yield* Clock.currentTimeMillis;
            return AppMessage.AgedAgents({ now });
          }),
        ),
      ),
    model.actionError &&
      Subscription.make("action-error", model.actionError.id, (id) =>
        Stream.fromEffect(
          Effect.as(
            Effect.sleep(ACTION_ERROR_TIMEOUT),
            AppMessage.ExpiredActionError({ id }),
          ),
        ),
      ),
  ];
}
