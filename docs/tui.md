# TUI views and controls

`wct tui` opens an interactive sidebar for Registered Projects. It starts in
the Worktrees view. The Agents view lists observed foreground agents across
those projects.

## Header and view switching

Click **Agents** before **+Add**, or press `g`, to open the Agents view.
Click **Worktrees** or press `g` to return. Returning to Worktrees retains its
selection and expanded Workspaces.

Add Project remains available in either view. Press `?` for the current view's
shortcuts. Narrow terminals use compact header labels (`[A]` for Agents, `[W]`
for Worktrees, and `[+]` for Add Project) to keep the header on one row and
mouse targets aligned with the list.

## Worktrees view

Projects stay expanded. Use Up/Down to navigate, Right to show Workspace
details, and Left to hide them. Multiple Workspaces can remain expanded.
Use `z` to toggle zoom on the selected pane, or press `x` and then Enter to
close it. Space starts a Workspace without a session or opens the selected PR
link. These actions work without an attached tmux client. Jumping to a pane
or switching to an existing session requires a selected client.

Open validation expands discovered Workspaces, including after a later phase
fails. Existing worktree actions show progress under the checkout path they
target, including when several worktrees have detached HEADs. Active lifecycles
temporarily force expansion without changing the user's stored preference.
Pending opens show progress for the requested branch until its checkout appears.
Each project shows the main checkout first, then sorts existing and pending
checkouts together by branch, using the checkout path to break ties. Numeric
parts sort in numeric order, so `feature/2` comes before `feature/10`.
Each detached checkout has its own expansion preference.
The Worktrees and Agents views label detached checkouts by folder name and
show the full path when two detached checkouts in a project share a folder
name. Worktrees search also matches detached checkout paths. Stop, Close, and
Force Close confirmations show the full path for detached checkouts.

Workspace rows show agent counts, including for collapsed Workspaces and
detached sessions. Counts belong to the checkout and appear in blocked,
working, idle, unknown order; retained counts explicitly say stale. Each
linked pane counts once per Workspace. Rows use width-aware truncation to
remain on one terminal line.

### Pull requests

Press `o` and select **Open from PR** to browse open PRs. Type a PR number
or branch name to filter loaded pages. **Load more PRs** extends the list.
**Refresh PRs** starts again from the first page.

