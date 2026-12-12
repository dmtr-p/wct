import { Effect, Stdio } from "effect";
import { JsonFlag } from "../cli/json-flag";
import type { WctServices } from "../effect/services";
import { commandError, type WctError } from "../errors";
import {
  canonicalSessionTarget,
  workspaceSessionName,
  workspaceSessionTarget,
} from "../services/session-identity";
import { TmuxService } from "../services/tmux";
import {
  type WorkspaceCloseResult,
  WorkspaceService,
} from "../services/workspace-service";
import { inspectWorkspaceTarget } from "../services/workspace-target";
import { WorktreeService } from "../services/worktree-service";
import { jsonSuccess } from "../utils/json-output";
import * as logger from "../utils/logger";
import { confirm } from "../utils/prompt";
import { createDownHumanReporter } from "./down-reporter";
import { withWorkspaceWaitReporter } from "./workspace-wait";

export interface CloseOptions {
  profile?: string;
  branches: string[];
  yes?: boolean;
  force?: boolean;
}

function confirmClose(message: string) {
  return Effect.mapError(confirm(message), (error) =>
    commandError("tmux_error", "Confirmation prompt failed", error),
  ).pipe(
    Effect.tap((accepted) => (accepted ? Effect.void : logger.info("Aborted"))),
  );
}

export function closeCommand(
  options: CloseOptions,
): Effect.Effect<void, WctError, WctServices | "effect/cli/GlobalFlag/json"> {
  return Effect.gen(function* () {
    const { branches, yes = false, force = false } = options;
    const branchQueue = [...branches];
    let deferredCurrentSessionBranch = false;
    const results: WorkspaceCloseResult[] = [];
    const json = yield* JsonFlag;
    const reporter = withWorkspaceWaitReporter(
      json ? undefined : createDownHumanReporter(yield* Stdio.Stdio),
    );

    const repo = yield* WorktreeService.use((service) => service.isGitRepo());
    if (!repo) {
      return yield* commandError("not_git_repo", "Not a git repository");
    }

    const currentSession = yield* TmuxService.use(
      (service) => service.getCurrentSession,
    );
    const mainRepoPath = yield* WorktreeService.use((service) =>
      service.getMainRepoPath(),
    );
    if (!mainRepoPath)
      return yield* commandError(
        "worktree_error",
        "Could not determine repository root",
      );

    while (branchQueue.length > 0) {
      const branch = branchQueue.shift();
      if (!branch) {
        break;
      }

      const worktree = yield* WorktreeService.use((service) =>
        service.findWorktreeByBranch(branch),
      );
      if (!worktree) {
        return yield* commandError(
          "worktree_not_found",
          `No worktree found for branch '${branch}'`,
        );
      }

      const worktreePath = worktree.path;
      const target = yield* canonicalSessionTarget(
        workspaceSessionTarget(mainRepoPath, worktree),
      );
      const confirmedTarget = yield* inspectWorkspaceTarget(
        worktreePath,
        mainRepoPath,
      );
      const sessionName =
        confirmedTarget.session?.name ?? workspaceSessionName(target);

      if (
        currentSession &&
        sessionName === currentSession &&
        branchQueue.length > 0 &&
        !deferredCurrentSessionBranch
      ) {
        if (!json) {
          yield* logger.warn(
            `Deferring branch '${branch}' because it is the current tmux session`,
          );
        }
        branchQueue.push(branch);
        deferredCurrentSessionBranch = true;
        continue;
      }

      if (!json && branches.length > 1) {
        yield* logger.info(
          `Closing branch '${branch}' (${results.length + 1}/${branches.length})`,
        );
      }

      if (!yes) {
        if (json) {
          yield* jsonSuccess([
            {
              operation: "close",
              status: "aborted",
              branch,
              worktreePath,
              sessionName,
              reason: "confirmation_declined",
            },
          ]);
          return;
        }
        if (
          !(yield* confirmClose(
            `Close worktree '${branch}' and stop tmux session '${sessionName}'?`,
          ))
        )
          return;
        if (
          currentSession === sessionName &&
          !(yield* confirmClose(
            "You are inside this tmux session. It will be stopped. Continue?",
          ))
        )
          return;
      }

      let result = yield* WorkspaceService.use((service) =>
        service.close({
          path: worktreePath,
          confirmedTarget,
          expectedTarget: target,
          force,
          ...(yes && !force ? { retryWithForce: true } : {}),
          ...(options.profile !== undefined
            ? { profile: options.profile }
            : {}),
          ...(reporter ? { reporter } : {}),
        }),
      );
      const stoppedSession = result.existed;

      if (result.status === "blocked_by_changes" && !force) {
        if (
          !yes &&
          !(yield* confirmClose(
            "Worktree has uncommitted changes. Force remove anyway?",
          ))
        )
          return;
        result = yield* WorkspaceService.use((service) =>
          service.retryCloseRemoval(result, reporter ? { reporter } : {}),
        );
      }
      if (result.status === "blocked_by_changes")
        return yield* commandError(
          "worktree_remove_failed",
          "Failed to force remove worktree with uncommitted changes.",
        );

      if (!json) {
        if (stoppedSession) {
          yield* logger.success(`Stopped tmux session '${result.sessionName}'`);
        } else {
          yield* logger.info(`No tmux session '${result.sessionName}' found`);
        }
        yield* logger.success(`Removed worktree '${branch}'`);
      }
      results.push(result);
    }

    if (json) {
      yield* jsonSuccess(results);
    }
  });
}
