# GitHub PR discovery and refresh

The TUI maintains Workspace PR Associations and the Open modal's PR list through
repository-owned discovery and focused detail reads. Shared terms such as
PR Identity, Push Destination, and Explicit PR Association are defined in
the [domain glossary](../CONTEXT.md#pr-identity).

## Discovery and polling

GitHub PR data refreshes every two minutes, when repositories or their worktrees
change, and on explicit refresh actions. Complete PR discovery is cached in
SQLite by Main Repository path; repositories without a usable snapshot scan
their complete history. Automatic refreshes reuse discovery snapshots fetched
within thirty seconds; incomplete association facts can still require GitHub
detail requests.

Ordinary polls read PRs in every state, newest-updated first, stopping after an
inclusive server-timestamp checkpoint with a one-second overlap. This discovers
PRs that closed or merged between polls or while the TUI was closed. Malformed
discovery records fail the scan rather than advancing a checkpoint that could
permanently skip a PR.

Each `PrRefreshService` instance owns an Effect keyed cache for base-repository
resolution, shared by its sessions. Keys combine Main Repository path and
registration identity. Successful results are cached for ten minutes after
resolution completes; failures are not retained. Compatible concurrent lookups
share one resolution. Removal or replacement of a registration invalidates its
entry. Resolution failure backoff remains owned by refresh coordination.

Full manual refresh (`r` in the tree) bypasses cache freshness and requests
complete historical discovery and fresh terminal facts. Concurrent manual
requests can share a complete scan. A changed base repository rebuilds
discovery when resolution next runs.

## Association facts and details

Main and linked worktrees use the same Push Destination and Explicit PR
Association rules, cache persistence, and refresh error handling.

Unresolved or live external Explicit PR Associations use batched updates.
Historical candidates and merged PRs use cached facts. Check details are fetched
for live associated PRs and open PR Candidates; terminal associations reuse
complete checks for the same PR and known head. External facts are retained only
while a Workspace explicitly references them.

The first detail query for each associated open PR also reads up to 30 latest
reviewer opinions and 100 review threads. Candidate-only PRs skip those fields
in the same batch. The cache stores short excerpts for change
requests, approval counts and unresolved thread counts. Review summaries
never trigger pagination. Expanding a PR reads those facts locally. A separate
alias in the same GraphQL request isolates discussion errors from check data.
Review details must match the PR ID and head commit returned with the checks.

Complete checks require every page to identify the same PR and known head.
If discovery lacks a node ID, the first detail response establishes it for later
pages. Missing identities, malformed pagination, and unfinished connections leave
checks incomplete. An explicitly null check rollup represents no checks.

Failed detail reads retain the latest discovered lifecycle and head facts.
Cached checks are reused only for the same PR, lifecycle state, and known head.
Cached review details also require an unchanged review decision. If only the
discussion lookup fails, the TUI flags the review details as unavailable or
potentially outdated while keeping the new checks.
A failed associated PR retains stale data or an unresolved association without
discarding discovery or blocking healthy Workspaces. Sibling candidate errors
do not mark a healthy associated PR as stale.

Each `PrRefreshService` shares two independent limits across all repositories
and sessions. Up to four Workspaces can resolve Push Destinations while up to
four GitHub reads run. A GitHub read covers one base resolution, discovery
scan, summary batch or detail batch, including its pages. Read deadlines start
after acquiring a permit. These limits are separate from the
[local observation budget](tui-refresh.md#shared-subprocess-budget).

Each Workspace reads its push reference, batches the relevant Git
configuration into one NUL-delimited read, and resolves push URLs sequentially.
This uses at most three subprocesses in total and one at a time per Workspace.
The whole lookup has ten seconds after acquiring a Git permit. On timeout,
refresh waits for process cleanup. Git receives one second to exit before the
process runner escalates to SIGKILL.

A timeout keeps a cached Automatic PR Association for the same base repository
and marks it stale until a successful lookup. Refresh uses the saved PR Identity
to update lifecycle and check facts without changing the association timestamp.
If discovery lacks that PR, a batched GitHub lookup supplies its summary. A failed
summary lookup preserves the saved facts. Without a matching cached PR, the
Workspace shows candidates and the timeout error. Explicit choices still take
precedence. A completed lookup with an unknown destination leaves the automatic
choice unresolved.

## PR actions

**Refresh** in the PR menu requests an incremental repository update. Opening
the menu uses the displayed PR facts and skips settings reads for known
blockers. A positive queue signal skips further routing reads. Successful
settings lookups are shared for one minute within the TUI for the same local
repository, base repository, target branch and queue signal.

Choosing a method uses the menu snapshot. After confirmation, submission
bypasses the settings cache and verifies current PR facts and routing, including
the head commit and enabled methods. Verification reads the aggregate review
decision and omits reviewer bodies and discussion threads. When verification
requires another confirmation, the menu keeps the previous review details
under the same conditions as a failed detail read.

Moving between eligible merge states or between pending and passed on an
explicitly optional check does not require another confirmation. Changes to
check requirements, failures, the review decision, head, target, route or
enabled methods still stop submission. An incomplete PR read stops verification
before the settings lookup.

## Refresh coordination and failures

`PrRefreshService` owns refresh coordination, discovery snapshots, retry deadlines,
and registration-fenced persistence. Opening a session requires an Effect scope;
scope finalization marks the session closed before interrupting its owned refresh
fibers. The TUI opens one session for the life of its service Layer
(`PrHub` in `src/tui/app/services.ts`) and closes it when the TUI exits. The
hub hydrates cached presentation state and publishes session updates as a
stream; the TUI receives them through a Subscription and triggers polling.

Discovery belongs to the repository: modal cancellation and worktree changes do
not cancel it. Worktree changes reconcile against its completed results.
Repository removal, replacement registration, and TUI shutdown cancel owned
requests. Cancelling a caller interrupts only its wait; queued cancelled callers
do not start another refresh.

Concurrent manual refreshes share a running complete scan while still forcing
terminal and external fact reads. Automatic waiters share a failed request's
error; a manual refresh queued behind a failed automatic request still runs.
Concurrent manual waiters share a failed manual attempt.

GitHub reads have two-minute request deadlines, including repository resolution,
PR checkout metadata, summary batches, check detail pages, and merge-preflight
facts and configuration. Full paginated history has a ten-minute deadline instead.
Incremental discovery, summary batches, check details, and merge preflight each
have a ten-minute total read budget. Detail and summary operations retain earlier
successful results when their remaining budget expires. Timeout interrupts the
owned request and waits for scoped process cleanup before settling. Merge and
queue mutations do not use these read deadlines.

Failed discovery without a usable snapshot delays automatic requests for ten
minutes without flashing a refresh indicator. Manual refresh, post-merge reads,
and explicit association changes bypass the delay. Base-repository resolution
failures also delay automatic requests.

## Persistence

Hydration batches modal choices and Workspace caches per repository in one read
transaction. Refresh also batches Workspace inputs per repository. Successful
reads, including cache misses, are remembered for each registration and Workspace
Identity. Unchanged registry polls skip hydration; failed reads retry on a later
update. Removal or a new registration ID resets hydration state, and rediscovered
Workspaces can hydrate again. Hydration preserves facts already in memory.

Malformed Workspace cache envelopes are cache misses. Invalid PR Candidates are
ignored, and malformed or missing checks remain unknown and incomplete. These
entries cannot block healthy Workspaces from refreshing; a successful refresh
replaces the cached payload while preserving Explicit PR Associations.

Repository refresh writes share one scoped SQLite connection for discovery,
Open PR choices, Workspace entries, and pruning. Each write uses an independent
transaction fenced by registration identity, preventing old refreshes from
restoring removed projects' cache rows. A failed write does not roll back healthy
siblings or prevent publication. Pruning only follows a complete repository scan.
Storage errors leave fetched results in memory without applying GitHub discovery
backoff.

Discovery stores changed PR records and its checkpoint separately; unchanged
records are retained. History hydration streams records within one read
transaction, yielding to keep the TUI responsive during large cache loads.
