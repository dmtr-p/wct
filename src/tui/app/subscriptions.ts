import { watch } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { OpenTuiSubscription } from "@effect/ui-opentui";
import { Clock, Effect, Queue, Stream } from "effect";
import { Subscription } from "effect/ui";
import { nextAgentExpiry } from "../agents";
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
  Stream.callback<void>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        try {
          return watch(directory, (_event, filename) => {
            if (
              filename &&
              (filename.endsWith(".db") || filename.endsWith("-wal"))
            )
              Queue.offerUnsafe(queue, undefined);
          });
        } catch {
          return null;
        }
      }),
      (watcher) => Effect.sync(() => watcher?.close()),
    ),
  ).pipe(Stream.debounce(WATCH_DEBOUNCE));

export function subscriptions({ model }: { readonly model: AppModel }) {
  const sessionsKey = JSON.stringify(
    agentSessionNames(model.repos, model.sessions),
  );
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
        registryChanges(join(homedir(), ".wct")).pipe(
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
