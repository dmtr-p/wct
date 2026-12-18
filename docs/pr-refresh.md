# GitHub PR discovery and refresh

The TUI maintains Workspace PR Associations and the Open modal's PR list through
repository-owned discovery and focused detail reads. Shared terms such as
PR Identity, Push Destination, and Explicit PR Association are defined in
the [domain glossary](../CONTEXT.md#pr-identity).

## Discovery and polling

Workspace PR status refreshes every two minutes, when worktrees change, and on
explicit refresh actions. The tree queries the base repository identified by
`gh repo view --json nameWithOwner`. For a fork, this should be the repository
receiving the PRs.

Discovery groups Workspaces by remote head branch. Each GraphQL request checks
up to five branches, with up to 20 recently updated PRs in any state per branch.
If more results exist, a second query checks up to 20 open PRs for that branch.
A truncated open result leaves automatic selection unresolved. Older closed and
merged PRs outside the first page may require an explicit link by number.

The TUI never automatically selects a PR for the local Git default branch.
It offers open candidates for manual selection, including from the cache.
Closed and merged PRs on this branch appear only when explicitly linked. PRs targeting the
default branch remain eligible on their source branches.

The TUI reads the clone's `origin/HEAD` during local inspection. If it is
unavailable, sync status can still use a conventional branch name, but all
branches remain eligible for automatic PR matching. If the remote
default changes, fetch the new branch and run `git remote set-head origin -a`
to update the clone. The next local inspection picks up the change.

Automatic matching verifies the head repository and branch against the Push
Destination. A branch name alone supplies candidates when the destination is
unknown. Multiple matching open PRs require an explicit choice. Otherwise an
open PR takes precedence over the most recently updated closed or merged PR.

Clearing a link checks that the repository registration and linked PR still
match the menu that requested the change. Changing or clearing a link leaves
cached branch candidates available offline without restoring the old selection.
A saved link can be cleared from the tree even when its PR details are unavailable.

Ordinary polls refresh explicitly linked open PRs by number in batches of up
to 20. If another open candidate is already known, polls recheck the head to
keep those choices current. A failed lookup by number preserves the linked
PR and still publishes fresh candidates from a successful branch query.
Automatic open matches recheck the head for competing PRs when discovery
expires. If the previous PR disappears, a lookup by number checks its state.
After an automatic match merges, polls reuse its facts and check for new
open PRs on the same branch. A shared branch still receives an all-state
lookup if another Workspace needs one.
Workspaces without a live link can find PRs that opened and closed between
polls. Discovery snapshots in SQLite can be reused for thirty seconds.
A new Workspace can trigger a lookup for a missing branch within that window,
or request all states when only open PRs were checked.
Pressing `r` in the tree refreshes base resolution, branch matches and terminal
facts. Concurrent manual requests can share discovery.

## Open modal

Entering **From PR** reuses loaded choices for the same base repository for
30 seconds after a page loads. Otherwise it requests the first page of up to
100 open PRs. **Refresh PRs** bypasses this window and rechecks the GitHub
default repository. Open uses the selected page's repository and PR number
for both checkout and the saved association. Open verifies the fetch remote
against the PR head repository. When no direct match exists, Open checks
matching SSH paths with `ssh -G` and accepts aliases for `github.com` or
`ssh.github.com`. It can add a missing fork remote. For a
same-repository PR, add a matching remote before retrying Open if none exists.
Open reuses a local branch only when its explicit link and configured upstream
agree with the selected PR, if present. A matching link or upstream permits
local commits. With neither, the local tip must match the fetched PR head.
Pages are ordered newest first by creation time so edits do not reorder them.
The picker shows saved choices only after verifying that their base repository
matches the current one. Its filter searches loaded pages.
**Load more PRs** appends the next page, deduplicating by PR number.
**Refresh PRs** starts again from the first page. Use it to pick up PRs that
moved between pages as the list changed. Page cursors live in the TUI
session. Concurrent picker requests share one read per repository. Picker and
tree refreshes run independently within the shared GitHub read limit. If the
base changes during a picker request, the picker restarts on the first page
of the new base. When the picker verifies a different base, it cancels any
tree scan using the previous base and requests fresh Workspace associations.
The tree immediately drops automatic matches and candidates from the previous
base. Explicit links keep their own repository identity.
A cache write failure leaves the loaded page usable.
Picker failures preserve loaded
choices and leave Workspace status unchanged. Tree refreshes never request
repository-wide PR lists.

Branch and picker queries retry HTTP 502, 503 and 504 after one and two
seconds. Picker retries use the same cursor with 50 and then 25 results.

## Base repository resolution

Each `PrRefreshService` instance owns an Effect keyed cache for base-repository
resolution, shared by its sessions. Keys combine Main Repository path and
registration identity. Successful results are cached for ten minutes after
resolution completes; failures are not retained. Compatible concurrent lookups
share one resolution. If a refresh invalidates an in-flight lookup, callers
verify the result against the current cache entry and join the replacement
lookup when needed. Saved picker choices are checked against the registration
and base again before publication. Removal or replacement of a registration invalidates its
entry. Resolution failure backoff remains owned by refresh coordination.

## Association facts and details

Main and linked worktrees use the same Push Destination and Explicit PR
Association rules, cache persistence, and refresh error handling.

Explicit PR Associations take precedence over branch matches. Merged links
reuse cached facts during ordinary polls. Closed links can reopen. For either
state, polls check the branch for a newer open PR.
Branch history failures mark affected Workspaces stale and preserve their
cached matches, candidates and newer-open hints. At the ten-minute discovery
deadline, completed branch results remain usable. Only unfinished branches
receive timeout errors. The TUI fetches
checks for live associated PRs and open PR Candidates. Terminal associations reuse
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

**Refresh** in the PR menu refreshes Workspace PR facts. Opening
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
facts and configuration. Branch discovery, summary batches, check details,
and merge preflight each have a ten-minute total read budget. Detail and
summary operations retain earlier successful results when their remaining
budget expires. Timeout interrupts the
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
Workspace entries, and pruning. The picker saves its choices independently. Each write uses an independent
transaction fenced by registration identity, preventing old refreshes from
restoring removed projects' cache rows. A failed write does not roll back healthy
siblings or prevent publication. Pruning only follows Workspace reconciliation.
Storage errors leave fetched results in memory without applying GitHub discovery
backoff.

Discovery stores changed PR records and snapshot metadata separately. Unchanged
records are retained. Discovery hydration streams records within one read
transaction, yielding to keep the TUI responsive during large cache loads.
