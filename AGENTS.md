## Commands

```bash
bun run src/index.ts     # Run the CLI
bun run test             # Run tests (vitest)
```

**Do not run tests or linting manually.** Agent stop hooks own these checks.
If a hook blocks completion, fix failures or review its changes before finishing.
See [development tooling](docs/development.md) for check commands, caching,
and hook behavior.

## Documentation and comments

Describe current behavior and repository conventions. Keep release histories,
migration narratives, and dated work logs out of documentation. Comments should
explain constraints or non-obvious reasoning; omit descriptions that repeat the
code.

Keep each document focused on its named topic. Put current subsystem behavior
in a dedicated `docs/<topic>.md`; use `docs/adr/` for architectural decisions
and their rationale. Link across topics instead of appending unrelated details
or duplicating them. Check the document's scope before adding a section.
See [documentation placement](docs/agents/domain.md) for ownership and discovery.

## Architecture

- `src/index.ts` handles CLI dispatch, completion/version shortcuts, and the
  shutdown worker entry point.
- `src/cli/` owns native Effect CLI parameters, command metadata, shell
  completions, global flags, and terminal output.
  `command-metadata.ts` shares definitions between parameters and completions;
  `root-command.ts` binds handlers; `global-options.ts` owns global options
  and supported completion shells.
- `src/commands/` adapts CLI input and output to services.
- `src/config/` owns configuration schemas, validation, loading, and profiles.
  Schemas live in `schema.ts`; validation and resolution helpers live in
  `validator.ts`.
- `src/effect/` constructs service layers, captures dependencies, and provides
  Bun runtime and shutdown worker boundaries.
- `src/services/` owns Git worktrees, Workspace Operations, tmux, setup/down
  commands, copying, the project registry, GitHub PRs, and agent observation.
  `workspace-service.ts` shares lifecycle behavior between CLI and TUI callers.
- `src/tui/app/App.ts` is the effect/ui root component rendered by OpenTUI.
  `app/update/` owns message handlers, `app/commands.ts` and
  `app/operations.ts` own side effects, `app/subscriptions.ts` owns polling
  and observation, `app/derive.ts` builds the shared row model, and
  `app/view.ts` renders it. `modals/` holds the form child components.
  `tree-navigation.ts`, `lifecycle.ts`, and `pr-actions.ts` own navigation,
  Workspace lifecycle, and PR menu state respectively. See
  [ADR 0008](docs/adr/0008-effect-ui-opentui-tui.md).
- `src/tui/utils/` owns terminal text measurement, truncation, and wrapping.
- `src/utils/` owns CLI logging, JSON envelopes, and prompts.
  `src/errors.ts` defines command errors; `src/types/env.ts` defines the
  Workspace environment.

Subsystem behavior and architectural decisions are indexed in
[domain docs](docs/agents/domain.md).

## Bun Runtime

Use Bun exclusively - no Node.js fallback. The runtime boundary is:

- `effect` for the application, services, errors, schemas, and CLI
- `effect/ui` with `@effect/ui-opentui` for the `wct tui` component tree
- `effect/cli` for the root command tree and built-in CLI UX
- `@effect/platform-bun` for `BunRuntime.runMain` and `BunServices.layer`

Leverage Bun built-in APIs where they are still the right primitive:

- `Bun.YAML.parse()` for config parsing
- `Bun.spawn(...)` for interactive inherited-stdio process handoff
- `Bun.Glob` for copy rules and branch profile matching
- `Bun.which` for executable lookup

The runtime dependencies are `effect`, `@effect/platform-bun`,
`@effect/ui-opentui`, and `@opentui/core`. OpenTUI is exclusive to the
lazy-loaded `wct tui` subcommand; non-TUI commands must not load it or its
native library.

The only dev dependencies are `oxlint`, `oxlint-tsgolint`, `@types/bun`,
`typescript`, `vitest`, `@vitest/coverage-istanbul`, `@effect/vitest`, and
`@effect/tsgo`.

Read [EFFECT_V4.md](./EFFECT_V4.md) for repository-specific Effect integration
conventions.

## Agent skills

### Issue tracker

Issues and PRDs are tracked in this repository's GitHub Issues. See `docs/agents/issue-tracker.md`.

### Triage labels

Default canonical role names (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Shared vocabulary lives in `CONTEXT.md`, subsystem behavior in `docs/<topic>.md`,
and architectural decisions in `docs/adr/`. See `docs/agents/domain.md`.
