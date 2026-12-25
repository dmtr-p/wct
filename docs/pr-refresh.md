# GitHub PR discovery and refresh

The Worktrees view looks up PRs by branch and PR number. Only the
[Open modal](#open-modal) requests repository-wide pages of open PRs.
See the [domain glossary](../CONTEXT.md#pr-identity) for PR Identity,
Push Destination and PR Association.

## Discovery and polling

Before discovery, picker requests, or repository-based PR actions, wct checks the
fetch URLs from `git remote -v`. Any GitHub fetch remote qualifies, including
a non-origin remote in a mixed-host repository. A push-only GitHub URL
doesn't qualify. With no matching remote, refresh skips GitHub CLI calls
and clears the displayed PRs. Adding a GitHub remote enables the next refresh.
Opening a known PR URL in a browser does not require a local remote.

If no URL matches directly, wct checks SSH aliases with `ssh -G`. This can
run commands from OpenSSH `Match exec` rules during background polling.
wct caches successful host checks for ten minutes. Manual refresh and
**Refresh PRs** recheck aliases immediately. If a check fails and no other
remote matches, wct keeps displayed PRs and retries on the next refresh.
Custom GitHub Enterprise hosts are unsupported.

The TUI refreshes Workspace PRs every two minutes, when the set of checkouts
or the Git default branch changes, and on explicit refresh actions. Detached
checkouts have no branch to match. Main and linked worktrees follow the same
rules.

Discovery groups Workspaces by remote head branch. A GraphQL request covers
up to five branches and returns up to 20 PRs per branch, most recently updated
first. When a query covering all states has more results, the TUI separately
requests up to 20 open PRs on that branch. A complete open result replaces
the earlier open candidates and keeps the closed and merged PRs. If an
open-only query has more results, the TUI keeps the available candidates
and requires an explicit choice. Older closed and merged PRs can fall
outside the discovery window.

Ordinary polls can reuse a SQLite discovery snapshot for 30 seconds. A new
Workspace can still request a missing branch or a lookup covering all states
when the snapshot covers only open PRs. If Workspaces share a head branch,
one request covers the widest set of states they need.

| Workspace state                                           | Lookup after the snapshot expires                                                                               |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Eligible branch with no match or a closed automatic match | Check all states, including PRs opened and closed between polls.                                                |
| Open automatic match                                      | Check for competing open PRs. If the previous match disappears, look it up by number.                           |
| Merged automatic match                                    | Reuse the merged PR and check for new open PRs.                                                                 |
| Explicitly linked open PR                                 | Refresh by number. Recheck the head when another open candidate is known.                                       |
| Explicitly linked closed or merged PR                     | Check for new open PRs. Recheck closed links because they can reopen. Reuse cached merged facts when available. |
| Git default branch                                        | No branch lookup. Refresh an explicit link by number.                                                           |

Lookups by number share batches of up to 20 PRs per base repository. A failed
lookup preserves the matching saved link and still allows fresh branch
candidates to appear.

### Matching and explicit links

Automatic matching requires the head repository and branch to match the
Workspace's Push Destination. With an unknown destination, the local branch
name supplies candidates only. Multiple matching open PRs require a choice.
Otherwise an open PR takes precedence over the most recently updated closed
or merged PR.

[Branch inspection](tui-refresh.md#branch-inspection) identifies the Git
default branch from the clone's `origin/HEAD`. The TUI ignores PRs opened from
that branch, since they are usually mistakes. It shows no match or candidates
there, only a link saved earlier, which you can clear. PRs targeting the
default branch remain eligible on their source branches. If `origin/HEAD` is unavailable, all named branches remain
eligible for automatic matching.

If the remote default changes, fetch the new branch and run
`git remote set-head origin -a`. The next local inspection can restore the
previous default's cached automatic match offline if Git still reports the
same push repository and branch. A successful refresh takes precedence.
The refresh session checks Git without blocking new repository scans. If
Git times out or cannot identify the destination, the next scan retries
the check for the same checkout. A confirmed mismatch ends the restore.
If a scan makes the checkout ineligible, the pending result cannot appear.
If that scan is interrupted, the next eligible scan can recheck the match.

Explicit PR Associations take precedence over automatic matches. Saving a link
from the TUI verifies that the registration still matches the menu's. Clearing
one also verifies the linked PR. Changing or clearing a link preserves cached branch candidates
without restoring the previous explicit selection. See
[PR controls](tui.md#pull-requests) for choosing and clearing links.

## Open modal

**Open from PR** reuses pages for the same base repository for 30 seconds
after the latest page finishes loading. Otherwise it requests up to 100 open
PRs in descending order of creation time. Edits leave that order unchanged.
The filter searches loaded PR numbers and head branch names.

**Load more PRs** appends the next page and deduplicates by PR number. Cursors
live only in the TUI session. **Refresh PRs** rechecks the GitHub base
repository and starts at the first page, bypassing the 30-second window.
[PR checkout](workspace-operations.md#pr-checkout) uses the repository and PR
number from the selected page.

Concurrent picker requests share one read per repository. Picker and tree
refreshes run independently within the shared GitHub read limit. A failed
page leaves Workspace status unchanged and preserves the choices and cursor
for that base. A cache write failure leaves the loaded page usable.

## Base repository resolution

The tree queries the repository identified by `gh repo view --json nameWithOwner`.
For a fork, this should be the repository receiving the PRs. Each
`PrRefreshService` shares successful resolutions across sessions for ten
minutes after completion, keyed by Main Repository path and registration ID.
Concurrent callers share a lookup. If its cache entry is invalidated while
the lookup runs, callers check the result against the current entry and join
the replacement lookup when needed. Removal or replacement of a registration
invalidates its entry. Failed lookups are uncached and subject to
[automatic retry delays](#refresh-coordination-and-failures).

The picker publishes saved choices only after verifying the registration and
base. A base change drops automatic matches, candidates and pending restores
from the old base. A later failed lookup cannot bring them back.
Explicit links retain their own PR Identity. A tree refresh that detects a
change restarts a pending picker request on the new base's first page. A
picker that detects a change cancels the old tree scan and requests fresh
Workspace associations.

## Association facts and details

The TUI fetches checks for associated open PRs and open PR Candidates.
Terminal associations can reuse complete checks for the same PR, lifecycle
state and known head. External facts remain cached only while a Workspace
explicitly references them.

The first detail query for each associated open PR also reads up to 30 latest
reviewer opinions and 100 review threads. Candidate-only PRs skip those fields
in the same batch. The cache stores short change request excerpts, approval
counts and unresolved thread counts. Review summaries never trigger pagination.
Expanding a PR reads those facts locally. A separate alias in the same
GraphQL request isolates discussion errors from check data.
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

## Push Destination lookups

Each Workspace reads its push reference, batches Git configuration into one
NUL-delimited read and resolves push URLs. These steps use at most three
sequential subprocesses. The ten-second deadline starts after acquiring a
Git permit. On timeout, refresh waits for cleanup. Git gets one second to
exit before the process runner escalates to SIGKILL.

A timeout keeps a cached Automatic PR Association for the same base repository
and marks it stale until a successful lookup. Refresh uses the saved PR Identity
to update lifecycle and check facts without changing the association timestamp.
If discovery lacks that PR, a batched GitHub lookup supplies its summary. A failed
summary lookup preserves the saved facts. Without a matching cached PR, the
Workspace shows any available candidates and the timeout error. Explicit
choices still take precedence. A completed lookup with an unknown destination
leaves the automatic choice unresolved.

## PR actions

**Refresh** in the PR menu updates Workspace PR facts for the selected
repository. Pressing `r` in the tree also rechecks the GitHub base repository.
Both actions bypass discovery freshness and refresh terminal facts.

The PR menu uses the displayed facts and skips settings reads for known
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

The TUI owns one scoped `PrRefreshService` session. `PrHub` hydrates cached
state and publishes session updates to the TUI. Closing the session marks it
closed before interrupting its refresh fibers.

Discovery continues when a modal closes or a caller stops waiting. Worktree
changes reconcile against completed discovery. Removing a repository,
replacing its registration or shutting down the TUI cancels its requests.
Cancelled waiters never start a queued refresh.

Concurrent manual requests can share a branch scan while still forcing
terminal and external fact reads. Polls waiting on a failed request share
its error. A manual refresh queued behind a failed poll still runs. Manual
waiters share a failed manual attempt.

Base resolution failures and failed discovery without a usable snapshot
delay automatic retries for ten minutes. Skipped polls leave the refresh
indicator off. Manual refresh, post-merge reads and explicit association
changes bypass the delay.

### Limits and failures

Remote listing, SSH configuration probes, Push Destination lookups and
GitHub reads each have a separate limit of four concurrent operations
across repositories and sessions in a service instance. A GitHub
permit covers one base resolution, branch scan, picker page, summary batch
or detail batch, including follow-up pages. Deadlines start after acquiring
the permit. These limits are independent of the
[local observation budget](tui-refresh.md#shared-subprocess-budget).

GitHub read requests have a two-minute deadline, including PR checkout
metadata and merge verification. Branch discovery, summary batches, check
details and merge preflight each have a ten-minute total read budget.
Completed results survive a deadline. Only unfinished branches receive
timeout errors. Timeouts wait for scoped process cleanup. These deadlines
apply only to reads and leave merge and queue submissions unaffected.

Branch and picker queries retry HTTP 502, 503 and 504 after one and two
seconds. Picker retries use the same cursor with 50 and then 25 results.
A failed branch read marks affected Workspaces stale. Cached automatic
matches and candidates must still belong to the current base and head.
A saved link can retain its hint about a newer open PR while that candidate
remains available.

## Persistence

The TUI holds saved associations until the registration's first successful
GitHub support check. A confirmed nonmatch suppresses hydration retries
until a check finds a GitHub remote. When support returns, the TUI reloads
that repository's saved associations and filters them against the last
verified base. A failed recovery read retries on the next refresh. Former
default branches wait for the base lookup attempt and still need a matching
Push Destination. Saved links remain in SQLite.

Hydration reads picker choices and Workspace caches in one transaction per
repository. Refresh also batches Workspace inputs by repository. Successful
reads, including misses, are remembered per registration and Workspace
Identity. Unchanged registry polls skip hydration. Failed reads retry on a
later update. A failed first read still records which branch was the default,
so a later change requires a Push Destination check. A scan records completed
reads when the refresh session accepts the results and any pending checks.
An interrupted scan can retry. Removal or a new registration ID resets
hydration state, and rediscovered Workspaces can hydrate again.

Link changes, including clears, supersede cache reads and pending checks for
that Workspace. The tree checks queued PR updates against the displayed
registration and default branch before showing a selection.

Malformed Workspace cache entries count as misses. The reader skips invalid
candidates and treats missing or malformed checks as incomplete. A successful
refresh replaces the cached payload while preserving Explicit PR Associations.

Discovery, Workspace writes and pruning share a scoped SQLite connection.
The picker saves choices independently. Each write checks the registration
in its own transaction, so obsolete refreshes cannot restore a removed
project's cache. A failed write leaves other writes and in-memory results
intact without delaying GitHub retries. Pruning requires successful local
inspection and a current set of Workspaces. A failed inspection also keeps the
displayed associations. The next successful one adopts links that another
session saved or cleared in the meantime.

Discovery stores snapshot metadata separately from PR facts and writes only
changed records. Discovery snapshot reads stream facts in one transaction,
yielding periodically to keep the TUI responsive.
