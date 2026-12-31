import type { TmuxClient } from "../../src/services/tmux";

export function tmuxClient(session: string, tty = "/dev/ttys001"): TmuxClient {
  return {
    tty,
    session,
    name: tty,
    pid: "100",
    created: "1",
    server: "test-server",
  };
}
