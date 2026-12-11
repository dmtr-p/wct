---
status: proposed
---

# The TUI is an effect/ui component rendered by OpenTUI

## Decision

`wct tui` is one `effect/ui` root component, `src/tui/app/App.ts`, rendered by
`@effect/ui-opentui`. The Model holds all TUI state, including the lifecycle
entries that claim Workspaces. `update` is pure and serial; side effects are
Commands, and observation loops are Subscriptions. The Open, Start, and Add
Project forms are child components in `src/tui/modals/` that report submissions
to the root as events; the root runs every mutation.

- Handlers are plain functions from the Model and a message to a `Transition`
  (the next Model and its Commands) in `src/tui/app/update/`. Each module
  provides a slice of one handler record that must cover every message tag.
  `settle` re-establishes cross-cutting invariants after every message:
  navigation reconciliation, dialogs whose target disappeared, and the quit
  drain.
- `src/tui/app/derive.ts` computes the tree items, rows, viewport, and agent
  list from the Model. `update` and `view` share its memoized results.
- Workspace Operations run as Stream Commands that report phases, validate, and
  finish with a `FinishedLifecycle` message. A claimed entry stays in the Model
  until that message, so quit waits for the Model to hold no lifecycle entries
  and no tracked work before issuing `OpenTuiCommand.quit`.
- TUI-scoped services in `src/tui/app/services.ts` hold state that must outlive
  one Command: scan sequence numbers, wait-cancellation signals, the PR refresh
  session, and the last agent snapshot.
- Command arguments and message payloads use Schemas defined with their
  domain types, which derive from those Schemas. effect/ui does not decode
  them on dispatch; they describe the values for its logging and replay
  tooling. The Model, which holds in-process state only, stays an `opaque`
  Schema.

## Rationale

React state updates applied on a later render, so the Ink TUI kept a
synchronous claim ledger, mode refs, presentation waiters, and request tokens
beside React state. A serial `update` makes the Model the source of truth for
claims and dialogs, and most of those guards become ordinary Model checks.
Handlers are synchronous functions, so tests assert transitions without
promises or render harnesses. OpenTUI dispatches mouse events to the element
under the pointer, which removes the terminal input adapter and row
hit-testing.

## Consequences

- Compiled binaries embed OpenTUI's native library. `scripts/compile-target.ts`
  fixes `process.platform`, `process.arch`, and the libc per target so each
  binary embeds only its own library, and release builds install optional
  dependencies for every platform. The library statically links FFmpeg
  (LGPL-2.1) and other components listed in each `@opentui/core-*` package;
  binary redistribution must satisfy those notices.
- effect/ui and `@effect/ui-opentui` are experimental. `tsconfig.json` allows
  their experimental APIs explicitly.
- The OpenTUI host does not clear a removed `border` when it reuses a box.
  Views give alternative containers distinct keys so they remount.
- Native `input` elements do not report their cursor. The Add Project path
  completion reads it through a ref Command.
- Key payloads omit the super and hyper modifiers, so the Add Project path
  reads them from the escape sequence. Wheel payloads include horizontal
  directions, which every wheel handler ignores.
- A Workspace handoff waits briefly before switching the client, since the
  host exposes no signal for a flushed frame.
- A Down or Close dialog opens at once and reads what it confirms in a
  Command; submitting waits for that capture so the operation can revalidate
  it.

This supersedes [ADR 0002](0002-share-guarded-terminal-input.md).
