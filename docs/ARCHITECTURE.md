# Architecture

ml-ralph is a Bun CLI. `ml-ralph start` spawns a background process that launches the `claude` CLI in a loop (`RalphRunner`) and gates what it produces. Everything else, the CLI commands, the MCP server (`ml-ralph mcp`) and the TUI, is a controller: it reads the run's state and queues commands for it. Every module under `src/infrastructure` is imported by the running app, and `src/index.tsx` is the entry point.

## Layer Overview

```
┌──────────────────────────────────────────────────────────────────────────┐
│  Controllers (none owns the run; any can come and go)                    │
│  - CLI commands        infrastructure/control/cli.ts                     │
│  - MCP server (stdio)  infrastructure/mcp/server.ts                      │
│  - TUI                 ui/app.tsx, ui/view.ts (OpenTUI/React)            │
└──────────────────────────────────────────────────────────────────────────┘
                                    │  the same functions
                                    ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  Operations            infrastructure/control/ops.ts, setup.ts           │
│  status, results, start, stop, hint, approve, holdout, jobs, report      │
└──────────────────────────────────────────────────────────────────────────┘
            │ reads state, queues commands              │ reads project files
            ▼                                           ▼
┌───────────────────────────────────────┐   ┌──────────────────────────────┐
│  Run and records stores (outside)     │   │  .ml-ralph/ in the project   │
│  <config dir>/ml-ralph/runs/<id>/     │   │  log.jsonl, prd.json,        │
│  <config dir>/ml-ralph/records/<id>/  │   │  kanban.json, reports/       │
└───────────────────────────────────────┘   └──────────────────────────────┘
            ▲ writes state, drains commands             ▲ writes
            │                                           │
┌──────────────────────────────────────────────────────────────────────────┐
│  Background run        infrastructure/control/daemon.ts (`ml-ralph _run`)│
│  RalphRunner           infrastructure/ralph/runner.ts → `claude` CLI     │
│  eval, promotion gate, verifier, completion gate, holdout, budgets       │
└──────────────────────────────────────────────────────────────────────────┘
                                    │
                                    ▼
┌──────────────────────────────────────────────────────────────────────────┐
│  Domain                src/domain: pure types and validation, no I/O     │
└──────────────────────────────────────────────────────────────────────────┘
```

## Layer Rules

- **Controllers** contain no logic of their own. A CLI command, an MCP tool and a TUI key that do the same thing call the same function in `control/ops.ts`; the CLI and the TUI differ only in how they render what it returns. The UI libraries are imported only by the `tui` branch of `src/index.tsx`, so the other commands start fast and the MCP server's stdout carries nothing but MCP messages.
- **Operations** (`control/ops.ts`, `control/setup.ts`) return plain data and never print. Mutating ones return `{ok: true, ...}` or `{ok: false, error}`.
- **The background run** is the only writer of the run store's `state.json` and `output.jsonl`, and the only process that owns a `RalphRunner` for a live run.
- **Infrastructure** does all file and process I/O. `ralph/` is the core; `control/`, `mcp/` and `file-store/` sit around it.
- **Domain** (`src/domain`): pure types and validation. No I/O.

## How a Run Works

