import { type Duration, Effect, Schema } from "effect";
import { commandError } from "../errors";
import { execProcess } from "./process";

export const TmuxClient = Schema.Struct({
  tty: Schema.String,
  session: Schema.String,
  name: Schema.optional(Schema.String),
  pid: Schema.optional(Schema.String),
  created: Schema.optional(Schema.String),
  server: Schema.optional(Schema.String),
});
export type TmuxClient = typeof TmuxClient.Type;

const IDENTITY_FORMAT =
  "#{socket_path}|#{pid}|#{start_time}\t#{client_name}\t#{client_tty}\t#{client_pid}\t#{client_created}";
const CLIENTS_FORMAT = `#{client_session}\t${IDENTITY_FORMAT}`;

function identity(client: TmuxClient): string | undefined {
  if (
    !client.server ||
    !client.name ||
    !/^\d+$/.test(client.pid ?? "") ||
    !/^\d+$/.test(client.created ?? "")
  )
    return undefined;
  return [
    client.server,
    client.name,
    client.tty,
    client.pid,
    client.created,
  ].join("\t");
}

/** Control-mode clients have an empty tty. */
export function parseTmuxClients(output: string): TmuxClient[] {
  return output
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      const [session, server, name, tty, pid, created] = line.split("\t");
      if (!session || tty === undefined) return [];
      const client = { tty, session, server, name, pid, created };
      return identity(client) ? [client] : [];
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

function verifyClientTarget(client: TmuxClient) {
  return Effect.gen(function* () {
    const observed = identity(client);
    const clients = yield* listTmuxClients;
    if (!clients.some((current) => identity(current) === observed))
      return yield* commandError(
        "tmux_error",
        "Tmux client disappeared; rediscover before retrying",
      );
    // An older suspended client on the same tty can shadow this name, and
    // list-clients omits it. Inspect the actual name resolution in every
    // session because tmux otherwise substitutes a session's best client for
    // display-message formats.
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
        client.name ?? client.tty,
        "-t",
        session,
        IDENTITY_FORMAT,
      ]);
      const value = inspection.stdout.replace(/\n$/, "");
      if (value.split("\t")[1] === client.name && value !== observed)
        return yield* commandError(
          "tmux_error",
          "Tmux client target is shadowed by another connection; detach the other client before retrying",
        );
    }
  });
}

/** Switch the observed client to `target`, or detach it when omitted. */
export function tmuxClientAction(
  client: TmuxClient,
  target?: string,
  preflightTimeout?: Duration.Input,
) {
  if (!identity(client))
    return Effect.fail(
      commandError("tmux_error", "An identified tmux client is required"),
    );
  const name = client.name ?? client.tty;
  // Only the reads can be interrupted safely. A submitted action must drain.
  const preflight = verifyClientTarget(client);
  return (
    preflightTimeout === undefined
      ? preflight
      : Effect.timeout(preflight, preflightTimeout)
  ).pipe(
    Effect.andThen(
      tmux(
        target === undefined
          ? ["detach-client", "-t", name]
          : ["switch-client", "-c", name, "-t", target],
      ),
    ),
    Effect.asVoid,
  );
}
