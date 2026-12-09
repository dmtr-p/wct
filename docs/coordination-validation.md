# Integrated coordination validation

This procedure collects the interaction evidence required by [#345](https://github.com/dmtr-p/wct/issues/345).
Record run outcomes, raw logs, platform limitations and the rollout assessment on
the issue, outside current-behavior documentation. Passing implementation tests
does not clear this gate. The maintainer explicitly requires the daemon;
technical acceptance remains authoritative before coordinator assessment and the
next roadmap increment. A second-host use case or benchmark materiality is not
an additional product prerequisite.

## Acceptance evidence

Combine actual native and live Linux PTY observations with meaningful
process/integration regressions run by the normal hooks. Attribute each result to
its exact source, platform, capability and fixture boundary. Transfer
regressions use actual processes, inherited descriptors and durable journals;
simulated session adapters must still be identified.

The scenarios below describe acceptance behavior, not a demand to reproduce every
state-machine permutation manually. Distinguish a known defect, a required
acceptance gap and optional coverage improvements. Mocks and capability skips
alone cannot establish integrated support, but do not discard meaningful real
process regressions when assessing failure windows alongside live interactions.

## Isolation and source identity

Use a disposable directory, child-process home directory, repositories and tmux
socket. Never point a destructive scenario at a registered user repository or the
default tmux server. Preserve the user's environment in the invoking shell; set
the isolated home and executable path only in fixture subprocess environments.
Clear inherited `TMUX`, `TMUX_PANE` and repository-specific `GIT_*` variables.
Disable inherited Git configuration in the disposable repositories.

Record before each platform run:

```sh
git fetch origin
git rev-parse origin/main HEAD 'HEAD^{tree}'
git status --short
git config --get core.hooksPath
uname -a
mise exec -- bun --version
tmux -V
mise exec -- bun install --frozen-lockfile
mise exec -- bun run prepare
```

Run preparation in the bound worktree. Tests and lint remain owned by the enabled
[normal hooks](development.md#hooks). Before changing directory or applying the
isolated child environment, resolve the reviewed source and pinned tools there:

```sh
export WCT_VALIDATION_ENTRY="$(pwd -P)/src/index.ts"
export WCT_VALIDATION_BUN="$(mise which bun)"
validation_tool_path=$(mise exec -- sh -c 'printf "%s" "$PATH"')
"$WCT_VALIDATION_BUN" --version
```

Create an executable `wct` wrapper in the fixture children's executable directory:

```sh
#!/bin/sh
set -eu
exec "$WCT_VALIDATION_BUN" run "$WCT_VALIDATION_ENTRY" "$@"
```

Pass both exported variables and `PATH="$fixture_bin:$validation_tool_path"` to
every fixture child, alongside its isolated home. Here `fixture_bin` is the
absolute directory containing these wrappers. Run subsequent `wct` commands from
the intended fixture checkout. The wrapper preserves that working directory and
uses the absolute reviewed entrypoint and pinned Bun without resolving mise from
the fixture or its isolated home. The captured tool path also preserves the
reviewed tool resolution behind the fixture wrappers.

Record whether a scenario instead uses a compiled binary, its hash and build
command. Record any instrumentation or fixture code separately from the application SHA.

Put a `tmux` executable ahead of the real executable in the fixture children's
`PATH`. It must forward every invocation to the same absolute socket:

```sh
#!/bin/sh
exec /absolute/path/to/tmux -S /absolute/disposable/tmux.sock -f /dev/null "$@"
```

Configure that server's default shell and new-window working directories to use
the fixture. Include the wrapper in all CLI, TUI, worker and native
client environments. Confirm the actual server fingerprint with
`display-message -p '#{socket_path}|#{pid}|#{start_time}'`. Record successful
`prepareAttachment` and matching live-client/server metadata as capability
evidence; a version string alone is insufficient. An unsupported managed path
must not prevent a separate native CLI/TUI compatibility check.

Create two repositories with committed files and explicit `.wct.yaml` files.
Configure `base_branch: main`, a disposable `worktree_dir`, and
`tmux.windows: [{ name: main }]`. Register both under the isolated home with
`wct projects add`, create a linked Workspace with `wct open other --no-attach`,
and start main Workspaces with `wct up --no-attach`. Explicit tmux configuration
is necessary: a configured repository without it is an observation fixture with
no Workspace Sessions. Add one native, unowned session to exercise navigation
outside Workspace ownership. Save session IDs and pane PIDs before mutations.

## Workspace and repository custody

Use actual CLI processes and an actual TUI in separate PTYs. Service-only
callers can supplement this evidence but cannot demonstrate visible TUI waiting.
Gate scripts with files in the disposable root rather than fixed delays. Put an
upper bound on the harness's wait, retain diagnostics on timeout, and explicitly
release or stop each known fixture child during cleanup.

| Scenario                     | Procedure and required observation                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Conflicting operations       | Hold `open other --no-attach` in a setup command. In the TUI select that Workspace, request Stop and confirm. Capture the visible Waiting row and cancellation hint. Run Start on another Workspace while the owner remains held. Escape must cancel only the waiter; release the owner and verify normal completion and no Stop script execution. Repeat with a CLI waiter interrupted while acquiring custody.                                                            |
| Acknowledged background work | A setup command starts a known workload with stdin/stdout/stderr detached and records its PID; a following setup command records completion. Verify successful Open, a live workload and an available reservation. Separately gate a following step and confirm the encompassing operation remains busy after the earlier command completed. Stop the recorded workload explicitly.                                                                                         |
| Ambiguous command loss       | In a fixture-only Git wrapper, gate `worktree add` after launching a separately recorded writer with detached output. Kill the invoking CLI during that command. Observe a free kernel lock with `outcome-unknown` in both custody namespaces while the known writer still exists. Conflicting commands must fail without replay. Release the writer into a disposable marker, collect it and stop any remaining known fixture processes before reconciliation.             |
| Exact recovery               | Inspect Workspace and repository scopes separately. Reject reconciliation while live custody exists and with an incorrect generation. Release the exact Workspace reservation and show that the repository reservation remains fenced; then reconcile that exact reservation. Acquire a newer reservation and prove that the old operation/generation cannot release it, including after that newer owner exits ambiguously. Never delete journal or lock files to recover. |
| Canonical repository scope   | Compare `operations inspect-repository --repo` through the main checkout, a linked checkout and a symlink. They must identify the same actual Git common directory. Retain both scope identities and exact operation/generation pairs in the record.                                                                                                                                                                                                                        |
| Self-session shutdown        | Run Close inside its own real tmux pane with a gated down script. Capture the announced saved-result path outside the checkout, disappearance of that session, the adopted worker PID/generation and busy reservation while cleanup remains held. Release it and verify removal, durable result, finalized custody and worker exit. A parseable result alone does not establish clean completion.                                                                           |

Use the [recovery commands and ownership contract](workspace-operations.md#cross-process-ownership-and-recovery)
for exact CLI arguments. Ready/Start/Adopted failure windows require recorded IPC
and exit evidence or explicitly attributed regression evidence. Do not infer
every transfer boundary from a successful self-session run, or interpret a dead
PID as proof that all descendants are gone.

## Platforms

Run the live PTY and attachment procedures separately on Linux and Darwin when
available. Record the actual Linux distribution, kernel/architecture, Bun build,
server capability and source preparation. A container is a validation environment,
not evidence of a product need for a second host. Capability skips and an existing
green Ubuntu job do not establish the skipped live path.

## Duplicate-observation measurement

Measure actual simultaneous TUI processes at explicit client counts, such as
one, two and four, against the same isolated registry. Include multiple repository
sizes, worktrees, tracked/modified/untracked file counts and live sessions/panes.
Record no-session baselines separately. Keep GitHub/network activity and shell
startup costs explicit. Use warmup and multiple polling periods, retain startup
and steady-state windows separately, and repeat trials when estimating variance.

Record each real Git/tmux/process-inspection invocation with caller PID, arguments,
start/completion, wall and CPU time where available. Count the timing wrapper's
own processes separately. Sample TUI CPU time and RSS; repeat an unwrapped
baseline to expose instrumentation overhead. Short-command CPU values rounded
to zero are not zero cost. Summed RSS double-counts shared pages and is not unique
physical memory. Subprocess wall times overlap and are not end-to-end latency.
Measure full repository/session/client observation-call latency separately with
independent native service clients, identifying these as service callers rather
than rendered TUI latency. Do not attribute all TUI memory or rendering CPU to
duplicate scans.

Publish raw samples, methodology, exact run identities, measured rates, latency,
CPU/RSS limits and uncertainty. These measurements are diagnostic; they do not
prove material savings or supply an invented second-host use case. The maintainer
already requires the daemon. Keep #345 open until its technical recommendation
has been assessed by the coordinator; implementation ticket closure and CI alone
cannot substitute for the integrated acceptance evidence.
