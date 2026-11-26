import { relative } from "node:path";
import { Console, Effect } from "effect";
import { JsonFlag } from "../cli/json-flag";
import type { WctServices } from "../effect/services";
import { commandError, type WctError } from "../errors";
import {
  canonicalSessionTarget,
  findWorkspaceSession,
  workspaceSessionName,
  workspaceSessionTarget,
} from "../services/session-identity";
import { TmuxService } from "../services/tmux";
import {
  formatChanges,
  formatSync,
  WorktreeService,
} from "../services/worktree-service";
import { jsonSuccess } from "../utils/json-output";
import * as logger from "../utils/logger";

export { listCommandDef as commandDef } from "../cli/command-metadata";

export function listCommand(opts?: {
  short?: boolean;
}): Effect.Effect<void, WctError, WctServices | "effect/cli/GlobalFlag/json"> {
  return Effect.gen(function* () {
    const json = yield* JsonFlag;
    const worktrees = yield* WorktreeService.use((service) =>
      service.listWorktrees(),
    );
    const nonBareWorktrees = worktrees.filter((wt) => !wt.isBare);

    if (nonBareWorktrees.length === 0) {
      if (json) {
        yield* jsonSuccess([]);
        return;
      }
      yield* logger.info("No worktrees found");
      return;
    }

    if (!json && opts?.short) {
      for (const wt of nonBareWorktrees) {
        yield* Console.log(wt.branch || "(unknown)");
      }
      return;
    }

    const [sessionsList, mainRepoPath] = yield* Effect.all(
      [
        TmuxService.use((service) => service.listSessions),
        WorktreeService.use((service) => service.getMainWorktreePath()),
      ],
      { concurrency: 1 },
    );
    const sessions = sessionsList ?? [];
    const defaultBranch = mainRepoPath
      ? yield* WorktreeService.use((service) =>
          service.getDefaultBranch(mainRepoPath),
        )
      : null;

    const cwd = process.cwd();
    const worktreeData = yield* Effect.mapError(
      Effect.forEach(
        nonBareWorktrees,
        (wt) =>
          Effect.gen(function* () {
            const branch = wt.branch || "(unknown)";
            const target = yield* canonicalSessionTarget(
              workspaceSessionTarget(
                mainRepoPath ?? worktrees[0]?.path ?? wt.path,
                wt,
              ),
            );
            const session = findWorkspaceSession(sessions, target);
            const sessionName = session?.name ?? workspaceSessionName(target);
            const statusOptions = json ? { logWarnings: false } : undefined;
            const [changesCount, syncStatus] = yield* Effect.all(
              [
                WorktreeService.use((service) =>
                  service.getChangedFileCount(wt.path, statusOptions),
                ),
                defaultBranch
                  ? WorktreeService.use((service) =>
                      service.getAheadBehind(
                        wt.path,
                        defaultBranch,
                        statusOptions,
                      ),
                    )
                  : Effect.succeed(null),
              ],
              { concurrency: 1 },
            );

            return {
              branch,
              path: relative(cwd, wt.path) || ".",
              session,
              sessionName,
              changesCount,
              syncStatus,
            };
          }),
        { concurrency: 1 },
      ),
      (error) =>
        commandError(
          "worktree_error",
          "Failed to collect worktree status",
          error,
        ),
    );

    if (json) {
      yield* jsonSuccess(
        worktreeData.map((row) => ({
          branch: row.branch,
          path: row.path,
          tmux: row.session
            ? { session: row.session.name, attached: row.session.attached }
            : null,
          changes: row.changesCount,
          sync: row.syncStatus,
        })),
      );
      return;
    }

    const styles = yield* logger.stdoutStyles;
    const rows = worktreeData.map((row) => {
      let tmux = "";
      let tmuxRaw = "";
      if (row.session) {
        if (row.session.attached) {
          tmuxRaw = `* ${row.sessionName}`;
          tmux = styles.green(tmuxRaw);
        } else {
          tmuxRaw = `  ${row.sessionName}`;
          tmux = tmuxRaw;
        }
      }

      return {
        branch: row.branch,
        path: row.path,
        tmux,
        tmuxRaw,
        changes: formatChanges(row.changesCount),
        sync: formatSync(row.syncStatus),
      };
    });

    const headers = ["BRANCH", "PATH", "TMUX", "CHANGES", "SYNC"] as const;
    const colWidths = [
      Math.max(headers[0].length, ...rows.map((row) => row.branch.length)),
      Math.max(headers[1].length, ...rows.map((row) => row.path.length)),
      Math.max(headers[2].length, ...rows.map((row) => row.tmuxRaw.length)),
      Math.max(headers[3].length, ...rows.map((row) => row.changes.length)),
      Math.max(headers[4].length, ...rows.map((row) => row.sync.length)),
    ] as const;

    const headerLine = headers
      .map((header, index) => header.padEnd(colWidths[index] as number))
      .join("  ");
    yield* Console.log(styles.bold(headerLine));

    for (const row of rows) {
      const tmuxPadded =
        row.tmux + " ".repeat(Math.max(0, colWidths[2] - row.tmuxRaw.length));

      const line = [
        row.branch.padEnd(colWidths[0]),
        row.path.padEnd(colWidths[1]),
        tmuxPadded,
        row.changes.padEnd(colWidths[3]),
        row.sync.padEnd(colWidths[4]),
      ].join("  ");
      yield* Console.log(line);
    }
  });
}
