import type { BunServices } from "@effect/platform-bun";
import {
  Cache,
  Clock,
  Context,
  Data,
  Effect,
  Exit,
  Option,
  Predicate,
  Result,
  Semaphore,
} from "effect";
import {
  captureBunService,
  type ServiceImplementation,
} from "../effect/service-context";
import {
  commandError,
  toWctError,
  WctCommandError,
  type WctError,
} from "../errors";
import { graphQlAliasError, queryGitHub } from "./github-graphql";
import { type PrProvider, selectPrProvider } from "./pr-provider";
import { execProcess, getProcessErrorMessage, runProcess } from "./process";
import { withRepositoryMutation } from "./repository-mutation";

const GITHUB_PR_URL_PATTERN =
  /^https?:\/\/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)\/?$/;

export interface PrInfo {
  branch: string;
  prNumber: number;
  isCrossRepository: boolean;
  headOwner?: string;
  headRepo?: string;
}

export interface RawPrResult {
  number: number;
  raw: unknown;
  error: string | null;
}

export interface BranchPrResult {
  nodes: unknown[];
  error?: string;
  truncated?: boolean;
}

export interface GitHubService {
  supportsRepository: (
    cwd?: string,
    refresh?: boolean,
  ) => Effect.Effect<boolean, WctError>;
  isGhInstalled: Effect.Effect<boolean, WctError>;
  resolvePr: (
    prNumber: number,
    cwd?: string,
    baseRepository?: string,
  ) => Effect.Effect<PrInfo, WctError>;
  addForkRemote: (
    remoteName: string,
    owner: string,
    repo: string,
    cwd?: string,
  ) => Effect.Effect<void, WctError>;
  fetchBranch: (
    branch: string,
    remote?: string,
    cwd?: string,
  ) => Effect.Effect<void, WctError>;
  resolveBaseRepo: (cwd: string) => Effect.Effect<string, WctError>;
  listOpenPrs: (
    cwd: string,
    baseRepository: string,
    cursor?: string,
  ) => Effect.Effect<{ nodes: unknown[]; cursor?: string }, WctError>;
  listBranchPrs: (
    cwd: string,
    baseRepository: string,
    branches: readonly string[],
    openOnly?: ReadonlySet<string>,
  ) => Effect.Effect<Map<string, BranchPrResult>, WctError>;
  getRawPrs: (
    cwd: string,
    baseRepository: string,
    numbers: readonly number[],
  ) => Effect.Effect<RawPrResult[], WctError>;
  findRemoteForRepo: (
    owner: string,
    repo: string,
    cwd?: string,
    branch?: string,
  ) => Effect.Effect<string | null, WctError>;
  /** A URL identifies the base repository even for an external PR. */
  openPrInBrowser: (
    repoPath: string,
    number: number,
    url?: string,
  ) => Effect.Effect<void, WctError>;
}

export const GitHubService =
  Context.Service<GitHubService>("wct/GitHubService");

function extractShellError(error: unknown): string {
  return getProcessErrorMessage(error);
}

export function parsePrArg(value: string): number | null {
  const asNumber = Number(value);
  if (Number.isInteger(asNumber) && asNumber > 0) {
    return asNumber;
  }

  const match = value.match(GITHUB_PR_URL_PATTERN);
  if (match) {
    return Number(match[1]);
  }

  return null;
}

