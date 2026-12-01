# Ralph Project Context

## Overview

**ml-ralph** (`@pentoai/ml-ralph`) runs an autonomous ML engineering agent as a background process and gates its results. You operate it inside an ML project from the CLI (`ml-ralph start|status|results|stop`), from an MCP client (`ml-ralph mcp`) or in a TUI (`ml-ralph tui`). The run launches the `claude` CLI in a loop and records the agent's plan, experiments and learnings. The agent works like an experienced ML engineer: it reasons carefully, documents decisions and respects user guidance.

This repository is the whole product. There is no separate Python agent. The agent's behaviour is prompt text in `src/infrastructure/ralph/templates.ts` (`RALPH_MD`, `SKILL_MD`, `CLAUDE_MD`, `AGENTS_MD`), which `init` writes into the user's project.

## Tech Stack

- **Runtime**: Bun (no build step; the package ships `src/` and Bun runs the TSX)
- **TUI framework**: OpenTUI (`@opentui/core`, `@opentui/react`) with React 19
- **Ink-style API**: `src/ui/ink.tsx` is a compatibility shim. It keeps `Box`/`Text`/`useInput` on top of OpenTUI, and widgets import from it
- **Control**: a detached background run plus a user-level run store (state, command queue, output); CLI, MCP server and TUI all call `src/infrastructure/control/ops.ts`
- **MCP**: `src/infrastructure/mcp/server.ts`, MCP TypeScript SDK v2 (`@modelcontextprotocol/server`, spec 2026-07-28, 2025-era clients still served) on stdio, zod for tool inputs
- **Language**: TypeScript (strict)
- **Agent**: the `claude` CLI, spawned as a subprocess with `--output-format stream-json`
- **Tooling**: Biome (`bun run lint`), `tsc --noEmit`, `bun test`; `bun run verify` runs every quality gate (see CLAUDE.md)

## Architecture

```
 CLI commands ─┐
 MCP server  ──┼─► operations ─► run store (~/.config/ml-ralph/runs/<id>/) ◄─ background run
 TUI ──────────┘   control/ops.ts    state.json · control/ · output.jsonl       daemon.ts → RalphRunner → claude
```

- `src/index.tsx` dispatches every command. It imports the UI libraries only for `tui`.
- `src/infrastructure/control/ops.ts` holds the operations (status, results, start, stop, hint, approve, holdout, jobs, report). The CLI (`control/cli.ts`), the MCP server (`mcp/server.ts`) and the TUI (`ui/app.tsx`) all call them and add nothing of their own.
- `ml-ralph start` spawns `ml-ralph _run` detached. `runDaemon` (`control/daemon.ts`) owns the `RalphRunner`, mirrors its callbacks into the run store and applies the commands queued there.
- The run store (`control/run-store.ts`) lives outside the project, like the eval lock store: the research agent has full permissions in the project and must not be able to answer its own pause.
- `RalphRunner` (`src/infrastructure/ralph/runner.ts`) runs up to N iterations. Each one spawns `claude --dangerously-skip-permissions --verbose -p <prompt> --output-format stream-json` in the project directory and parses the stream into `StreamEvent`s. With `--workers 2` two loops run in separate git worktrees (see `docs/ARCHITECTURE.md`, Workers).
- `log-parser.ts` reads `.ml-ralph/log.jsonl`, `prd.json` and `kanban.json`.

Every module under `src/infrastructure` is used by the running app. If you add one, wire it in. If you stop using one, delete it with its tests. A new action goes into `control/ops.ts` first, then gets a CLI command, an MCP tool and, if it earns one, a TUI key.

## Operating it

Two roles: the **operator** (a person, or the agent they drive ml-ralph with) sets up, starts, watches and reports; the **research agent** (the `claude` session the runner spawns) does the ML work and cannot control the run. Control operations are refused when `ML_RALPH_ITERATION` is set, which the runner sets in the research agent's environment.

```
ml-ralph init [name] [path]     Create .ml-ralph/ (keeps existing files; --force rewrites templates)
ml-ralph status [--json]        Run state, setup checklist, next step
ml-ralph approve                Mark the PRD approved (PRD and eval contract must be complete)
ml-ralph holdout set <path>     Sealed holdout, outside the project
ml-ralph start [--max-iterations N] [--workers 1|2] [--sandbox docker|none]
ml-ralph stop | hint "<text>" | contract relock|stop
ml-ralph results | events | logs [--follow] | report | job list|stop|tail
ml-ralph mcp [--project <path>] MCP server on stdio: the same operations as tools, plus resources and prompts
ml-ralph tui [path]             One-screen live view with the same actions
ml-ralph manual                 The operator manual (also MCP resource ml-ralph://manual)
```

The research agent's own commands are `ml-ralph log`, `eval`, `tune` and `job start`.

`ml-ralph init` goes through `initRalph` (`src/infrastructure/ralph/init.ts`). It creates:

