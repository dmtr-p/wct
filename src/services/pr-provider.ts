import type { BunServices } from "@effect/platform-bun";
import { Effect, type Semaphore } from "effect";
import { commandError, type WctError } from "../errors";
import { execProcess } from "./process";

export interface FetchRemote {
  name: string;
  url: string;
}

export interface PrProvider {
  matchesRemote: (url: string) => boolean;
  resolveRemote?: (
    remotes: readonly FetchRemote[],
    cwd?: string,
  ) => Effect.Effect<
    FetchRemote | undefined,
    WctError,
    BunServices.BunServices
  >;
}

export function selectPrProvider<P extends PrProvider>(
  providers: readonly P[],
  cwd?: string,
  remoteReads?: Semaphore.Semaphore,
) {
  return Effect.gen(function* () {
    const read = execProcess("git", ["remote", "-v"], {
      ...(cwd ? { cwd } : {}),
      forceKillAfter: "1 second",
    }).pipe(
      Effect.timeout("5 seconds"),
      Effect.mapError((error) =>
        commandError("pr_error", "Unable to inspect Git remotes", error),
      ),
    );
    const { stdout } = yield* remoteReads ? remoteReads.withPermit(read) : read;
    const remotes = stdout.split("\n").flatMap((line) => {
      const [, name, url] =
        /^(\S+)\s+(\S+)\s+\(fetch\)(?:\s|$)/.exec(line) ?? [];
      return name && url ? [{ name, url }] : [];
    });
    if (!remotes.length) return undefined;
    // Prefer a direct match before consulting any provider's local configuration.
    for (const provider of providers) {
      const remote = remotes.find(({ url }) => provider.matchesRemote(url));
      if (remote) return { provider, remote };
    }
    for (const provider of providers) {
      if (!provider.resolveRemote) continue;
      const remote = yield* provider.resolveRemote(remotes, cwd);
      if (remote) return { provider, remote };
    }
    return undefined;
  });
}
