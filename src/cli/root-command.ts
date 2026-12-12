import { Effect, Option } from "effect";
import { CliError, Command } from "effect/cli";
import { cdCommand } from "../commands/cd";
import { closeCommand } from "../commands/close";
import { downCommand } from "../commands/down";
import { initCommand } from "../commands/init";
import { listCommand } from "../commands/list";
import { openCommand } from "../commands/open";
import {
  inspectOperationCommand,
  reconcileOperationCommand,
} from "../commands/operations";
import {
  projectsAddCommand,
  projectsListCommand,
  projectsRemoveCommand,
} from "../commands/projects";
import { switchCommand } from "../commands/switch";
import { tuiCommand } from "../commands/tui";
import { upCommand } from "../commands/up";
import {
  commandConfig,
  commandDefinitions as defs,
  commandMetadata,
  operationDefinitions,
  projectDefinitions,
  repositoryOperationDefinitions,
} from "./command-metadata";
import { JsonFlag } from "./json-flag";

function validateWorkspaceTarget({
  path,
  branch,
}: {
  path: Option.Option<string>;
  branch: Option.Option<string>;
}) {
  return Option.getOrUndefined(path) && Option.getOrUndefined(branch)
    ? Effect.fail(
        new CliError.ValidationError({
          message: "--path and --branch are mutually exclusive",
        }),
      )
    : Effect.void;
}

const cdCliCommand = Command.make(
  defs.cd.name,
  commandConfig(defs.cd),
  ({ branch }) => cdCommand(branch),
).pipe(commandMetadata(defs.cd));

const closeCliCommand = Command.make(
  defs.close.name,
  commandConfig(defs.close),
  ({ branches, yes, force, profile }) =>
    closeCommand({
      branches: [...branches],
      profile: Option.getOrUndefined(profile),
      yes,
      force,
    }),
).pipe(commandMetadata(defs.close));

const downCliCommand = Command.make(
  defs.down.name,
  commandConfig(defs.down),
  ({ path, branch, profile }) =>
    downCommand({
      profile: Option.getOrUndefined(profile),
      path: Option.getOrUndefined(path),
      branch: Option.getOrUndefined(branch),
    }),
).pipe(
  commandMetadata(defs.down),
  Command.validate((input) => validateWorkspaceTarget(input)),
);

const initCliCommand = Command.make(
  defs.init.name,
  commandConfig(defs.init),
  () => initCommand,
).pipe(commandMetadata(defs.init));

const listCliCommand = Command.make(
  defs.list.name,
  commandConfig(defs.list),
  ({ short }) => listCommand({ short }),
).pipe(commandMetadata(defs.list));

const switchCliCommand = Command.make(
  defs.switch.name,
  commandConfig(defs.switch),
  ({ branch }) => switchCommand(branch),
).pipe(commandMetadata(defs.switch));

const upCliCommand = Command.make(
  defs.up.name,
  commandConfig(defs.up),
  ({ noAttach, path, branch, profile }) =>
    upCommand({
      noAttach,
      path: Option.getOrUndefined(path),
      branch: Option.getOrUndefined(branch),
      profile: Option.getOrUndefined(profile),
    }),
).pipe(
  commandMetadata(defs.up),
  Command.validate((input) => validateWorkspaceTarget(input)),
);

const openCliCommand = Command.make(
  defs.open.name,
  commandConfig(defs.open),
  ({ branch, base, existing, noAttach, pr, profile }) =>
    openCommand({
      branch: Option.getOrUndefined(branch),
      base: Option.getOrUndefined(base),
      existing,
      noAttach,
      pr: Option.getOrUndefined(pr),
      profile: Option.getOrUndefined(profile),
    }),
).pipe(
  commandMetadata(defs.open),
  Command.validate(({ branch, base, existing, pr }) => {
    const prValue = Option.getOrUndefined(pr);
    const baseValue = Option.getOrUndefined(base);
    const message =
      prValue && Option.getOrUndefined(branch)
        ? "Cannot use --pr together with a branch argument"
        : prValue && baseValue
          ? "Cannot use --pr together with --base"
          : prValue && existing
            ? "Cannot use --pr together with --existing"
            : existing && baseValue
              ? "Options --existing and --base cannot be used together"
              : undefined;
    return message
      ? Effect.fail(new CliError.ValidationError({ message }))
      : Effect.void;
  }),
);