const GITHUB_REMOTE_PATTERN =
  /^(?:(?:[\w.-]+@)?(?:ssh\.)?github\.com:\/?|(?:https?|ssh|git|git\+ssh|ssh\+git):\/\/(?:[^/@\s]+@)?(?:(?:www|ssh)\.)?github\.com(?::\d+)?\/)([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i;

export function parseRemoteOwnerRepo(
  url: string,
): { owner: string; repo: string } | null {
  const match = url.match(GITHUB_REMOTE_PATTERN);
  if (match?.[1] && match[2]) return { owner: match[1], repo: match[2] };
  return null;
}

class SshTarget extends Data.Class<{
  host: string;
  port: string | undefined;
  cwd: string | undefined;
}> {}

function sshRemote(url: string, cwd?: string) {
  const normalized = url.replace(/^(?:git\+ssh|ssh\+git):\/\//i, "ssh://");
  const match = normalized.startsWith("ssh://")
    ? /^ssh:\/\/((?:\w[\w.-]*@)?\w[\w.-]*)(?::(\d+))?\/([^/]+\/[^/]+)\/?$/.exec(
        normalized,
      )
    : /^((?:\w[\w.-]*@)?\w[\w.-]*):\/?([^/]+\/[^/]+)\/?$/.exec(url);
  if (!match) return;
  const host = match[1];
  const path = match.at(-1);
  if (!host || !path) return;
  const port = match.length === 4 ? match[2] : undefined;
  return { target: new SshTarget({ host, port, cwd }), path };
}

function isGitHubSshTarget({ host, port, cwd }: SshTarget) {
  return execProcess("ssh", ["-G", ...(port ? ["-p", port] : []), host], {
    ...(cwd ? { cwd } : {}),
    forceKillAfter: "1 second",
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.map(({ stdout }) =>
      /^hostname (?:ssh\.)?github\.com$/im.test(stdout),
    ),
    Effect.mapError((error) =>
      commandError("pr_error", "Unable to inspect SSH configuration", error),
    ),
  );
}

function githubSupport(
  lookup: (
    target: SshTarget,
    refresh: boolean,
  ) => ReturnType<typeof isGitHubSshTarget>,
  remoteReads?: Semaphore.Semaphore,
) {
  return (cwd?: string, refresh = false) => {
    const provider: PrProvider = {
      matchesRemote: (url) => parseRemoteOwnerRepo(url) !== null,
      resolveRemote: (remotes, cwd) =>
        Effect.gen(function* () {
          let failure: WctError | undefined;
          const checked = new Set<string>();
          for (const remote of remotes) {
            const ssh = sshRemote(remote.url, cwd);
            if (!ssh) continue;
            const key = ssh.target.host + ":" + (ssh.target.port ?? "");
            if (checked.has(key)) continue;
            checked.add(key);
            const result = yield* Effect.result(lookup(ssh.target, refresh));
            if (Result.isFailure(result)) failure ??= result.failure;
            else if (result.success) return remote;
          }
          if (failure) return yield* failure;
          return undefined;
        }),
    };
    return Effect.map(
      selectPrProvider([provider], cwd, remoteReads),
      (match) => match?.provider === provider,
    );
  };
}

export function requireGitHubRemote(github: GitHubService, cwd?: string) {
  return Effect.flatMap(github.supportsRepository(cwd), (supported) =>
    supported
      ? Effect.void
      : Effect.fail(
          commandError("pr_error", "No GitHub fetch remote configured"),
        ),
  );
}

export function findMatchingRemote(
  remoteOutput: string,
  owner: string,
  repo: string,
): string | null {
  const lowerOwner = owner.toLowerCase();
  const lowerRepo = repo.toLowerCase();
  let bestMatch: string | null = null;

  for (const line of remoteOutput.split("\n")) {
    const parts = line.split(/\s+/);
    const [name, url, fetchTag] = parts;
    if (name && url && fetchTag === "(fetch)") {
      const parsed = parseRemoteOwnerRepo(url);
      if (
        parsed &&
        parsed.owner.toLowerCase() === lowerOwner &&
        parsed.repo.toLowerCase() === lowerRepo
      ) {
        if (name === "origin") return "origin";
        if (name === "upstream" && bestMatch !== "origin") bestMatch = name;
        bestMatch ??= name;
      }
    }
  }
  return bestMatch;
}

// Only consult OpenSSH for matching repository paths. Even a local
// `ssh -G` can run commands from the user's Match exec configuration.
function findSshAliasRemote(
  output: string,
  owner: string,
  repo: string,
  cwd?: string,
) {
  return Effect.gen(function* () {
    const expected = `${owner}/${repo}`.toLowerCase();
    for (const line of output.split("\n")) {
      const [name, url, tag] = line.split(/\s+/);
      if (!name || !url || tag !== "(fetch)") continue;
      const ssh = sshRemote(url, cwd);
      if (!ssh || ssh.path.toLowerCase().replace(/\.git$/, "") !== expected)
        continue;
      if (
        yield* Effect.orElseSucceed(isGitHubSshTarget(ssh.target), () => false)
      )
        return name;
    }
    return null;
  });
}

function detectRemoteUrl(owner: string, repo: string, cwd?: string) {
  return Effect.gen(function* () {
    const originUrl = yield* Effect.orElseSucceed(
      execProcess(
        "git",
        ["remote", "get-url", "origin"],
        cwd ? { cwd } : undefined,
      ).pipe(Effect.map((result) => result.stdout.trim())),
      () => null,
    );

    if (
      originUrl &&
      (originUrl.startsWith("git@") || originUrl.includes("ssh://"))
    ) {
      return `git@github.com:${owner}/${repo}.git`;
    }

    return `https://github.com/${owner}/${repo}.git`;
  });
}

export const GITHUB_PR_JSON_FIELDS =
  "id,number,title,state,url,isDraft,reviewDecision,mergeable,mergeStateStatus,headRefName,headRefOid,headRepository,headRepositoryOwner,baseRefName,updatedAt";

const DISCOVERY_GRAPHQL_FIELDS =
  "id number title state url isDraft reviewDecision mergeable mergeStateStatus headRefName headRefOid headRepository { nameWithOwner name } headRepositoryOwner { login } baseRefName updatedAt";

function readPage(cwd: string, baseRepository: string, cursor?: string) {
  return Effect.gen(function* () {
    const [owner, repo] = baseRepository.split("/");
    if (!owner || !repo)
      return yield* commandError("pr_error", "Invalid base repository");
    const response = yield* queryDiscovery(
      cwd,
      (retries) =>
        `query($endCursor: String) { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { pullRequests(first: ${100 / 2 ** retries}, after: $endCursor, states: [OPEN], orderBy: { field: CREATED_AT, direction: DESC }) { nodes { number title state headRefName } pageInfo { hasNextPage endCursor } } } }`,
      cursor ? { endCursor: cursor } : {},
    );
    const failure =
      response.transportError ?? graphQlAliasError(response, "pullRequests");
    if (failure) return yield* commandError("pr_error", failure);
    const connection = prConnection(response.repository.pullRequests);
    if (!connection)
      return yield* commandError("pr_error", "Incomplete PR page");
    const { nodes, hasNextPage, endCursor: next } = connection;
    if (
      hasNextPage &&
      (typeof next !== "string" || !next.trim() || next === cursor)
    )
      return yield* commandError("pr_error", "Incomplete PR pagination");
    return { nodes, cursor: hasNextPage ? next : undefined };
  });
}

function prConnection(value: unknown) {
  const connection = value as {
    nodes?: unknown[];
    pageInfo?: { hasNextPage?: boolean; endCursor?: string };
  } | null;
  if (
    !Array.isArray(connection?.nodes) ||
    typeof connection.pageInfo?.hasNextPage !== "boolean"
  )
    return null;
  return {
    nodes: connection.nodes,
    hasNextPage: connection.pageInfo.hasNextPage,
    endCursor: connection.pageInfo.endCursor,
  };
}

function queryDiscovery(
  cwd: string,
  build: (attempt: number) => string,
  fields: Record<string, string> = {},
) {
  return Effect.gen(function* () {
    for (let retries = 0; ; retries++) {
      const attempt = yield* Effect.result(
        queryGitHub(cwd, build(retries), fields),
      );
      const message = Result.isFailure(attempt)
        ? attempt.failure.message
        : attempt.success.transportError;
      if (retries < 2 && message && /\bHTTP (502|503|504)\b/i.test(message)) {
        yield* Effect.sleep((retries + 1) * 1000);
        continue;
      }
      if (Result.isFailure(attempt)) return yield* attempt.failure;
      return attempt.success;
    }
  });
}

function listBranchPrsImpl(
  cwd: string,
  baseRepository: string,
  branches: readonly string[],
  openOnly: ReadonlySet<string> = new Set(),
) {
  return Effect.gen(function* () {
    const [owner, repo] = baseRepository.split("/");
    if (!owner || !repo || branches.some((branch) => !branch.trim()))
      return yield* commandError("pr_error", "Invalid PR branch lookup");
    const results = new Map<string, BranchPrResult>();
    const read = (
      heads: readonly string[],
      partial?: ReadonlyMap<string, unknown[]>,
    ) =>
      Effect.gen(function* () {
        const onlyOpen = (head: string) =>
          partial !== undefined || openOnly.has(head);
        const followUp = new Map<string, unknown[]>();
        const aliases = heads.map(
          (head, i) =>
            `b${i}: pullRequests(first: 20, headRefName: ${JSON.stringify(head)}, ${onlyOpen(head) ? "states: [OPEN]," : ""} orderBy: { field: UPDATED_AT, direction: DESC }) { nodes { ${DISCOVERY_GRAPHQL_FIELDS} } pageInfo { hasNextPage } }`,
        );
        const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${aliases.join(" ")} } }`;
        const attempt = yield* Effect.result(queryDiscovery(cwd, () => query));
        if (Result.isFailure(attempt)) {
          const error = attempt.failure;
          if (
            error instanceof WctCommandError &&
            error.code === "workspace_coordination_error"
          )
            return yield* error;
          for (const head of heads)
            results.set(head, { nodes: [], error: extractShellError(error) });
          return followUp;
        }
        const response = attempt.success;
        for (const [i, head] of heads.entries()) {
          const alias = `b${i}`;
          const connection = prConnection(response.repository[alias]);
          const failure = graphQlAliasError(response, alias);
          if (failure || !connection) {
            results.set(head, {
              nodes: [],
              error:
                failure ??
                response.transportError ??
                "Incomplete branch PR data",
            });
            continue;
          }
          const { nodes, hasNextPage } = connection;
          if (!onlyOpen(head) && hasNextPage) {
            followUp.set(head, nodes);
            continue;
          }
          // A missing PR may have closed between queries. Only a complete
          // open result can rule out candidates from the first page.
          const earlier = partial?.get(head);
          const retained = hasNextPage
            ? earlier
            : earlier?.filter(
                (node) =>
                  !Predicate.hasProperty(node, "state") ||
                  node.state !== "OPEN",
              );
          results.set(head, {
            nodes: retained ? [...retained, ...nodes] : nodes,
            truncated: hasNextPage,
          });
        }
        return followUp;
      });
    const completed = yield* Effect.gen(function* () {
      for (let start = 0; start < branches.length; start += 5) {
        const batch = branches.slice(start, start + 5);
        const partial = yield* read(batch);
        if (partial.size) yield* read([...partial.keys()], partial);
      }
    }).pipe(Effect.timeoutOption("10 minutes"));
    if (Option.isNone(completed)) {
      for (const branch of branches)
        if (!results.has(branch))
          results.set(branch, {
            nodes: [],
            error: "Branch PR lookup timed out",
          });
    }
    return results;
  });
}

function getRawPrsImpl(
  cwd: string,
  baseRepository: string,
  numbers: readonly number[],
) {
  return Effect.gen(function* () {
    const [owner, repo] = baseRepository.split("/");
    if (
      !owner ||
      !repo ||
      numbers.some((number) => !Number.isSafeInteger(number) || number < 1)
    )
      return yield* commandError("pr_error", "Invalid PR identities");
    const deadline = (yield* Clock.currentTimeMillis) + 10 * 60_000;
    const result: RawPrResult[] = [];
    for (let start = 0; start < numbers.length; start += 20) {
      const batch = numbers.slice(start, start + 20);
      const aliases = batch
        .map(
          (number, index) =>
            `p${index}: pullRequest(number: ${number}) { ${DISCOVERY_GRAPHQL_FIELDS} baseRepository { nameWithOwner } }`,
        )
        .join(" ");
      const query = `query { repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) { ${aliases} } }`;
      const fetched = yield* Effect.gen(function* () {
        const batchResult: RawPrResult[] = [];
        const remaining = deadline - (yield* Clock.currentTimeMillis);
        if (remaining <= 0)
          return yield* commandError(
            "pr_error",
            "PR batch work deadline exceeded",
          );
        const parsed = yield* queryGitHub(cwd, query).pipe(
          Effect.timeout(remaining),
        );
        for (const [index, number] of batch.entries()) {
          const alias = `p${index}`;
          const failure = graphQlAliasError(parsed, alias);
          const raw = parsed.repository[alias] as
            | { number?: number; baseRepository?: { nameWithOwner?: string } }
            | null
            | undefined;
          const error =
            failure ??
            (raw?.number !== number ||
            raw.baseRepository?.nameWithOwner?.toLowerCase() !==
              baseRepository.toLowerCase()
              ? (parsed.transportError ?? "Incomplete PR batch response")
              : null);
          batchResult.push({ number, raw, error });
        }
        return batchResult;
      }).pipe(
        Effect.catch((error) =>
          Effect.succeed(
            batch.map((number) => ({
              number,
              raw: null,
              error: extractShellError(error),
            })),
          ),
        ),
      );
      result.push(...fetched);
    }
    return result;
  });
}

export type GitHubServiceImplementation = ServiceImplementation<
  GitHubService,
  BunServices.BunServices
>;

export const liveGitHubService: GitHubServiceImplementation = {
  supportsRepository: githubSupport(isGitHubSshTarget),
  openPrInBrowser: (repoPath, number, url) => {
    // gh pr view resolves the canonical PR URL and drops review fragments.
    const review =
      url &&
      /^https:\/\/[\w.-]+(?::\d+)?\/[\w.-]+\/[\w.-]+\/pull\/\d+#pullrequestreview-\d+$/.test(
        url,
      );
    const target = review ? url.split("#")[0] : url;
    const openPr = execProcess(
      "gh",
      ["pr", "view", "--web", target || String(number)],
      { cwd: repoPath },
    ).pipe(Effect.asVoid);
    // Leave browser commands with flags or placeholders to gh. Never invoke a shell.
    const configured = process.env.GH_BROWSER || process.env.BROWSER;
    const opener = configured
      ? Bun.which(configured)
      : process.platform === "darwin"
        ? "open"
        : "xdg-open";
    const command =
      review && opener
        ? Effect.tryPromise(() => {
            // The opener may be the browser itself. Observe startup failures
            // without tying the browser's lifetime to the TUI or its timeout.
            const child = Bun.spawn([opener, url], {
              cwd: repoPath,
              detached: true,
              stdio: ["ignore", "ignore", "ignore"],
            });
            child.unref();
            return child.exited;
          }).pipe(
            Effect.timeoutOption("1 second"),
            Effect.matchEffect({
              onFailure: () => openPr,
              onSuccess: (exit) =>
                Option.isSome(exit) && exit.value !== 0 ? openPr : Effect.void,
            }),
          )
        : openPr;
    return command.pipe(
      Effect.timeout("30 seconds"),
      Effect.mapError((error) =>
        commandError(
          "pr_error",
          `Failed to open PR #${number}: ${extractShellError(error)}`,
          error,
        ),
      ),
    );
  },
  isGhInstalled: runProcess("gh", ["--version"]).pipe(
    Effect.timeout("2 minutes"),
    Effect.mapError((error) =>
      commandError("pr_error", extractShellError(error), error),
    ),
    Effect.map((r) => r.success),
  ),
  resolvePr: (prNumber, cwd, baseRepository) =>
    Effect.mapError(
      Effect.gen(function* () {
        const result = yield* execProcess(
          "gh",
          [
            "pr",
            "view",
            String(prNumber),
            ...(baseRepository ? ["--repo", baseRepository] : []),
            "--json",
            "headRefName,isCrossRepository,headRepositoryOwner,headRepository",
          ],
          cwd ? { cwd } : undefined,
        ).pipe(Effect.timeout("2 minutes"));
        const data = yield* Effect.try({
          try: () => JSON.parse(result.stdout.trim()),
          catch: () =>
            commandError(
              "pr_error",
              `Failed to parse PR #${prNumber} response`,
            ),
        });

        const pr: PrInfo = {
          branch: data.headRefName,
          prNumber,
          isCrossRepository: data.isCrossRepository ?? false,
        };

        pr.headOwner = data.headRepositoryOwner?.login;
        pr.headRepo = data.headRepository?.name;

        if (!pr.branch) {
          return yield* commandError(
            "pr_error",
            `PR #${prNumber} has no head branch`,
          );
        }

        return pr;
      }),
      (error) =>
        error instanceof Error && "code" in error
          ? toWctError(error)
          : commandError(
              "pr_error",
              `Failed to resolve PR #${prNumber}: ${extractShellError(error)}`,
              error,
            ),
    ),
  addForkRemote: (remoteName, owner, repo, cwd) =>
    withRepositoryMutation(
      cwd,
      Effect.gen(function* () {
        const url = yield* detectRemoteUrl(owner, repo, cwd);

        const existingRemote = yield* Effect.orElseSucceed(
          execProcess(
            "git",
            ["remote", "get-url", remoteName],
            cwd ? { cwd } : undefined,
          ).pipe(Effect.map((result) => result.stdout.trim())),
          () => null,
        );

        if (existingRemote !== null) {
          const sshUrl = `git@github.com:${owner}/${repo}.git`;
          const httpsUrl = `https://github.com/${owner}/${repo}.git`;
          if (existingRemote === sshUrl || existingRemote === httpsUrl) {
            return;
          }

          return yield* commandError(
            "pr_error",
            `Failed to add remote '${remoteName}': Remote '${remoteName}' already exists with URL '${existingRemote}' (expected ${url})`,
          );
        }

        yield* Effect.mapError(
          execProcess(
            "git",
            ["remote", "add", remoteName, url],
            cwd ? { cwd } : undefined,
          ),
          (error) =>
            error instanceof Error && "code" in error
              ? toWctError(error)
              : commandError(
                  "pr_error",
                  `Failed to add remote '${remoteName}': ${extractShellError(error)}`,
                  error,
                ),
        );
      }),
    ),
  fetchBranch: (branch, remote = "origin", cwd) =>
    Effect.mapError(
      execProcess(
        "git",
        ["fetch", remote, `${branch}:refs/remotes/${remote}/${branch}`],
        cwd ? { cwd } : undefined,
      ).pipe(Effect.asVoid),
      (error) =>
        commandError(
          "pr_error",
          `Failed to fetch branch '${branch}': ${extractShellError(error)}`,
          error,
        ),
    ),
  resolveBaseRepo: (cwd) =>
    Effect.mapError(
      execProcess("gh", ["repo", "view", "--json", "nameWithOwner"], {
        cwd,
      }).pipe(
        Effect.timeout("2 minutes"),
        Effect.flatMap((result) =>
          Effect.try({
            try: () => {
              const name = (
                JSON.parse(result.stdout) as { nameWithOwner?: unknown }
              ).nameWithOwner;
              if (typeof name !== "string" || !/^[^/]+\/[^/]+$/.test(name))
                throw new Error("Invalid repository identity");
              return name;
            },
            catch: (error) =>
              commandError(
                "pr_error",
                error instanceof Error
                  ? error.message
                  : "Invalid repository identity",
                error,
              ),
          }),
        ),
      ),
      (error) =>
        commandError(
          "pr_error",
          `Unable to resolve base repository: ${extractShellError(error)}; run gh repo set-default in the main repository`,
          error,
        ),
    ),
  listOpenPrs: (cwd, baseRepository, cursor) =>
    readPage(cwd, baseRepository, cursor).pipe(
      Effect.mapError((error) =>
        commandError(
          "pr_error",
          `Failed to list open PRs: ${extractShellError(error)}`,
          error,
        ),
      ),
    ),
  listBranchPrs: (cwd, baseRepository, branches, openOnly) =>
    listBranchPrsImpl(cwd, baseRepository, branches, openOnly).pipe(
      Effect.mapError((error) =>
        commandError(
          "pr_error",
          `Failed to list branch PRs: ${extractShellError(error)}`,
          error,
        ),
      ),
    ),
  getRawPrs: (cwd, baseRepository, numbers) =>
    getRawPrsImpl(cwd, baseRepository, numbers).pipe(
      Effect.mapError((error) =>
        commandError(
          "pr_error",
          `Failed to fetch PRs: ${extractShellError(error)}`,
          error,
        ),
      ),
    ),
  findRemoteForRepo: (owner, repo, cwd, branch) =>
    Effect.gen(function* () {
      const result = yield* Effect.orElseSucceed(
        execProcess("git", ["remote", "-v"], cwd ? { cwd } : undefined),
        () => null,
      );
      if (!result) return null;
      // Equivalent fetch URLs can have different remote-tracking refs.
      if (branch) {
        const tracked = yield* execProcess(
          "git",
          ["config", "--get", `branch.${branch}.remote`],
          cwd ? { cwd } : undefined,
        ).pipe(
          Effect.map(({ stdout }) => stdout.trim()),
          Effect.orElseSucceed(() => ""),
        );
        if (tracked) {
          const urls = result.stdout
            .split("\n")
            .filter((line) => line.split(/\s+/, 1)[0] === tracked)
            .join("\n");
          if (
            findMatchingRemote(urls, owner, repo) ||
            (yield* findSshAliasRemote(urls, owner, repo, cwd))
          )
            return tracked;
        }
      }
      const direct = findMatchingRemote(result.stdout, owner, repo);
      if (direct) return direct;
      return yield* findSshAliasRemote(result.stdout, owner, repo, cwd);
    }),
};

export function makeGitHubService(
  implementation: GitHubServiceImplementation = liveGitHubService,
) {
  return Effect.gen(function* () {
    if (implementation !== liveGitHubService)
      return yield* captureBunService<GitHubService>(implementation);
    const remoteReads = yield* Semaphore.make(4);
    const sshReads = yield* Semaphore.make(4);
    // OpenSSH can evaluate Match exec rules. Share probes without holding Git permits.
    const aliases = yield* Cache.makeWith(
      (target: SshTarget) => sshReads.withPermit(isGitHubSshTarget(target)),
      {
        capacity: 256,
        timeToLive: (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0),
      },
    );
    return yield* captureBunService<GitHubService>({
      ...implementation,
      supportsRepository: githubSupport(
        (target, refresh) =>
          Effect.gen(function* () {
            if (refresh) yield* Cache.invalidate(aliases, target);
            return yield* Cache.get(aliases, target);
          }),
        remoteReads,
      ),
    });
  });
}