To link a PR to an existing Workspace, press `p` on the candidate group and
select **Choose PR…**. The Git default branch requires an explicit choice.
On a linked PR, use **Change PR…** or **Clear association**. If PR details
are unavailable, press `p` on the saved link or candidate group to clear it.
See [matching and explicit links](pr-refresh.md#matching-and-explicit-links).

A PR row shows merge status, review and check counts independently. `✓` means
passed, `✗` failed, `◌` pending, `⊘` cancelled and `?` unknown. `opt` (or `*`
in a narrow sidebar) marks failures known to be optional. A dash in the review
column means GitHub reported no review decision. Red change requests block
merging. Yellow requests reflect reviewer feedback without a blocking change
request in GitHub's overall decision. Stale PRs never show as ready.

Press Right on the PR to see change requests, unresolved thread counts and
individual checks that did not pass. A `+` after a count indicates a partial
list. Enter on a change request opens the review using an executable named by
`GH_BROWSER` or `BROWSER`, or the system browser opener. If the opener fails
to start or exits unsuccessfully within one second, the TUI opens the PR
through `gh`. A browser that stays open runs independently of the TUI.
Left collapses the details.

Press `p` to see PR actions. The menu opens directly below the selected PR or
candidate row and scrolls into view. Closing it restores the previous list
position. If a refresh replaces that row, the menu moves to the Workspace's
current PR row or branch. It closes if the checkout disappears or the
Workspace's PR is replaced or unlinked, unless a merge or queue submission is
in flight. It also stays open for PR changes during a refresh or while you
choose a PR. If another session links a PR while the menu offers candidates,
the menu switches to that PR's actions. A failed repository scan leaves it
open. Short terminals shorten or hide the explanatory text first and keep the
confirmation actions and merge blockers visible. Hovering underlines an
available action without changing the keyboard selection.

**Ready** describes the available PR facts.
The menu checks branch rules before offering **Merge…** or **Add to merge
queue…**. If the PR is blocked, the menu shows why. **Refresh** updates PRs
for the selected project. The menu stays open with a progress indicator, then
shows the Workspace's current PR and rechecks its merge rules. If the refresh
fails, the menu shows the error. The merge action comes first and is selected
once its rules are checked, unless you have moved the selection. Press `r` in
the tree to also recheck the GitHub base repository.

The next screen shows the source, destination and commit. Use the arrow keys
to change methods when several are available. Press Enter or click the named
action to confirm, or Escape to go back. When a menu screen opens or its
options are replaced, clicks work again once they stop for 400 ms. Enter works
again once it stops for two seconds, or after you press an arrow key. The
confirm label stays gray until then. **Refresh** also pauses clicks, because
it can move other actions under the pointer. This keeps a held Enter or a double-click
from submitting a merge. The TUI verifies the PR and branch rules before
submitting. A changed commit, new failure or different merge options require
another review. An optional check finishing successfully can proceed without a
second confirmation. Queue submission reports a queued result until GitHub
reports the merge.

## Agents view

Each Workspace has one header with the project name, branch or detached
checkout, and associated PR on the right. Each agent below it has two
indented lines. The first shows the tmux pane title (`pane_title`, also
`#T`), or **Untitled** if unavailable. The second shows the state, agent
name, and any observation freshness warning.

Groups follow project and checkout order. Agents within each group follow
tmux pane order. Status changes update agents in place. Linked panes appear
once per project. Jumping to a linked pane opens it in the selected
Workspace's tmux session. Session ownership verification and the subsequent
tmux client checks each have a five-second limit. If either times out,
the client stays put and you can retry the jump or close the Workspace.
Once tmux receives the switch, shutdown waits for it to finish.

The spinner beside **Working** moves while the observation is fresh. A stale
working agent shows a stationary dot.

Click the PR icon or number to open it in the browser without changing the
selected agent. Press `p` for the selected agent's
[PR actions](#pull-requests), even when the terminal is too narrow to show the
PR number. The menu opens below the Workspace header and stays there if the
Workspace's agents exit. Closing it restores the previous list position. When no PR is linked, `p` offers the Workspace's
candidate PRs or its saved link. Detached checkouts have no PR actions.

Branch and PR icons use a Nerd Font by default. If your terminal shows
missing glyphs, run `WCT_NERD_FONT= wct tui` to use plain Unicode for
branches (`⎇`) and PRs that are open (`↗`), draft (`◌`), merged (`✓`), or
closed without merging (`×`). Detached checkouts always use a dot between
the project and folder name.

Idle, blocked, and unknown agents remain listed while their foreground process
is observed. Exited agents disappear with their observation. See
[agent detection](agent-detection.md) for supported agents, state definitions,
freshness rules, and compatibility.

Use Up/Down to select an agent and Enter, Space, or a double-click to switch
the selected tmux client to its pane. Home/End and Page Up/Page Down navigate
the list. Wheel scrolling preserves selection. Refreshes preserve the scroll
position, and selection follows the pane's foreground generation.
If that generation disappears or is replaced, selection clears. Use navigation
or click a row to select an agent before jumping to or killing its pane.

Press `x` to kill the selected agent's pane, Enter to confirm, or Escape to
cancel. The confirmation appears directly below that agent's status line and
scrolls into view. Canceling a kill or close restores the prior list position
and scrolls just enough to show the selected agent if it is off-screen.
For panes shared by multiple projects, the confirmation stays below the
selected project's entry.

On short screens, confirmations can omit the blank line above the actions
and truncate long questions to keep the controls and close progress visible.

The confirmation names the checkout and pane title, keeps its target fixed
across refreshes, and closes if that foreground agent exits or is replaced
before submission. A pending kill keeps the confirmation until it settles;
failed kills can be retried.

Press `c` to close the selected agent's Workspace, Enter to confirm, or Escape
to cancel. The confirmation appears below the agent and targets the Workspace
identified by its project and checkout. If the pane moves to another
checkout, the close prompt stays with the original Workspace. If an agent
jump to that Workspace is still in progress, the prompt stays open. Press
Enter again once the jump finishes to confirm the close. The shared
[Workspace shutdown flow](workspace-operations.md) moves the tmux client
away and asks separately before force-removing uncommitted changes.

After confirmation, a Lifecycle Progress Row replaces the selected agent's
title and status. Other agents stay under the same header until their panes exit.
When the pane disappears, the checkout and PR stay in the list with the
current phase or force confirmation underneath. You can click the retained PR
link without dismissing the force prompt. During shutdown, the header
ignores pane clicks. You can still select other agents in a busy Workspace,
but switching to its panes is blocked until the operation finishes.
The entry disappears when the close finishes or you cancel the force prompt.
The Agents view stays open, and the Worktrees view retains its selection.

Escape cancels only the wait marked **(Esc cancels)**. The selected agent's
wait takes priority if visible. Otherwise, the first visible wait gets the
marker. If the terminal is too narrow to show the marker, Escape leaves
waits alone. While a confirmation is open, Escape applies to the dialog.

Repository and tmux metadata follow the [TUI refresh loop](tui-refresh.md).
PR discovery and updates follow [PR refresh](pr-refresh.md). Agent observations
use the separate loop described in [agent detection](agent-detection.md#observation-and-presentation).

## Rendering constraints

The shared visual row model drives rendering and windowing. OpenTUI sends
mouse events to the rendered elements under the pointer.
Every model row must occupy one terminal row. Wrapping and truncation use
`src/tui/utils/display-width.ts` for consistent whole-string and grapheme widths;
its approximation can differ from the renderer for complex Unicode clusters.
The TUI is an effect/ui component rendered by OpenTUI; see
[ADR 0008](adr/0008-effect-ui-opentui-tui.md) for its state and effect
boundaries.

## Quit and runtime lifetime

Each invocation builds its own service Layer, including the PR refresh session
and agent observer, and closes it after the renderer exits. OpenTUI and its
native library load only for the TUI command.

Eligible `q` and Ctrl+C request the same coordinated quit. Input stops accepting
new actions and the TUI displays a waiting message while active Open, Start,
Stop, Close, Project Removal, Add Project, PR merge submissions, PR association
writes, Workspace handoffs, and direct tmux actions (pane kill, jump, zoom, and
existing-session switch) drain. The drain includes validation and follow-up
handoff. Repeated quit requests cannot force exit. There is no timeout or
cancellation of mutations; a blocked script can therefore delay quit.
Required down-script failures still keep the worktree, and self-session shutdown
still uses the detached worker and its saved outcome described in
[Workspace Operations](workspace-operations.md#shutdown).

The TUI quits only once no lifecycle entry or tracked action remains, then
destroys the renderer, which restores the terminal. Operation errors retain
validation behavior; errors received while draining are saved and printed to
stderr after the terminal is restored. Association writes and merge
submissions report their outcomes even after the PR menu closes.
Failure does not prevent draining. Close blocked by uncommitted changes during
quit reports the retained worktree and asks for an explicit retry; it does not
open an inaccessible force confirmation or authorize removal. Quitting from an
already visible force confirmation reports the retained worktree as well.

Cross-process lifecycle conflicts show a Waiting phase. In the Worktrees
view, Escape cancels the selected Workspace's waiting action. When that
selection has no wait, Escape cancels the first Pending Open waiter in the
selected repository. The [Agents view](#agents-view) limits cancellation
to visible waits. Each press of Escape cancels at most one wait.

Quit also cancels acquisition for actions still preparing and drains active
mutations. Fenced errors direct recovery to the owner-local CLI. See
[Workspace recovery](workspace-operations.md#cross-process-ownership-and-recovery).
