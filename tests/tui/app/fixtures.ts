import { RegistrationId } from "../../../src/services/identities";
import type { WorkspaceConfirmation } from "../../../src/services/workspace-target";
import { AppMessage } from "../../../src/tui/app/messages";
import { type AppModel, initialModel } from "../../../src/tui/app/model";
import { update } from "../../../src/tui/app/update";
import type { Transition } from "../../../src/tui/app/update/transition";
import { toKeyInput } from "../../../src/tui/input/key";
import type { RepoInfo, TmuxSessionInfo } from "../../../src/tui/types";

export const REPO = "/tmp/wct-tui-test/repo";

export function repo(
  branches: readonly string[] = ["main", "feature"],
): RepoInfo {
  return {
    id: RegistrationId("registration-1"),
    repoPath: REPO,
    project: "demo",
    profileNames: [],
    worktrees: branches.map((branch, index) => ({
      branch,
      path: index === 0 ? REPO : `${REPO}-${branch}`,
      isMainWorktree: index === 0,
      changedFiles: 0,
      sync: { ahead: 0, behind: 0 },
    })),
  };
}

/** A loaded model showing `repos`, as after the first scan. */
export function loaded(
  repos: RepoInfo[] = [repo()],
  overrides: Partial<AppModel> = {},
): AppModel {
  return settle({
    ...initialModel(80, 24),
    loading: false,
    repos,
    reposSeq: 1,
    ...overrides,
  });
}

function settle(model: AppModel): AppModel {
  return update(model, AppMessage.ResizedTerminal({ width: 80, height: 24 }))
    .model;
}

const CAPTURE = "wct/tui/CaptureConfirmation";

/**
 * Answers a dialog's confirmation capture at once, as the runtime does within
 * milliseconds, and leaves it out of the returned commands.
 */
function answerCapture(transition: Transition): Transition {
  let next = transition;
  for (const command of transition.commands) {
    if (command.name !== CAPTURE) continue;
    const { modeId, target, session } = (
      command as unknown as {
        args: {
          modeId: number;
          target: WorkspaceConfirmation["target"];
          session: { name: string; id?: string; server?: string } | null;
        };
      }
    ).args;
    const answered = update(
      next.model,
      AppMessage.CapturedConfirmation({
        modeId,
        confirmation: {
          target,
          checkout: "checkout",
          registration: null,
          configFiles: "config",
          session,
        },
        error: null,
      }),
    );
    next = {
      model: answered.model,
      commands: [...next.commands, ...answered.commands],
    };
  }
  return {
    model: next.model,
    commands: next.commands.filter((command) => command.name !== CAPTURE),
  };
}

export function send(model: AppModel, ...messages: AppMessage[]): Transition {
  let transition: Transition = { model, commands: [] };
  for (const message of messages) {
    const next = answerCapture(update(transition.model, message));
    transition = {
      model: next.model,
      commands: [...transition.commands, ...next.commands],
    };
  }
  return transition;
}

const NAMED: Record<string, string> = {
  up: "up",
  down: "down",
  left: "left",
  right: "right",
  enter: "return",
  escape: "escape",
  space: "space",
  delete: "delete",
};

/** A key press as the OpenTUI host reports it. */
export function key(
  name: string,
  modifiers: { ctrl?: boolean; shift?: boolean } = {},
): AppMessage {
  const value = NAMED[name] ?? name;
  return AppMessage.PressedKey({
    key: value,
    sequence: value.length === 1 ? value : "",
    ctrl: modifiers.ctrl ?? false,
    shift: modifiers.shift ?? false,
    meta: false,
    editable: false,
  });
}

export const keys = (...names: string[]) => names.map((name) => key(name));

/** Names of the Commands a transition issued, in order. */
export function commandNames(transition: Transition): string[] {
  return transition.commands.map((command) => command.name);
}

export function commandArgs<A>(transition: Transition, name: string): A {
  const command = transition.commands.find((c) => c.name === name);
  if (!command)
    throw new Error(
      `No ${name} command in ${commandNames(transition).join(", ")}`,
    );
  return (command as unknown as { args: A }).args;
}

export function session(
  name: string,
  overrides: Partial<TmuxSessionInfo> = {},
) {
  return { name, attached: false, ...overrides } as TmuxSessionInfo;
}

export { toKeyInput };