const projectsAddCliCommand = Command.make(
  projectDefinitions.add.name,
  commandConfig(projectDefinitions.add),
  ({ path, name }) =>
    projectsAddCommand({
      path: Option.getOrUndefined(path),
      name: Option.getOrUndefined(name),
    }),
).pipe(commandMetadata(projectDefinitions.add));

const projectsRemoveCliCommand = Command.make(
  projectDefinitions.remove.name,
  commandConfig(projectDefinitions.remove),
  ({ path }) => projectsRemoveCommand(Option.getOrUndefined(path)),
).pipe(commandMetadata(projectDefinitions.remove));

const projectsListCliCommand = Command.make(
  projectDefinitions.list.name,
  commandConfig(projectDefinitions.list),
  () => projectsListCommand,
).pipe(commandMetadata(projectDefinitions.list));

const projectsCliCommand = Command.make(defs.projects.name).pipe(
  commandMetadata(defs.projects),
  Command.withSubcommands([
    projectsAddCliCommand,
    projectsRemoveCliCommand,
    projectsListCliCommand,
  ]),
);

const operationsCliCommand = Command.make(defs.operations.name).pipe(
  commandMetadata(defs.operations),
  Command.withSubcommands([
    Command.make(
      operationDefinitions.inspect.name,
      commandConfig(operationDefinitions.inspect),
      ({ branch, repo }) =>
        inspectOperationCommand({ branch, repo: Option.getOrUndefined(repo) }),
    ).pipe(commandMetadata(operationDefinitions.inspect)),
    Command.make(
      operationDefinitions.reconcile.name,
      commandConfig(operationDefinitions.reconcile),
      ({
        branch,
        repo,
        operation,
        generation,
        reason,
        acknowledgeUncertainSideEffects,
      }) =>
        reconcileOperationCommand({
          branch,
          repo: Option.getOrUndefined(repo),
          operation: Option.getOrUndefined(operation),
          generation: Option.getOrUndefined(generation),
          reason: Option.getOrUndefined(reason),
          acknowledgeUncertainSideEffects,
        }),
    ).pipe(commandMetadata(operationDefinitions.reconcile)),
    Command.make(
      repositoryOperationDefinitions.inspect.name,
      commandConfig(repositoryOperationDefinitions.inspect),
      ({ repo }) =>
        inspectOperationCommand(
          { branch: "repository-mutation", repo: Option.getOrUndefined(repo) },
          true,
        ),
    ).pipe(commandMetadata(repositoryOperationDefinitions.inspect)),
    Command.make(
      repositoryOperationDefinitions.reconcile.name,
      commandConfig(repositoryOperationDefinitions.reconcile),
      ({
        repo,
        operation,
        generation,
        reason,
        acknowledgeUncertainSideEffects,
      }) =>
        reconcileOperationCommand(
          {
            branch: "repository-mutation",
            repo: Option.getOrUndefined(repo),
            operation: Option.getOrUndefined(operation),
            generation: Option.getOrUndefined(generation),
            reason: Option.getOrUndefined(reason),
            acknowledgeUncertainSideEffects,
          },
          true,
        ),
    ).pipe(commandMetadata(repositoryOperationDefinitions.reconcile)),
  ]),
);

const tuiCliCommand = Command.make(
  defs.tui.name,
  commandConfig(defs.tui),
  () => tuiCommand,
).pipe(commandMetadata(defs.tui));

export const rootCommand = Command.make("wct").pipe(
  Command.withDescription("Git worktree workflow automation"),
  Command.withGlobalFlags([JsonFlag]),
  Command.withExamples([
    {
      command: "wct init",
      description: "Create a new .wct.yaml config file",
    },
    {
      command: "wct open feature-auth",
      description: "Create a worktree and launch the configured environment",
    },
    {
      command: "wct --completions fish",
      description: "Print Fish shell completions",
    },
  ]),
  Command.withSubcommands([
    cdCliCommand,
    closeCliCommand,
    downCliCommand,
    initCliCommand,
    listCliCommand,
    openCliCommand,
    projectsCliCommand,
    operationsCliCommand,
    switchCliCommand,
    tuiCliCommand,
    upCliCommand,
  ]),
);