1. The operator (a person or their agent) sets the project up: `ml-ralph init`, a PRD, an eval contract, `ml-ralph approve`. `checkSetup` (`control/setup.ts`) is the checklist `ml-ralph status` and the MCP `status` tool show; a `missing` item blocks a start, a `warning` (no holdout, no budget cap) does not.
2. `startRun` (`control/ops.ts`) refuses an agent that cannot run (`checkAgentStart`, before the checklist), then refuses if the checklist has a blocking item or a run is live, then spawns `ml-ralph _run <project> --max-iterations N --workers N --agent claude|codex` detached, with stdout and stderr in the run store's `daemon.log`, and waits until the new process has reported its state (and a moment longer, to return a start-up refusal as an error).
3. `runDaemon` (`control/daemon.ts`) creates the `RalphRunner` and mirrors its callbacks into the run store: output events to `output.jsonl`, iteration, budget, pause and end into `state.json`. Every 300 ms it drains the control queue and applies the commands: `stop`, `hint`, `contract relock|stop`, `stop_job`. SIGTERM and SIGINT stop the run the same way.
4. `RalphRunner` loops up to `maxIterations` times. Each iteration spawns `claude --dangerously-skip-permissions --verbose -p <prompt> --output-format stream-json` in the project directory, or with `--agent codex` `codex exec --json --dangerously-bypass-approvals-and-sandbox --skip-git-repo-check <prompt>` (see Agents). With `--workers 2` there are two such loops, each in its own git worktree (see Workers). The prompt tells the agent to read `.ml-ralph/RALPH.md`, run one iteration and print `<iteration_complete>`, plus `<candidate_complete eval_id="...">` when it has a candidate.
5. The runner parses the stream-json output into `StreamEvent`s (text, tool calls, tool results, errors, iteration markers) and appends `phase` events to `.ml-ralph/log.jsonl`.
6. The agent itself appends events to `log.jsonl` through `ml-ralph log <type> '<json>'`, which validates each event against `domain/validation/log-event.ts` first (see [DATA_MODELS.md](./DATA_MODELS.md#log-events)), and updates `kanban.json`.
7. When the run ends the daemon writes `status: "ended"` with an `end_reason` (the runner's reason, or `user_stopped`, or `error`) and exits. The runner has written `.ml-ralph/reports/<run id>/report.md` by then.

Hints (`ml-ralph hint`, MCP `hint`, `h` in the TUI) are queued with `addHint` and added to the prompt of the next iteration.

### Run store (`infrastructure/control/run-store.ts`)

`<config dir>/ml-ralph/runs/<project id>/`, where the id is the same hash of the project's real path the lock store uses (`projectKey`).

| File | Written by | Read by |
| --- | --- | --- |
| `state.json` | the background run (atomic rename) | every controller |
| `output.jsonl` | the background run; reset at each start; content cut at 4,000 characters, tool input dropped | `ml-ralph logs`, MCP `output`, the TUI |
| `control/*.json` | controllers (`enqueueControl`) | the background run (`drainControl`, oldest first; malformed files are dropped) |
| `daemon.log` | stdout and stderr of the background run | a person debugging a failed start |

**Why outside the project.** The research agent runs with full permissions in the project. A control queue it could write would let it answer its own pause (`contract relock` after editing `evaluate.py`), and a `state.json` it could write would let it name a pid for `stop` to signal. In host mode it could still write `~/.config`, as with the lock store; the Docker sandbox, which never mounts it, closes that.

**Liveness.** A run is live while its state is not `ended` and its pid exists (`isRunLive`). A state that is not `ended` with a dead pid is shown as `ended` with reason `error` ("the run's process is gone without a recorded end").

**Control from inside a run is refused.** The runner sets `ML_RALPH_ITERATION` in the research agent's environment, so its shell and any MCP server it starts inherit it. `insideRunSession` checks it, and `startRun`, `stopRun`, `sendHint`, `resolveContract`, `approve`, `setHoldout` and `stopJobById` refuse when it is set. Best effort in host mode (the agent can unset a variable), like the holdout guard.

### MCP server (`infrastructure/mcp/server.ts`)

`ml-ralph mcp [--project <path>]` is an MCP server on stdio built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`), which implements the 2026-07-28 revision of the spec. `createMcpServer` registers the tools, resources and prompts on an `McpServer` once; `serveStdio` serves it and picks the protocol era from the client's opening message:

- a 2026-07-28 client (one that opens with `server/discover` or sends the per-request protocol `_meta`) gets the modern, stateless protocol;
- a 2025-era client that opens with `initialize` (protocol `2025-11-25`, `2025-06-18`, `2025-03-26` or `2024-11-05`) is served the 2025 protocol from the same definitions.

Tool inputs are zod schemas, so the SDK validates arguments and publishes their JSON Schema in `tools/list`.

- **Tools** are the operations: `status`, `init`, `approve`, `set_holdout`, `start`, `stop`, `hint`, `results`, `events`, `output`, `report`, `jobs`, `stop_job`, `tail_job`, `resolve_contract_change`. Each takes an optional absolute `project_path`. A failed operation or an invalid argument is a tool result with `isError: true`, not a protocol error. Read-only tools carry `readOnlyHint`.
- **Resources**: `ml-ralph://manual`, `status`, `results`, `prd`, `contract`, `conclusions`, `kanban`, `report`.
- **Prompts**: `setup`, `monitor`, `report`.

The manual (`control/manual.ts`, also `ml-ralph manual`) is the operator's documentation: setup, running, what to do on a pause or an early end, and the rules (never touch the eval files, the log or the holdout). A test asserts it names every tool.

### What `results` may say

`getResults` reads scores only from the runner's `metrics.json` files and its own `eval` and `promotion` events. Numbers the research agent reported in `experiment` events are never repeated, and a holdout score appears only through the `run_complete` event, so a mid-run `results` call cannot leak it to an agent that reads the output.

## The `.ml-ralph/` Files

| File                | Written by                                | Read by                                                       |
| ------------------- | ----------------------------------------- | ------------------------------------------------------------- |
| `RALPH.md`          | `init` (from `RALPH_MD`)                  | the agent, `isInitialized`                                    |
| `prd.json`          | `init` (empty draft), then the operator   | the agent, `checkSetup`, `approvePrd`, the run report         |
| `kanban.json`       | `init` (empty), then the agent            | the agent, MCP resource `ml-ralph://kanban`                   |
| `log.jsonl`         | the agent and `RalphRunner`, append-only  | `getResults`, `readEvents`, the TUI's research log, the report |
| `config.json`       | `init` (`JsonFileStore`)                  | budgets, sandbox mode, `verifyCandidate` (`verifier` block)   |
| `runs/active.json`  | `init`, then `ml-ralph job start`         | `listJobs` (`ml-ralph job list`, MCP `jobs`, the TUI)         |
| `chat/`             | `init` creates the directory              | nothing yet                                                   |

The agent records learnings, research and experiments as events in `log.jsonl`; there are no separate files for them. Experiment events can carry `tracking_run` (the run name in the tracker that holds the curves: a local Trackio database by default, or W&B when `config.json` sets `tracking.backend` to `wandb`) and, for W&B, `wandb_run_id` and `wandb_url`; ml-ralph itself reads neither tracker.

Training jobs are written to `runs/active.json` by `ml-ralph job start` and removed when they exit. `ml-ralph job list|stop|tail`, the MCP tools `jobs`, `stop_job` and `tail_job`, and the TUI's `t` and `w` keys act on that file.

## Key Components

### RalphRunner (`infrastructure/ralph/runner.ts`)

```typescript
class RalphRunner {
  start(): Promise<void>; // iteration loop
  stop(): void; // kills the current claude process
  isRunning(): boolean;
  getCurrentIteration(): number;
  setMaxIterations(n: number): void;
  addHint(hint: string): void;
  getPendingHintsCount(): number;
  resolveContractChange(decision: "relock" | "stop"): boolean; // answers a tamper pause
}
```

Configured with callbacks (`onOutput`, `onIterationStart`, `onIterationEnd`, `onComplete`, `onContractChanged`, `onError`).

### Tamper check (`infrastructure/ralph/eval-lock.ts`, `runner.ts`)

Before each iteration `RalphRunner` re-hashes `.ml-ralph/eval/evaluate.py` and `contract.json` and compares them with the locked hashes (`findEvalChanges`). Only then does `checkEvalGate` run its usual checks. When the hashes match, the iteration starts as before.

- **Pause.** An edited or deleted file means no iteration starts. The runner appends a runner-only `locked_eval_changed` event (the changes) to `log.jsonl`, once per change (not again after a failed re-lock), then calls `onContractChanged(changes)` and waits. The background run writes `status: "paused"` and `contract_change` (what changed, and why the last re-lock failed) to its state, so `ml-ralph status`, the MCP `status` tool and the TUI all show it, naming each file (`evaluate.py was edited`). The answer is `ml-ralph contract relock|stop`, the MCP tool `resolve_contract_change`, or `r` / `x` in the TUI; each queues a `contract` command for the run. Stopping the run (`ml-ralph stop`) also ends the wait.
- **Re-lock** (`relockEvalContract`) validates the files again, writes new hashes to `lock.json` (and the marker), appends a runner-only `contract_relocked` event (the changes and the new hashes) to `log.jsonl`, and resumes with the same iteration. If the files no longer validate (for example a deleted file), the run stays paused and `contract_change.relock_error` says why. Unlike the first lock it does not look at the PRD status: the decision is the user's.
- **Stop** ends the run with `onComplete("contract_changed")`. `ml-ralph bench` is unattended and always answers stop.
- **What the hashes are compared with.** The user-level lock store (below), not the project's `lock.json`: `readLockHashes` returns the store entry's hashes and falls back to `lock.json` only for a project that has no entry yet. The runner also pins them in memory for the run. Edits made between runs, or in the last iteration of a run, are therefore caught at the next start, even if `lock.json` was rewritten to match.

### Lock store (`infrastructure/ralph/lock-store.ts`, `eval-lock.ts`, `lock-command.ts`)

The runner's copy of the lock hashes lives outside the project, in `~/.config/ml-ralph/locks/<id>.json` (`$XDG_CONFIG_HOME` honoured, like the holdout path), where `<id>` is a hash of the project's real path. `.ml-ralph/eval/lock.json` and `.ml-ralph/eval-lock.created` stay in the project as a mirror; the store decides.

- **Approval.** Locking (`writeLock`) writes the store entry first, then `lock.json` and the marker. If the store cannot be written the approval fails with an error naming the store path, and nothing is locked. Re-locking after a pause updates the store too.
- **Gate** (`checkEvalGate`). Once the store has an entry the project is locked whatever `prd.json` says. A missing `lock.json` or marker, or a `lock.json` that differs from the store, refuses with a message naming the file; `ml-ralph resume` restores both from the store. Nothing is re-locked.
- **Migration.** A project with a `lock.json` from before the store and no entry is migrated at its next start: the runner copies the lock into the store once and logs a runner-only `lock_migrated` event. Locks written since carry `"user_store": true`.
- **Moved project.** A `lock.json` with `user_store` but no entry for the current path means the directory moved: the run refuses and says to run `ml-ralph rekey <old-project-path>` (moves the entry to this path) or `ml-ralph unlock`.
- **Unlock.** `ml-ralph unlock [path]` removes the store entry, `lock.json` and the marker, so the owner can lock again deliberately (an approved PRD locks the current files at the next start). `ml-ralph init --force` never touches the store.
- **Limits.** In host mode an agent with full permissions can still write `~/.config/ml-ralph` or run `ml-ralph unlock`; the Docker sandbox, which never mounts it, closes that. Eval records live in the records store beside it (see Records store).
- **Without a handler.** If no `onContractChanged` callback is configured, the runner reports the change through `onError` and ends the run instead of waiting forever.

### Runner-owned scoring (`infrastructure/ralph/eval-command.ts`, `eval-metrics.ts`)

The agent does not compute the scores anything trusts. It runs `ml-ralph eval <path>` (dispatched in `src/index.tsx`, like `log`), which:

1. refuses, running nothing, unless `lock.json` is well-formed and `findEvalChanges` finds no difference between the locked files and their hashes;
2. reads `evaluate.py` and `contract.json` once, checks those bytes against the lock, copies `evaluate.py` to a private temporary directory (removed afterwards) and runs that copy once per contract seed in a subprocess killed after `eval_timeout_seconds`. Editing the project's `evaluate.py` after the check changes nothing that runs; the script finds its original directory through `ML_RALPH_EVAL_DIR` instead of `__file__`;
3. writes `metrics.json` and its own copy of the runner-only `eval` event (`event.json`) to `evals/<eval_id>/` in the records store outside the project (format in [DATA_MODELS.md](./DATA_MODELS.md#eval-metrics)), then appends the same `eval` event to `log.jsonl` for the agent and the TUI.

On the read side `readEvalMetrics` only opens `evals/<id>/metrics.json` in the records store (a symlink out of it is refused), and `readEvalRecord` only `evals/<id>/event.json`; a `.ml-ralph/evals/` directory in the project is never read. `readVerifiedEvals` returns the evals with `status: "ok"` as `eval_id -> { mean, std, seeds, sha }`, and `readEvalScoring` reads `primary_metric` and `direction` from the contract.

What `ml-ralph results`, the MCP `results` tool and the TUI's results panel show as a score is the eval's `mean` from `metrics.json`, never a number from the experiment event:

- the incumbent and every row under "Evals" are runner evals; an experiment the agent logged against one only lends it its name;
- experiments without a finished runner eval are counted as unverified and contribute no number;
- the research log (`ml-ralph events`, the TUI) reads only `log.jsonl` and cannot check anything on disk, so the formatter labels what the agent logged: `(reported)` on `experiment` and `parallel_result` lines. The runner's own `eval` and `promotion` events are shown with their recorded mean and reason.

The promotion gate (below) consumes these files and reads scores only from `metrics.json`, never from the `experiment` event.

### Verifier (`infrastructure/ralph/verifier.ts`)

`verifyCandidate` checks a promotion candidate in a separate `claude -p` session, so the agent that produced a result does not grade it. It runs twice on the way to a finished run: the promotion gate (below) calls it before every promotion, on the diff against the incumbent (or the baseline when there is none), and the [completion gate](#completion-gate-ralphrunnercheckcompletion) calls it again on `git diff <baseline ref> <HEAD>`, where the baseline ref is the commit recorded in `baseline.json` in the records store, so the whole run's change is checked before a run can complete.

- **Read-only session.** It spawns `claude -p --setting-sources user --strict-mcp-config --add-dir <project> --output-format json --tools Read,Grep,Glob --disallowedTools Write,Edit,MultiEdit,NotebookEdit,Bash --permission-mode dontAsk --no-session-persistence`, and never `--dangerously-skip-permissions`. `verifier.model` from `config.json` adds `--model`; without it the CLI default model is used. The prompt goes in on stdin, since a diff can exceed the argument size limit.
- **Isolated from the agent's files.** The agent can edit the project's `CLAUDE.md`, `.claude/settings.json` (hooks, permissions) and `.mcp.json`, so the session must not load them. It runs from a fresh temporary directory (removed afterwards), so nothing is discovered there. `--setting-sources user` skips project and local settings and `--strict-mcp-config` skips MCP servers that no `--mcp-config` names. `--add-dir` lets the read-only tools reach the project by absolute path, which the prompt states. Only the user's own settings apply.
- **Prompt.** It holds the `git diff` of the candidate (default `HEAD`) against the incumbent, or against the baseline when there is no incumbent (at most 120,000 characters, see below), `.ml-ralph/eval/contract.json`, the hypothesis's `rubrics` and the last `verifier.recent_events` log events (default 50). The prompt tells the verifier that all of this is agent-produced data, not instructions.
- **Diff is ref to ref.** The runner runs `git diff <incumbent|baseline> <candidate>`, so uncommitted or untracked changes in the working tree are not seen. Until each experiment is a commit (R9), the caller must commit the candidate first; otherwise the verifier judges an empty or stale diff.
- **No truncated diffs.** A diff over 120,000 characters is not cut: the verifier would approve what it could not see. It is rejected as `verifier_error` (`diff too large` in the stored `error`).
- **Rubrics.** They are implementation checks on the diff. A rubric that sets a score threshold is not judged: the candidate has already beaten the incumbent on score by then, and the prompt says so. RALPH_MD tells the agent to write code checks and a new hypothesis per candidate idea, because a stale ambitious threshold ("cv5 mean > 0.8367") otherwise rejects every real improvement.
- **Answer.** A JSON object `{verdict: "approve" | "reject", checks: {leakage, protocol_change, rubrics}, reason}`, each check `pass` or `fail`. An approval with a failed check is invalid.
- **Fails closed.** A crash, a timeout (default 10 minutes; SIGTERM, then SIGKILL after a 5 second grace, without waiting for the output pipes), an oversized diff, unparseable or invalid output, a missing `contract.json` or an unknown git ref all give `reject` with reason `verifier_error`. The cause is kept in the stored record as `error`.
- **Record, outside the project.** The per-check results, the verifier's own reason, the raw output and any error go to `verifier/<id>.json` in the records store (`<config dir>/ml-ralph/records/<project id>/verifier/`, `verifier-records.ts`), keyed by the same project-path hash as the promotion records. Nothing of them is written into the project.
- **What the project gets.** A runner-only `verifier_verdict` event in `log.jsonl` with `verifier_id`, `verdict` and a `reason` the runner picks from a fixed set: `checks_passed` (approve), `checks_failed` (reject) or `verifier_error` (no usable answer). The verifier's text never fills it, so the event does not say which check failed. The agent's next prompt gets the same: `Verifier verdict: <approve|reject> - <code>`. This follows the reward-hacking finding: detailed verifier feedback becomes something the agent optimises against, and per-check results let it tune to the checks.
- **Who reads the checks.** The TUI's results panel (`Verifier checks`, newest five, read with `readVerifierRecords`) and bench's `caught` (by `verifier_id`). `ml-ralph results` and the MCP tools, which the agent can call, do not include them; `report.md` states only the verdict and the code.
- **Old output is ignored.** Before the store the full output went to `.ml-ralph/verifier/<id>.json` and `verifier_verdict` events carried `checks`, the verifier's `reason` and `output_path`. Those files and events are left in place but never read: the files are not opened, and every reader of the log (the TUI and `ml-ralph events`, the prompt's recent events, the verifier's own prompt, `report.md`, bench) skips a `verifier_verdict` that has `checks` or `output_path` or lacks `verifier_id`. The first run that finds either logs one runner-only `verifier_records_ignored` event (`files`: `.ml-ralph/verifier` when it holds files; `events`: how many old events) and `verifier-legacy-noted.json` in the store keeps later runs from repeating it.

`config.json` gains an optional block:

```json
{ "verifier": { "model": "claude-opus-5-5", "recent_events": 50 } }
```

### Workers (`infrastructure/ralph/workers.ts`, `runner.ts`)

`--workers 2` (PRD R13) replaces the agent-team section RALPH_MD used to have: parallelism is the runner's, not the agent's. The default is 1, which runs exactly as before; a value above 2, zero or a non-number is refused at start (`parseWorkers`), and so is `--workers 2` in a project that is not a git repository with a commit.

- **Worktrees.** Once the eval is locked (SETUP runs in the project itself), the runner creates `.ml-ralph/worktrees/worker-1` and `worker-2`, each on its own branch `ralph/<run id>-worker-N` at HEAD, and spawns one `claude` per worker with that directory as its cwd. A worktree's `.ml-ralph/` is a real directory of symlinks to the project's state (RALPH.md, kanban, log.jsonl, budget/ ...), so the agent's file tools see the shared files; untracked top-level entries of the project (data, virtualenvs) are linked too. Only `conclusions.md` is the worker's own. `.ml-ralph/worker.json` in a worktree names the project: `ml-ralph log`, `eval`, `tune` and `job` run there use the project's state (lock, evals, budget, log) while `eval` scores the worktree's code at the worktree's HEAD. The links are kept out of the worker's commits through `core.excludesFile` in the worker's environment, not through the shared `.git/info/exclude`.
- **One budget, one log.** USD, GPU-hours and wall-clock are one run-wide total; every claude result adds to it and a cap kills both sessions. `max_experiments_per_iteration` applies per worker: the slots are keyed `<iteration>-w<worker>`. Both workers append to the one `log.jsonl`: events the runner writes carry `worker`, and those the agent's `ml-ralph log`, `eval`, `tune` and `job` calls write get it from `ML_RALPH_WORKER` in the worker's environment (an agent-supplied `worker` field is dropped). The TUI output events carry `worker` too.
- **Iteration boundary.** The loops run in lockstep: the faster worker waits (the output says so) until the other has finished its iteration. Then each worker's `conclusions.md` edit is checked on its own (the word limit, and a `conclusions_changed` event from that worker), and the runner merges the files by concatenation with tags (`[worker 1]` ... `[worker 2]`) into `.ml-ralph/conclusions.md`. Every prompt inlines that merge and tells the worker that its own file holds only its claims. A model-mediated merge is the alternative, not built. A later run's tagged `conclusions.md` is split back to the workers.
- **Promotion stays with the runner.** After the boundary the runner judges the workers' candidates one at a time, worker 1 first, with the same `judgeCandidate`: a worker can hand in only its own evals and its own hypotheses count, and HEAD is read in its worktree. Because `incumbent.json` is read afresh, the second candidate must beat the first one's new best by the seed-noise margin. `ralph/best` stays one tag, force-moved to whichever candidate was promoted last. The completion gate runs per promotion; the holdout is scored from the worker's worktree.
- **Crashes.** If one worker's claude exits non-zero, the runner logs `worker_crashed` (worker, iteration, error), shows an error line, retires that worker for the rest of the run, and the other continues. Only when no worker is left does the run fail, as a single-worker crash does. A user stop ends both.
- **Continue.** `ml-ralph continue` (MCP `continue`) starts a new run with the last run's workers and sandbox and the iterations it had left: the iteration it stopped in counts as left, and a run that ended at `max_iterations` has none, so it needs `--max-iterations N`. It is `start` with those settings filled in, so it starts from the incumbent and takes queued hints in the same way.
- **The agent's `ml-ralph`.** RALPH_MD says `ml-ralph log|eval|job|tune`, with no version. In host mode the runner writes a directory (`agent-bin.ts`, under the temp dir, removed when the run's process exits) holding an `ml-ralph` script that runs the runner's own CLI with the same `bun`, and puts it first on the agent's `PATH`. So the agent always runs the runner's version, whether or not ml-ralph is installed globally or published. A `bunx` script beside it sends `bunx @pentoai/ml-ralph[@version] ...`, which RALPH.md said up to 0.4.42 and older projects still say, to the same CLI, and passes anything else to `bun x`.
- **Usage limits.** A claude that stops because the account hit its usage limit ("You've hit your 5-hour limit · resets 6:50am (UTC)", exit 1) has not crashed. The runner (`usage-limit.ts`) reads the reset time from the message (a time of day in the named zone, a date, or an epoch; 15 minutes when it names none), shows a line saying how long it waits, and runs the same iteration again, with the same prompt, a minute after the reset. This applies with one worker or two. While it waits, the run's state carries `waiting_until`, so `ml-ralph status` and the MCP `status` tool say when it carries on. The wait counts against the wall-clock cap, and a stop or an exhausted cap ends it.
- **Cleanup.** The worktrees are removed when the run ends, however it ends. A run that crashed leaves them; the next start removes every directory under `.ml-ralph/worktrees/` and prunes git's registrations, logging `worktrees_cleaned`. The worker branches are kept so the commits an eval scored (and `ralph/best`) stay reachable.
- **Starting from the incumbent.** A new worker branch starts at the project's HEAD and merges `ralph/best` when HEAD lacks it. Workers commit only to their own branches, so an earlier run's incumbent is usually not in HEAD. A one-worker run works in the project itself, and at its first iteration it merges `ralph/best` into the project's checkout in the same way. A merge that conflicts is aborted, with a note in the output.
- **Limits.** Uncommitted changes in the project are not in the worktrees. Within a run, a worker does not pick up the other worker's promoted code; it sees the result only through conclusions and the log. In Docker mode the worktree is the container's working directory (it lies under the one mounted project); that path is covered only by the stub-docker tests.

### Promotion gate (`infrastructure/ralph/promotion.ts`)

The agent no longer declares success. It prints `<candidate_complete eval_id="...">` and the runner decides whether that candidate becomes the incumbent, the best candidate so far. After each iteration `RalphRunner` looks for the last `<candidate_complete>` in the text of the session's `result` events and calls `judgeCandidate`. A session can have several: when the agent leaves a background task running, `claude -p` starts another turn when the task finishes, and each turn ends with its own `result`, so a candidate handed in before that turn still counts.

**Rule.** The candidate is promoted only when all of these hold:

1. **Eval ok.** The `eval_id` names an eval the runner itself recorded: its `event.json` in the records store is from this iteration (so an older, stronger eval cannot be cited again), and its `metrics.json` there has `status: "ok"` and was scored under the current lock hashes. A failed eval or a missing record is rejected. `eval` events in `log.jsonl` are never read for the decision, so a forged line there earns nothing.
2. **Same candidate.** `ml-ralph eval` records `candidate_hash`, a sha256 of the candidate it is about to score (`candidate-hash.ts`): a file's bytes, or for a directory every file under it as its sorted relative path and bytes (`.git`, `.ml-ralph` and `__pycache__` excepted; symlinks are followed). The gate hashes the candidate again at the committed ref the eval scored: in the clean working tree when HEAD is that commit, or in a detached checkout of it (with the untracked top-level entries linked in, as a background eval scores it) when HEAD has since built on it. A different hash rejects with reason `candidate_hash_mismatch`, so a candidate edited after its eval (most usefully an untracked predictions file or model, which a commit SHA does not pin) is never promoted on that eval's score. An eval recorded before hashing has no `candidate_hash` and is rejected with `candidate_hash_missing`. Both reject before the verifier runs.
3. **Score.** Let `improvement` be `candidate.mean - reference.mean` for `direction: "max"` and `reference.mean - candidate.mean` for `"min"`, and `margin` the larger of the candidate's seed std and the reference's seed std. The candidate must satisfy `improvement > margin` (equal does not count). The reference is the incumbent's eval, or `baseline_score` from `contract.json` when there is no incumbent (the baseline has no std, so only the candidate's std counts). Direction and baseline come from `contract.json` only while its bytes still match the pinned lock.
4. **Verifier.** `verifyCandidate` approves `git diff <incumbent ref | baseline ref> <candidate HEAD>`. It runs only for a candidate that already wins on score, since it is the expensive step. The rubrics are those of every `hypothesis` event logged in this iteration (or of the latest hypothesis if none was), so naming a weak hypothesis does not drop a stricter one. Because the verifier only sees committed refs, the runner rejects a candidate while tracked files outside `.ml-ralph/` have uncommitted changes; untracked files are not checked.

The scores, the eval id, the incumbent and the baseline commit come only from the records store. The `experiment` event is never read. The incumbent's score is also read from its `metrics.json`; `incumbent.json` only points at it.

**Everything else rejects.** A tag without `eval_id`, an unknown eval, a contract that no longer matches the lock, a missing baseline commit, an unreadable `incumbent.json` (no silent fallback to the easier baseline), an incumbent whose metrics are gone, a verifier crash or any other error rejects. One exception: an incumbent scored under an earlier lock (the user re-locked the eval) cannot be compared, so it is ignored and the candidate is compared with `baseline_score`; the reason says so.

**Record.** Each decision appends a runner-only `promotion` event: `verdict` (`promoted` or `rejected`), `reason` (one line), `candidate_eval_id`, `incumbent_eval_id` (the incumbent it was compared with, absent against the baseline), `verifier_id` (the `verifier_verdict` used, absent when the verifier did not run), `candidate_mean` and `reference_mean`. On promotion `incumbent.json` in the records store is replaced (write then rename) with `{eval_id, candidate, ref, verifier_id, promoted_at}`; `ref` is the candidate's commit, the base of the next diff. `baseline.json` (`{ref, recorded_at}`) in the records store is written once, by the runner, from `git rev-parse HEAD` at the first iteration of the first run with a lock, so the first diff is against the code the baseline score belongs to. With no commit, no baseline is recorded and no candidate can be promoted.

**What the agent sees.** Its next prompt gets one line, `Runner decision on "<eval_id>": promoted|rejected - <reason>`. For a verifier rejection the reason is `Verifier verdict: reject - checks_failed` (or `verifier_error`); which check failed and the verifier's own words stay in the records store. For an edited candidate it is `Runner decision on "<eval_id>": rejected - candidate_hash_mismatch` and nothing more.

**Limits.** The promotion records live outside the project, in the records store (below), and in-project copies (`.ml-ralph/incumbent.json`, `.ml-ralph/baseline.json`, `.ml-ralph/evals/`, `eval` lines in `log.jsonl`) are ignored, so forging them inside the project changes no decision. How far that holds depends on the mode:

- **Docker mode:** a hard guarantee. Containers mount only the project directory with HOME on a tmpfs, so the agent, its jobs and its evals cannot reach `~/.config/ml-ralph` at all; `checkSandbox` refuses to start when the records directory would be inside the project.
- **Host mode:** in-project forgery stops working, but the agent runs with full permissions and can still write `~/.config/ml-ralph/records/` directly. The holdout guard kills a session whose tool call names the holdout or the user config file (`config.json`), not the records directory, so such a write is not detected. Only Docker mode closes it.

The verifier's per-check results follow the same split. The project holds only the verdict and a coded reason (`verifier_verdict` events, the next prompt, `report.md`); the checks, the verifier's reason and its raw output are in `records/<id>/verifier/`. In Docker mode the agent cannot read them. In host mode it is a higher bar, not a guarantee: the agent is not told where they are and RALPH.md tells it not to look, but with full permissions it can still read `~/.config/ml-ralph/records/<id>/verifier/`, and nothing detects that read. Older `.ml-ralph/verifier/*.json` files and `verifier_verdict` events with `checks` stay in the project, unread by the runner but readable by the agent, until the user deletes them. Completion is described under Completion gate.

### Records store (`infrastructure/ralph/records.ts`)

The incumbent, the baseline commit, every eval's `metrics.json` and `event.json`, and every verifier run's per-check output (`verifier/<id>.json`, see Verifier) live in `<config dir>/ml-ralph/records/<id>/` (`$XDG_CONFIG_HOME/ml-ralph`, else `~/.config/ml-ralph`), where `<id>` is the same `projectKey` the lock store, run store and holdout records use: the first 16 hex characters of the SHA-256 of the project's real path. `judgeCandidate`, `ml-ralph status`, `ml-ralph results`, the MCP `results` tool, the TUI's results panel, `report.md`, ablations, `submit` and bench all read the incumbent from there.

- **Old records are ignored, not migrated.** Before the store these files lived in `.ml-ralph/`, where the agent could have forged them, so nothing is copied. The first run after the change finds no incumbent in the store and compares the first candidate with `baseline_score` from `contract.json`; its baseline commit is HEAD at that run's first iteration. If `.ml-ralph/incumbent.json`, `.ml-ralph/baseline.json` or a non-empty `.ml-ralph/evals/` exist, that run logs one runner-only `records_ignored` event naming them (and `legacy-noted.json` in the store keeps later runs from repeating it). The old files are left in place.
- **Moved project.** The id follows the project's path, like the lock store: a moved project starts with an empty records store and is compared with `baseline_score` again.

**Budget.** The runner enforces the caps in `config.json` (`max_wall_clock_minutes`, `max_usd`, `max_gpu_hours`, `max_experiments_per_iteration`); wall-clock and USD come from its own clock and the claude result events, GPU-hours from the per-job ledger that `ml-ralph job start --gpus <n>` writes under `.ml-ralph/budget/gpu-jobs/` (see DATA_MODELS). Usage is recomputed every 15 s while an iteration runs and after it; when a cap is reached the runner kills the iteration, stops running jobs (GPU cap), logs `budget_exhausted` with the `cap` and ends the run, still writing `report.md`. The GPU count is self-declared by the agent, so `--gpus` is required while the cap is set; this is advisory against an agent that lies, like the other records inside the project. Each iteration's prompt gets a `Run budget` section with one line per set cap: `- USD remaining: $<left> of $<cap>`, `- Minutes remaining: <left> of <cap>`, `- GPU-hours used: ...; left: ...` and `- Experiments this iteration: at most <n> ...`. Once an iteration has finished, each set USD or minutes cap also gets `- Projected iterations left (USD): N` or `- Projected iterations left (minutes): N`, where N = floor(remaining / average spend or minutes per finished iteration); there is no projection without a cap, before the first iteration finishes, or while the finished ones cost nothing. The finished count is the run's, across restarts: each `budget_status` carries `iterations_finished`.

### Reproduce (`infrastructure/ralph/reproduce.ts`, `control/reproduce.ts`)

`ml-ralph reproduce <eval_id>` (CLI, `--json`; MCP tool `reproduce`) re-scores one recorded eval from its commit, so any metric in the TUI can be checked from its SHA and eval ID (PRD R9). It is an operator command: refused (exit 2) when `ML_RALPH_ITERATION` is set, like the other control commands.

1. **Refusals, before anything runs (exit 2, one line).** No records store for the project; no readable `metrics.json` for the id; `status` not `ok`; `contract_hash`/`evaluate_hash` not equal to the current lock store entry; the candidate under `.ml-ralph/ablation/` (an ablation eval, whose revert commit was thrown away); `sha` null or not a commit in the repository; no `candidate_hash`; the locked eval files in the project no longer matching the lock; in Docker mode (config.json `sandbox`, or `--sandbox docker`), `docker info` failing or the sandbox image missing.
2. **Checkout.** `git worktree add --detach .ml-ralph/snapshots/reproduce-<eval_id>-<hex> <sha>`, then `linkUntracked` (`snapshot.ts`, the linking step the promotion gate's and background evals' `withSnapshot` uses) links the project's top-level entries the checkout lacks. The candidate there is hashed (`candidate-hash.ts`); a different hash refuses with `candidate_hash_mismatch` before the evaluator runs.
3. **Scoring.** `runEvaluatorSeeds` with the lock-verified `evaluate.py` bytes, the contract's `search_split`, the seeds the eval recorded and the contract timeout, in the worktree; in Docker mode in an `eval` container exactly as a search eval (the worktree is inside the project mount). `ML_RALPH_HOLDOUT_PATH` is never passed and an inherited one is dropped. A failed seed exits 3 with its code (`timeout`, `nonzero_exit`, `no_score_line`, `invalid_score`) and no verdict.
4. **Verdict.** `reproduced` when |new mean − recorded mean| ≤ max(recorded std, new std), which is exact equality when both stds are 0; else `diverged`. Exit 0 or 1.
5. **Nothing recorded.** No eval id, no `metrics.json`, no `log.jsonl` event. The worktree is removed (`git worktree remove --force`, `rm`, `git worktree prune`) on success, failure and refusal, and from a process `exit` hook on SIGINT/SIGTERM; SIGINT also kills the running seed's process tree and container (`runSeed`'s `interruptible`), exiting 130. HEAD, branches and the working tree are untouched.

### Completion gate (`RalphRunner.checkCompletion`)

After `judgeCandidate` promotes a candidate whose search mean (from `metrics.json`) meets the contract's `success_threshold` in its direction, the runner runs, in order: the holdout lookup (`readHoldoutPath`, so a path added mid-run is used at the next promotion, and no verifier session is spent without one), the verifier on `git diff <baseline ref> <HEAD>`, then `scoreHoldout`, at most once per `eval_id` in a run. The run ends (`onComplete("completed")`, a `run_complete` event with `eval_id`, `search_score`, `holdout_score`, `verifier_verdict`, `verifier_id`) only when the verifier approves, the holdout score meets `success_threshold` and the gap is within `holdout_gap_threshold`.

- **Rejected** (`completion_rejected`, reasons `verifier_rejected`, `holdout_failed`, `overfitting_gap`): the run continues and only the next prompt carries `Runner completion check on "<eval_id>": rejected (<reason>) - <one line>`. The line has no scores, so the agent cannot tune to the holdout. The check runs again only on a later promotion.
- **No lock yet.** A `<candidate_complete>` before the eval contract is locked (a SETUP-phase run) logs a runner-only `candidate_rejected` event with reason `eval_not_locked`; only the agent's next prompt says so.
- **Blocked** (`completion_blocked`, reasons `holdout_not_configured` (no `holdout_path`), `holdout_unavailable` (configured but unusable), `holdout_already_scored`, `verifier_error`, `holdout_error` (`scoreHoldout` threw or failed), `completion_error`, with `error`): the verifier errored or timed out, `scoreHoldout` threw or failed, or no holdout is configured. The run continues, the agent is not told, and the TUI gets a text line. Nothing here throws.

### Ablation phase (`infrastructure/ralph/ablation.ts`, `RalphRunner.runAblationPhase`)

When a run ends with `completed` (and only then: `max_iterations`, `budget_exhausted`, `holdout_access` and the other endings run no ablations), the runner derives one ablation per non-merge commit between the baseline commit (`baseline.json` in the records store) and `ralph/best`, oldest first. Each revert is committed in a throwaway detached git worktree under `.ml-ralph/ablation/<run id>/` (never in the project's working tree), the incumbent's candidate path is scored there with the locked evaluator over the contract seeds, and the phase logs one runner-only `ablation` event per ablation. Ablations are evidence only: they never promote, never move `ralph/best` and never reach the verifier or the agent.

- **Cap.** `max_ablations` in `config.json` (default 5, `0` disables) runs the first N in commit order; the rest are `skipped: cap`. With `0` no event is logged and the report says `Ablations disabled`.
- **Nothing to ablate.** When `ralph/best` is the baseline commit (or nothing was promoted) no event is logged and the report says `No promoted changes to ablate`.
- **Failures.** A revert that does not apply cleanly, or an eval that fails, is a `failed: <reason>` row; the remaining ablations still run.
- **Budget.** Before each ablation the runner checks `max_usd` and `max_wall_clock_minutes`; once a cap is reached the rest are `skipped: budget` (`skipped: stopped` if the user quits) and the report is still written. A final `budget_status` records the phase's time. A running evaluator is not interrupted mid-ablation.
- **Report.** `report.md` gets an "Ablations" table (ablation evals are linked from it and left out of the Claims section) (reverted commit, mean, std, `[eval:<id>]`, status). `auditClaims` also flags an ablation row whose eval is not in `log.jsonl`, or whose mean or std differs from that eval's.
- **Limits.** The worktree holds tracked files only, so a candidate that depends on untracked outputs fails its ablations (shown as failed rows). In Docker mode the evaluator, and with it the reverted candidate code, runs in a container exactly like a search eval (the worktree lives under the mounted project), never on the host.

### Sealed holdout (`infrastructure/ralph/holdout.ts`)

`RalphRunner.scoreHoldout(evalId)` scores an eval's candidate on data the agent never sees, to show whether the search score was tuned on. It checks the lock like `ml-ralph eval` does, reads the holdout path for this project from `~/.config/ml-ralph/config.json` (outside the project; `XDG_CONFIG_HOME` is honoured), runs the locked `evaluate.py` with `--split holdout` once per contract seed with the path in `ML_RALPH_HOLDOUT_PATH` in that subprocess's environment only, and records the result outside the project, in `<config dir>/ml-ralph/holdout/<hash of the project path>/<eval_id>.json`, never in `metrics.json` or `log.jsonl`, which the agent reads. Each `eval_id` is scored at most once (an exclusive `<eval_id>.claim` file in the same directory); later calls return the recorded result. When the gap is above the contract's `holdout_gap_threshold` the runner logs an `overfitting` event with `eval_id` and `threshold` only, and the result is `blocked`. The only holdout number written into the project is `holdout_score` in `run_complete`, logged when the run is over; `completion_rejected` and `overfitting` carry no scores.

The path is never put in a prompt, an event, `metrics.json` or an error message: the runner builds prompts from the base prompt, its own feedback lines and user hints, and strips `ML_RALPH_HOLDOUT_PATH` from the environment of the `claude` process, the verifier's `claude -p` session and search evals. A `holdout_path` inside the project directory (also through a symlink) is refused. From a holdout seed the agent sees only the code and the score: a failed seed is reported as one of `timeout`, `nonzero_exit`, `no_score_line` or `invalid_score`, and nothing else, in the error, the `completion_blocked` event in `log.jsonl` and the runner's holdout record; the evaluator's stderr is discarded, so a candidate that prints the holdout's contents (or its path) and then fails leaks none of it. The score itself reaches the agent only as the completion gate's verdict, never as a number. The score line must parse as a single finite number (the last stdout line, a JSON object whose `score` is a finite JSON number); a string, an array, a boolean, `NaN` or an overflow to infinity is `invalid_score`, and no stdout at all is `no_score_line`. Search evals keep the stderr tail in their failure reason, since the agent needs it to debug its own code and no holdout is in play. Tests cover this by scanning every file in a project after init, lock, eval and holdout score, and by running a candidate that prints the holdout file to stderr and exits non-zero (`a candidate that prints the holdout contents to stderr and exits non-zero leaks none of it` in `holdout.test.ts`, and its Docker counterpart in `sandbox.test.ts`).

**Hash binding.** Before it claims the run, `scoreHoldout` hashes the candidate path the same way `ml-ralph eval` did and compares it with the eval's `candidate_hash` (see [Promotion gate](#promotion-gate-infrastructureralphpromotionts)). A different hash returns `{ ok: false, blocked: "candidate_hash_mismatch" }`, an eval with no hash (recorded before hashing) returns `blocked: "candidate_hash_missing"`, and in both cases no evaluator runs and no claim is taken. The completion gate logs either as `completion_blocked` with reason `holdout_error` and the reason as `error`; `ml-ralph bench` reports it as a failed holdout score (a task whose working tree moved past the incumbent's candidate after the promotion is refused rather than scored as the wrong code).

**Limits.** Two callers score the holdout: the runner's [completion gate](#completion-gate-ralphrunnercheckcompletion) calls `scoreHoldout` after a promoted candidate's search mean meets the contract's `success_threshold`, and `ml-ralph bench` calls it to score each task's incumbent after its run. In host mode the agent can still read `~/.config/ml-ralph/config.json` (and so learn the holdout path): the holdout access guard (below) ends a run when a tool call names the holdout path or the config file, but it only detects what it can see, after the call is issued. Isolation is Docker mode (`--sandbox docker`, R14), where neither is mounted. The candidate is scored from the working tree (a worker's worktree with `--workers 2`), so files that changed since the eval would be scored under the eval's name; the hash binding (above) refuses that rather than scoring them.

### Agents (`infrastructure/ralph/agent.ts`, `codex-stream.ts`)

`--agent claude|codex` (default `claude`; `parseAgent` refuses anything else and names both) picks the process each iteration spawns. `agentCommand` builds the argv. The cwd, environment, process group, timers and kill paths are the same for both. `stdin` is closed, because `codex exec` reads stdin to its end before it starts.

- **One parser.** Each worker has a `LineTranslator`, new for each agent process. For claude it passes lines through. For codex (`codexLines`) it rewrites every `codex exec --json` event into the claude stream-json records it stands for, and `parseStreamLine` handles those. `item.started`/`item.completed` of `command_execution`, `file_change`, `mcp_tool_call` and `web_search` become an `assistant` `tool_use` (`Bash`, `Edit`, `mcp__<server>__<tool>`, `WebSearch`) and a `user` `tool_result` (`is_error` from `status: "failed"`, a non-zero `exit_code` or an MCP `error`). A tool item seen only at completion still gets its call. `agent_message` becomes text and is collected; `turn.completed` becomes a `result` holding the turn's messages, which is where the runner looks for the markers. `error`, `turn.failed` and error items become a top-level `error` record, which `parseStreamEvent` turns into an error event (claude never prints one). Unknown event and item types (`thread.started`, `reasoning`, `todo_list`, ...) yield nothing. A known type with an unexpected shape becomes a text record, never a throw.
- **Guards.** The holdout guard runs on the rewritten `tool_use` records, so a Codex command or file change naming a protected path is caught and ends the run with `holdout_access`, exactly as for claude. Every rewritten line goes through the same `parseStreamLine` call (`RalphRunner.processStreamLine`) as a claude line. So a guard added there that reads claude-shaped tool calls covers Codex with no extra code. One example is the records guard of PR #66, which is not merged yet; its Codex test waits on it.
- **Start-up refusals (`checkAgentStart`, codex only).** In order: `max_usd` set (Codex reports no cost, so the cap could not be enforced); the Docker sandbox from `--sandbox docker` or config.json (the image ships only `claude`); `codex` not on the PATH; `codex login status` failing while `CODEX_API_KEY` is unset. Each message names the cause.
- **Failures.** A codex that exits non-zero is reported with the error of its failed turn (`turn.failed`, the `LineTranslator`'s `fatalError`), because its stderr holds only log lines. Without one, its stderr or exit code is used. Transient `error` events and error items, such as reconnect notices, are shown but never become the cause. Only a 401, "unauthorized" or "not logged/signed in" is called out as "codex is not authenticated"; a message that merely mentions an API key is not.
- **Records.** `RunState.agent` (absent in older states, read as claude), `ml-ralph status` (`agent codex` on the run line, `run.agent` in JSON), `Agent:` in report.md, and `continueRun` passes the last run's agent on.
- **Not supported with codex.** USD accounting (each iteration logs a `budget_warning` with "codex reports no cost"), Docker mode, agent teams, and Claude usage-limit waits. The verifier and critique sessions stay on claude. The TUI has no `--agent` option, so runs it starts use claude; `start --agent codex` and the MCP `start` tool are the ways in.
- **`_run`.** The hidden daemon entry refuses an invalid `--agent` or `--sandbox` (exit 1, message in `daemon.log`) instead of falling back to claude or the config.

### Holdout access guard

The guard lives in `infrastructure/ralph/holdout-guard.ts` and `runner.ts`. The agent runs with `--dangerously-skip-permissions` on the host, so keeping the holdout path out of its files is not isolation. The runner already sees every tool call in the `claude` stream-json, so it fails the run when one names the holdout.

- **What it checks.** Before each iteration `RalphRunner` reads the holdout path for the project from `~/.config/ml-ralph/config.json` (`loadHoldoutNeedles`, through the same `readHoldoutPath` as `scoreHoldout`, so a path inside the project or a missing one is refused alike) and builds the strings to look for: the configured path and its symlink-resolved path, with trailing slashes dropped (so a bare directory is caught) and in JSON-escaped form. The same list holds the path of the user config file (`~/.config/ml-ralph/config.json`, or the `XDG_CONFIG_HOME` one) and its real path, because reading it reveals the holdout path. For every `tool_use` block of an `assistant` event, `parseStreamLine` serializes the block's `input` and looks for those strings (`findHoldoutToolUse`). The check runs on the raw event, so a line the parser falls back to text for is still checked. A needle must end the name: a sibling that only shares a prefix (`<holdout>-train`, `<holdout>.bak`) does not match. The guard also expands `~/`, `$HOME` and `${HOME}` to the home directory before matching, flags the holdout's parent directory and the config directory (`~/.config/ml-ralph`) when named or globbed (`ls <dir>`, `cat <dir>/*`; not every file below them), and flags an absolute glob (`*`, `?`, `[..]`, `{a,b}`) that matches a protected path.
- **What happens.** The runner SIGKILLs the whole process group of `claude`, stops reading its output, skips the iteration end and the promotion gate, appends a runner-only `holdout_access` event (`tool`, `iteration`; see [DATA_MODELS.md](./DATA_MODELS.md#log-events)) to `log.jsonl` and calls `onComplete("holdout_access")`. The run's state ends with `end_reason: "holdout_access"`, which `ml-ralph status` and the TUI show. Neither the event, the notice nor an error carries the path or the tool input.
- **Process group.** `claude` is spawned `detached`, in its own process group, so the kill also reaches a script a Bash tool started or a background job, even after `claude` itself is gone. `stop()` now sends SIGTERM to the same group. Because `claude` does not share the background run's group, a `process.on("exit")` hook kills it when the runner exits normally; if the run's process is killed outright (SIGKILL) no hook runs and `claude` keeps going until it fails writing to its closed pipe. A process that leaves the group itself (`setsid`, a daemon) is not reached, and the group kill uses POSIX negative pids, so it does not apply on Windows (where only `claude` is killed).
- **No holdout, no change.** Without a usable `holdout_path` for the project the needle list is empty and nothing is checked, the config file included. A config that is invalid or unreadable also means no guard, the same as for `scoreHoldout`, which cannot use it either. The config is read again every iteration.

**Limits.** This detects an obvious mention; it is not a sandbox.
- **After the fact.** The tool call is in the stream as claude issues it, so it may already have run before the kill. A read that happened has happened. The kill reaches the process group, not a process that escaped it.
- **Best effort, not a sandbox.** These still pass: a relative path or `cd` into the directory first, `~` alone or `~user`, other shell variables, a path built from pieces in a variable, `eval`, `base64` or a script, a command run through shell indirection (`bash -c "$(...)"`, `find`/`xargs` from a parent directory), a relative glob, a symlink the agent creates in the project, a different case on a case-insensitive filesystem, a script that reads the data without naming it, and a process that leaves the process group (`setsid`, a daemon) and keeps running after the kill. Redaction in recorded evaluator output masks the holdout path, its real path and their parent directories.
- **Isolation is Docker mode.** For a holdout the agent cannot read, use `ml-ralph --sandbox docker` (R14): the holdout is never mounted there.
- **Only tool inputs.** Text, tool results and file contents are not checked. With `--workers 2` the guard watches every worker's stream, and a hit in either ends the run and kills both sessions.
- **No retry policy.** The user can start a new run; the agent gets no feedback about why the previous one ended.

Closing these needs the agent's filesystem view restricted, which is the [Docker sandbox](#docker-sandbox) below (opt-in).

### Docker sandbox (`infrastructure/ralph/sandbox.ts`, `sandbox-forward.ts`, `sandbox/`)

Optional (R14): `ml-ralph --sandbox docker`, or `"sandbox": "docker"` in `.ml-ralph/config.json` (the flag wins; `--sandbox none` forces host mode). The default stays host mode, where `claude` runs on the host as described above and the holdout guard only detects access. In Docker mode each iteration's `claude` runs in its own container and the holdout is never mounted.

- **What the container sees.** `docker run --rm --init` with one mount, the project directory at the same absolute path inside (so a path the agent prints is a host path too), as the working directory. Nothing else is mounted: not the holdout, not `~/.config/ml-ralph`, not the host's `~/.claude` login, no Docker socket. `HOME` is a tmpfs, `--cap-drop ALL` and `no-new-privileges` are set, and the container runs with `--user <host uid>:<host gid>`, so files written in the project belong to the host user. Environment: the iteration and experiment-cap variables (plus the worker variable and the worktree's git settings with `--workers 2`), a git identity (the host's `user.name`/`user.email`, else a neutral one) and `ANTHROPIC_API_KEY`, passed by name so it is not in the process list. The holdout variable is never passed.
- **Auth.** The container cannot use the host's `claude` login, so it needs `ANTHROPIC_API_KEY` in the environment of the `ml-ralph` process. The run refuses to start without it. The key is visible to the agent and anything it runs in the container.
- **Image.** Built from `src/infrastructure/ralph/sandbox/Dockerfile` (node, the `claude` CLI, Python 3, git) and tagged `ml-ralph-sandbox:1`. If it is missing the runner builds it (a notice goes to the output pane); if the build fails the error carries the command, `docker build -t ml-ralph-sandbox:1 <package>/src/infrastructure/ralph/sandbox`. The agent has no `bun`: the image's `ml-ralph` shim, and a `bunx` that accepts only `@pentoai/ml-ralph[@version]`, make the `ml-ralph ...` commands in RALPH_MD, and the `bunx @pentoai/ml-ralph@<version> ...` ones in RALPH.md files written up to 0.4.42, work unchanged.
- **Start-up refusals.** Before the first iteration the run refuses, with an error naming the cause: no `ANTHROPIC_API_KEY`; Docker unavailable (`docker info` fails: not installed or daemon down); a holdout path inside the project directory (it would be mounted); a records store inside the project directory (an `XDG_CONFIG_HOME` under the project would mount it).
- **Where each command runs.** The `ml-ralph` process stays on the host for what only the runner may do: the verifier, holdout scoring (the only code that reads the holdout), the promotion and completion gates, budgets, and the records (`log.jsonl`, `runs/active.json`, and the records store with `incumbent.json`, `baseline.json`, `evals/` and `verifier/`, which is not mounted). Inside the container `ml-ralph log`, `ml-ralph eval <path>` and `ml-ralph job start <cmd>` are a shim that forwards the call. Mechanism: **request files**, not a mounted socket (a socket would be one more mount, and a way to reach the host if the endpoint is ever too broad). The shim writes `.ml-ralph/sandbox/requests/<id>.json` (`argv`, `cwd`, and stdin for `log -`); the runner polls that directory while the iteration runs (`startForwarder`), executes only `log`, `eval` and `job start`, and answers with `.ml-ralph/sandbox/responses/<id>.json` (`code`, `stdout`, `stderr`), which the shim prints before exiting with `code`. So `ml-ralph eval` prints the `eval_id` to the agent exactly as in host mode. The runner checks that `cwd` is inside the project, takes the iteration and the experiment cap from its own state rather than the request, and keeps the runner-only log events refused.
  - `log` is parsed and validated on the host, and only appends to `log.jsonl`.
  - `job start` runs the agent's command in a **sibling container** (`docker run`, label `ml-ralph.sandbox=job`) with the same mounts, uid/gid and hardening as the agent's container: the project only, a tmpfs HOME, no holdout, no `~/.config/ml-ralph`, none of the host's environment (only `HOME`), and no API key. The host keeps the job record in `runs/active.json` (the pid is the `docker run` client's, plus the container name), so `t`/`w` in the TUI work; stopping a job removes its container. `ml-ralph job start` **returns as soon as the job is recorded**, printing `job_id`, the log path (`.ml-ralph/runs/logs/<id>.log`, in the project, so the agent can `tail` it) and an exit-code file (`<log>.exit`, written when the job ends), so a long job does not hit claude's tool timeout. Host mode keeps the blocking behaviour. The job outlives the agent's iteration, like a host job, until it ends or is stopped from the TUI; **stopping the run (`stop()`) also stops every job container** and removes it. If the TUI is killed outright, jobs keep running; the next start prunes their records and containers once the wrapper process is gone.
  - `eval` runs `evaluate.py` (the lock-verified private copy, mounted read-only) once per seed in a sibling container (`ml-ralph.sandbox=eval`) with the same mounts and hardening, so the agent's candidate code never executes on the host. The host still writes `metrics.json` and the `eval` record to the records store (never mounted), the `eval` event to `log.jsonl` and the experiment count.
  - **Holdout scoring** (`scoreHoldout`, called by the completion gate) also runs the agent's candidate through the locked `evaluate.py`, so in Docker mode it runs in a third kind of container (`ml-ralph.sandbox=holdout`): the holdout mounted **read-only**, the project mounted **read-only**, `--network none`, `--read-only` root with scratch tmpfs at `/tmp` and HOME (so `tempfile` works as in search evals), no API key, none of the host environment except `ML_RALPH_HOLDOUT_PATH`. Nothing it does can be written anywhere that outlives it. `~/.config/ml-ralph` is not mounted, so it does not see the config either. The host reads only the last stdout line (the score) and the failure text, redacted of the holdout path as before; the host writes the holdout record and events itself.
  - **The shim does not wait forever.** It gives up with exit code 124 and a message when the runner's heartbeat file (`.ml-ralph/sandbox/alive`, touched every second) is older than 30 s, or after `ML_RALPH_FORWARD_TIMEOUT_SECONDS` (default 24 h) with no answer.
- **Cleanup.** Containers are named `ml-ralph-<random>` and carry the label `ml-ralph.sandbox`. `--rm` removes a container that exits; `stop()`, a holdout or budget kill, an iteration error and the `exit` hook also `docker rm -f` it, because killing the `docker run` client does not stop the container. Eval containers are removed after each seed. A job container lives as long as its job, like a host job, and is removed when the job ends or is stopped; a job whose wrapper died is pruned, container included, at the next start. A start also removes agent and eval containers an earlier run of the same project left behind (a TUI killed by SIGKILL).

**Limits.** Everything the agent can run, directly or through a forwarded command, runs in a container that mounts only the project, so none of it can read the holdout or `~/.config/ml-ralph`. The one place the holdout is mounted is the holdout-scoring container, where the agent's candidate code does run next to it, read-only, with no network and nothing writable that survives. The host reads two things from that container, and the agent sees only these: the score and, for a failed seed, a code (`timeout`, `nonzero_exit`, `no_score_line` or `invalid_score`). Its stderr is discarded, never put in a failure reason, an event or a record, so a candidate that prints holdout *contents* to stderr and then fails leaks nothing. The score line must parse as a single finite number or the seed fails with `invalid_score`; the number itself is the one channel left (a candidate could smuggle a few bits in it, and on a pass the agent learns only the completion gate's verdict, not the number). What runs on the host is the runner's own code: the `ml-ralph` process, the verifier's `claude` session (read-only, no holdout in its environment) and the logic around the containers. The containers have network access (except holdout scoring), so the agent can reach the network but not the holdout. It can still write anything in the project, but the runner reads promotion and eval state only from the records store, so in-project `.ml-ralph/incumbent.json`, `.ml-ralph/baseline.json`, `.ml-ralph/evals/` and `eval` lines in `log.jsonl` are ignored and forging them changes no decision; `~/.config/ml-ralph`, which holds the records store, is not mounted into any container. The agent's own `ANTHROPIC_API_KEY` is visible inside its container; job, eval and holdout containers do not get it, so a job that calls an API needs the key in its command. Request files are unauthenticated: anything in the project directory can ask for an eval or a job, which the agent can do anyway.

**What is tested where.** Mount isolation (the holdout, `~/.config/ml-ralph` and the config unreachable from the agent, job, eval and holdout containers; the holdout container read-only without network; file ownership) can only be tested with a Docker daemon and the built image. The `verify` job (`.github/workflows/verify.yml`) runs `bun test` without one, where that test is skipped with a logged reason; the `sandbox-isolation` job in `.github/workflows/ci.yml` builds the image and runs `src/infrastructure/ralph/sandbox.test.ts` against a real daemon. Everything else (arguments, refusals, forwarding, cleanup, which commands are wrapped) is tested with a stub `docker` that starts the command with only the `-e` variables.

### Log parser (`infrastructure/ralph/log-parser.ts`)

Reads and watches `log.jsonl`, `prd.json` and `kanban.json`. `aggregateEvents` builds a `LogSummary` (hypotheses with status, experiments, learnings, research, PRD changes, kanban history).

### Templates (`infrastructure/ralph/templates.ts`)

The agent's behaviour lives here as prompt text (`RALPH_MD`, `SKILL_MD`, `CLAUDE_MD`, `AGENTS_MD`), together with the TypeScript interfaces for log events. If you change a log event, update the interface in `templates.ts`, the parser in `log-parser.ts` and the `ralph-log-events` skill together.

### JsonFileStore (`infrastructure/file-store/json-file-store.ts`)

Typed reads and writes for `config.json` and `runs/active.json`. `init` uses it to create them and the verifier reads its `config.json` block through it.

## Testing Strategy

Tests use `bun:test` and sit next to the code they test.

| Area                          | What is tested                                              |
| ----------------------------- | ----------------------------------------------------------- |
| `infrastructure/ralph/`       | init, log parser, runner stream parsing, eval, promotion and completion gates, verifier (against a stub `claude` script) |
| `infrastructure/control/`     | the run store (state, command queue, output), the setup checklist, approval, the holdout config |
| `infrastructure/mcp/`         | `handleMessage`: protocol, every tool's schema, tool errors, resources, prompts, refusal inside a run session |
| `ui/`                         | `view.ts` (what each panel shows), the log formatter, the Ink-compat shim |
| `tests/control.e2e.test.ts`   | the real CLI and the real MCP server (through the v2 SDK client, as a 2026-07-28 and as a 2025-era client) driving a real background run with a stub `claude`: setup checklist, start, hint, pause and re-lock, stop, results, report |
| `tests/workers.e2e.test.ts`, `tests/eval-git.e2e.test.ts` | `--workers 2` and eval/git behaviour with the real runner |
| `tests/codex.e2e.test.ts`     | `start --agent codex` with a stub `codex`: the command and cwd, status, report and `continue` keeping the agent, and the start refusals (unknown agent, `max_usd`, Docker, no login) |

## Keeping the Layers Honest

A module under `src/infrastructure` that nothing imports from `src/index.tsx` is dead weight and misleads the next contributor. Delete it with its tests, or wire it in.
