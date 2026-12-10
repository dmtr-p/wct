import { OpenTuiSubscription } from "@effect/ui-opentui";
import { Clock, Effect, FileSystem, Stream } from "effect";
import { Subscription } from "effect/ui";
import { getWctDir } from "../../services/db";
import { nextAgentExpiry } from "../agents";
import { memo } from "./memo";
import { AppMessage } from "./messages";
import type { AppModel } from "./model";
import { AgentObserver, agentSessionNames, PrHub } from "./services";

const POLL_INTERVAL = "5 seconds";
const GITHUB_POLL_INTERVAL = "120 seconds";
const ACTION_ERROR_TIMEOUT = "5 seconds";
const WATCH_DEBOUNCE = "150 millis";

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
  const agentExpiry = nextAgentExpiry(model.agents, model.agentsObservedAt);
  return [
    OpenTuiSubscription.onKeyPress((payload) =>
      AppMessage.PressedKey({
        key: payload.key,
        sequence: payload.sequence,
        ctrl: payload.ctrl,
        shift: payload.shift,
        meta: payload.meta,
        editable: payload.editable,
      }),
    ),
    OpenTuiSubscription.onResize(({ width, height }) =>
      AppMessage.ResizedTerminal({ width, height }),
    ),
    !model.quitIssued &&
      Subscription.make(
        "poll",
        Stream.tick(POLL_INTERVAL).pipe(
          Stream.drop(1),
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
      Stream.tick(GITHUB_POLL_INTERVAL).pipe(
        Stream.drop(1),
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
