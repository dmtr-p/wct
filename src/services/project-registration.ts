import { basename, isAbsolute, resolve } from "node:path";
import type { BunServices } from "@effect/platform-bun";
import { Effect, FileSystem } from "effect";
import { loadConfig } from "../config/loader";
import { commandError, type WctError } from "../errors";
import {
  type RegistryItem,
  type RegistryRegistrationResult,
  RegistryService,
  type RegistryServiceApi,
} from "./registry-service";
import {
  WorktreeService,
  type WorktreeService as WorktreeServiceApi,
} from "./worktree-service";

export interface RegisterProjectOptions {
  path?: string;
  name?: string;
  forceRename?: boolean;
  tolerateConfigErrors?: boolean;
}

export interface RegisterProjectResult {
  item: RegistryItem;
  registration: RegistryRegistrationResult;
  repoPath: string;
  projectDisplayName: string;
}

function currentDirectory(): Effect.Effect<string, WctError> {
  return Effect.try({
    try: () => process.cwd(),
    catch: (error) =>
      commandError(
        "worktree_error",
        "Could not determine current directory",
        error,
      ),
  });
}

export function resolveProjectPath(
  path?: string,
): Effect.Effect<string, WctError, BunServices.BunServices> {
  return Effect.gen(function* () {
    const rawPath = path ?? (yield* currentDirectory());
    const resolvedPath = isAbsolute(rawPath)
      ? resolve(rawPath)
      : resolve(yield* currentDirectory(), rawPath);

    const fs = yield* FileSystem.FileSystem;
    const info = yield* Effect.mapError(fs.stat(resolvedPath), (error) =>
      commandError("invalid_options", `Invalid path: ${resolvedPath}`, error),
    );

    if (info.type !== "Directory") {
      return yield* commandError(
        "invalid_options",
        `Invalid path: ${resolvedPath}`,
      );
    }

    return resolvedPath;
  });
}

function deriveProjectDisplayName(
  repoPath: string,
  explicitName: string | undefined,
  tolerateConfigErrors: boolean,
): Effect.Effect<string, WctError, BunServices.BunServices> {
  return Effect.gen(function* () {
    if (explicitName !== undefined) {
      return explicitName;
    }

    const loadResult = yield* Effect.catch(
      Effect.mapError(loadConfig(repoPath), (error) =>
        commandError("config_error", error.message, error),
      ),
      (error) =>
        tolerateConfigErrors ? Effect.succeed(null) : Effect.fail(error),
    );

    return loadResult?.project_name ?? basename(repoPath);
  });
}

export function registerProject(
  options: RegisterProjectOptions = {},
): Effect.Effect<
  RegisterProjectResult,
  WctError,
  WorktreeServiceApi | RegistryServiceApi | BunServices.BunServices
> {
  return Effect.gen(function* () {
    const inputPath = yield* resolveProjectPath(options.path);
    const repoPath = yield* WorktreeService.use((service) =>
      service.getMainRepoPath(inputPath),
    );

    if (!repoPath) {
      return yield* commandError(
        "not_git_repo",
        `Not a git repository: ${inputPath}`,
      );
    }

    const projectDisplayName = yield* deriveProjectDisplayName(
      repoPath,
      options.name,
      options.tolerateConfigErrors ?? false,
    );

    const registration = yield* RegistryService.use((service) =>
      service.register(repoPath, projectDisplayName, {
        forceRename: options.forceRename,
      }),
    );

    return {
      item: registration.item,
      registration,
      repoPath,
      projectDisplayName: registration.item.project,
    };
  });
}
