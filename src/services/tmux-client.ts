import { type Duration, Effect, Schema } from "effect";
import { commandError } from "../errors";
import { execProcess } from "./process";

export const TmuxClient = Schema.Struct({
  tty: Schema.String,
  session: Schema.String,
  name: Schema.String,
  pid: Schema.String,
  created: Schema.String,
  server: Schema.String,
});
export type TmuxClient = typeof TmuxClient.Type;

const IDENTITY_FORMAT =
  "#{socket_path}|#{pid}|#{start_time}\t#{client_name}\t#{client_tty}\t#{client_pid}\t#{client_created}";
const CLIENTS_FORMAT = `#{client_session}\t${IDENTITY_FORMAT}\t#{client_flags}`;
const STALE = "wct-stale";

function identity(client: TmuxClient): string {
  return [
    client.server,
    client.name,
    client.tty,
    client.pid,
    client.created,
  ].join("\t");
}

/**
 * Control-mode clients have an empty tty. Suspended clients are not visible
 * anywhere; some tmux versions list them and others omit them.
 */
export function parseTmuxClients(output: string): TmuxClient[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [session, server, name, tty, pid, created, flags] =
        line.split("\t");
      if (
        !session ||
        !server ||
        !name ||
        tty === undefined ||
        !pid ||
        !/^\d+$/.test(pid) ||
        !created ||
        !/^\d+$/.test(created) ||
        flags?.split(",").includes("suspended")
      )
        return [];
      return [{ tty, session, server, name, pid, created }];
    });
}

function tmux(args: string[]) {
  return execProcess("tmux", args, {
    maxOutputBytes: 1024 * 1024,
    forceKillAfter: "1 second",
  }).pipe(
    Effect.mapError((error) =>
      commandError("tmux_error", "Tmux client command failed", error),
    ),
  );
}

export const listTmuxClients = tmux([
  "list-clients",
  "-F",
  CLIENTS_FORMAT,
]).pipe(Effect.map(({ stdout }) => parseTmuxClients(stdout)));

const staleClient = () =>
  commandError(
    "tmux_error",
    "Tmux client disappeared; rediscover before retrying",
  );

function verifyClientTarget(client: TmuxClient) {
  return Effect.gen(function* () {
    const observed = identity(client);
    // An older suspended client on the same tty can shadow this name. Inspect
    // the actual name resolution in every session because tmux otherwise
    // substitutes a session's best client for display-message formats.
    const sessions = yield* tmux(["list-sessions", "-F", "#{session_id}"]);
    for (const session of sessions.stdout.trim().split("\n")) {
      if (!/^\$\d+$/.test(session))
        return yield* commandError(
          "tmux_error",
          "Cannot inspect tmux client target sessions",
        );
      const inspection = yield* tmux([
        "display-message",
        "-p",
        "-c",
        client.name,
        "-t",
        session,
        IDENTITY_FORMAT,
      ]);
      const value = inspection.stdout.replace(/\n$/, "");
      if (value.split("\t")[1] === client.name && value !== observed)
        return yield* commandError(
          "tmux_error",
          "Tmux client target is shadowed or replaced by another connection; detach the other client before retrying",
        );
    }
    // Keep this read last: without client loops it is the only liveness check.
    const clients = yield* listTmuxClients;
    if (!clients.some((current) => identity(current) === observed))
      return yield* staleClient();
  });
}

/**
 * Run `action` only while the client is still connected. tmux evaluates the
 * condition and the action in one command queue, so a replacement connection on
 * the same tty cannot receive it. Versions without client loops (`L:`) expand
 * the probe to nothing and run the action unconditionally.
 */
function guardedAction(client: TmuxClient, action: string[]) {
  const connected = `#{L:#{?#{==:#{client_pid} #{client_created},${client.pid} ${client.created}},1,}}`;
  return tmux([
    "if-shell",
    "-F",
    `#{?#{L:1},${connected},1}`,
    action.map((value) => `'${value.replaceAll("'", "'\\''")}'`).join(" "),
    `display-message -p ${STALE}`,
  ]).pipe(
    Effect.flatMap(({ stdout }) =>
      stdout.trim() === STALE ? Effect.fail(staleClient()) : Effect.void,
    ),
  );
}

/** Switch the observed client to `target`, or detach it when omitted. */
export function tmuxClientAction(
  client: TmuxClient,
  target?: string,
  preflightTimeout?: Duration.Input,
) {
  // Only the reads can be interrupted safely. A submitted action must drain.
  const preflight = verifyClientTarget(client);
  return (
    preflightTimeout === undefined
      ? preflight
      : Effect.timeout(preflight, preflightTimeout)
  ).pipe(
    Effect.andThen(
      guardedAction(
        client,
        target === undefined
          ? ["detach-client", "-t", client.name]
          : ["switch-client", "-c", client.name, "-t", target],
      ),
    ),
  );
}