- `.ml-ralph/RALPH.md` (agent prompt), `prd.json`, `kanban.json`, `log.jsonl`, `conclusions.md`, `config.json`, `runs/active.json`, `chat/`
- `CLAUDE.md` and `AGENTS.md` in the project root
- `.claude/skills/ml-ralph/SKILL.md` and `.codex/skills/ml-ralph/SKILL.md`
- with `--teams`, `.claude/settings.json` with agent teams enabled

## The `.ml-ralph/` Files

| File               | Format | Written by                             | Purpose                                                    |
| ------------------ | ------ | -------------------------------------- | ---------------------------------------------------------- |
| `RALPH.md`         | MD     | `init`                                 | The agent's instructions                                   |
| `prd.json`         | JSON   | `init` (empty draft), then the operator | The destination: problem, goal, success criteria, scope    |
| `kanban.json`      | JSON   | `init` (empty), then the agent         | The journey: current focus, up next, backlog, completed, abandoned |
| `log.jsonl`        | JSONL  | the agent and `RalphRunner`            | Append-only event log; `ml-ralph events`, `results` and the TUI read it |
| `config.json`      | JSON   | `init`                                 | Project config (name, W&B project, agent and runtime settings) |
| `runs/active.json` | JSON   | `init`, then `ml-ralph job start`      | Active training jobs (`ml-ralph job list`)                 |

`JsonFileStore` can also read `learnings.jsonl`, `research.jsonl` and `runs/history.jsonl` when they exist. The agent does not write them. It logs learnings, research and experiments as events in `log.jsonl`.

### The agent's loop

The agent alternates between four phases, logged as `phase` events:

```
UNDERSTAND → STRATEGIZE → EXECUTE → REFLECT
```

Other event types in `log.jsonl` include `thinking`, `mental_model`, `research`, `path_analysis`, `hypothesis`, `experiment`, `learning`, `decision`, `strategic_retreat`, `prd_updated`, `kanban_updated` and the older `parallel_*` events (RALPH_MD no longer asks for them). The TypeScript interfaces are at the bottom of `templates.ts`. The same events are documented in the `ralph-log-events` skill, and the file schemas are in the `ralph-file-schemas` skill. Change them together.

Experiment events can carry `tracking_run`, and `wandb_run_id` and `wandb_url` for W&B. The agent is told to log every training run's curves to the tracker in `config.json` `tracking`: a local Trackio database by default (free, offline, `trackio show` for a dashboard), or W&B when the user chooses it. The app has no tracker client.

### User control

- Hints (`ml-ralph hint`, the MCP `hint` tool, `h` in the TUI) are queued in the runner and added to the next iteration's prompt.
- The agent cannot end a run. It hands in a candidate with `<candidate_complete eval_id="...">`, and the runner decides whether to promote it. The run stops at the iteration limit (`max_iterations`).
- The agent runs with `--dangerously-skip-permissions`, so run it in a project where that is acceptable.

## Source Layout

```
src/
├── index.tsx                    # CLI entry: dispatches every command; renders <App> for `tui`
├── ui/                          # The TUI
│   ├── app.tsx                  # One screen: polls the operations, handles keys
│   ├── view.ts                  # What each panel shows, as plain lines
│   ├── ink.tsx                  # Ink-compat shim over OpenTUI
│   ├── widgets/log-event-formatter.ts
│   └── theme/
├── domain/                      # Pure types and validation
└── infrastructure/
    ├── control/                 # ops, setup checklist, run store, background run, CLI renderings, manual
    ├── mcp/                     # MCP server on stdio
    ├── ralph/                   # RalphRunner, init, eval, gates, verifier, holdout, budgets, jobs, templates
    ├── bench/                   # `ml-ralph bench`
    └── file-store/              # JsonFileStore
tests/                           # End-to-end tests against the real CLI
```

## Development

- Install: `bun install --frozen-lockfile`
- Run: `bun run dev` for the TUI, `bun src/index.tsx <command>` for anything else (a run needs an authenticated `claude` CLI)
- Check: `bun run check` (Biome and `tsc --noEmit`)
- Test: `bun test`; `bun test tests/control.e2e.test.ts` drives a real background run through the CLI and the MCP server with a stub `claude`
- Do not edit `version` in `package.json`; `.husky/post-commit` bumps it.

## Key Files

- `src/index.tsx`: entry point
- `src/infrastructure/control/ops.ts`: every operation a controller can perform
- `src/infrastructure/control/daemon.ts`: the background run
- `src/infrastructure/mcp/server.ts`: the MCP server
- `src/infrastructure/control/manual.ts`: the operator manual and MCP prompts
- `src/ui/app.tsx`, `src/ui/view.ts`: the TUI
- `src/infrastructure/ralph/runner.ts`: the agent loop and its gates
- `src/infrastructure/ralph/templates.ts`: agent prompts and log event types
- `src/infrastructure/ralph/log-parser.ts`: log, PRD and kanban parsing
- `docs/knowledge/CLAUDE_CLI_STREAM_JSON.md`: notes on the stream-json protocol
