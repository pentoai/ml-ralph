# ml-ralph

[![npm version](https://img.shields.io/npm/v/@pentoai/ml-ralph.svg)](https://www.npmjs.com/package/@pentoai/ml-ralph)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

An autonomous ML research loop that does not take the agent's word for its results. ml-ralph runs the experiment loop in the background (planning, execution, analysis, learning extraction) and scores, reviews and gates every result itself.

You operate it from the **CLI**, from any **MCP client** (Claude Code, pi, an IDE) or in a small **TUI**. All three call the same operations, and the run is a background process: it keeps going when you disconnect.

## Getting started

```bash
cd my-ml-project            # a git repository with at least one commit
bunx @pentoai/ml-ralph init
bunx @pentoai/ml-ralph status
```

`status` prints a setup checklist and the one thing to do next. A project is ready when it has:

1. a PRD in `.ml-ralph/prd.json` (problem, goal, success criteria);
2. an eval contract: `.ml-ralph/eval/evaluate.py` and `.ml-ralph/eval/contract.json` (metric, seeds, thresholds, baseline score);
3. your approval: `ml-ralph approve`;
4. optionally, a sealed holdout outside the project (`ml-ralph holdout set <path>`) and budget caps. Without a holdout a run can promote candidates but never complete.

`ml-ralph manual` explains each step. Then:

```bash
ml-ralph start --max-iterations 10   # runs in the background
ml-ralph status                      # state, iteration, budget, next step
ml-ralph results                     # runner-verified scores and promotions
ml-ralph reproduce <eval_id>         # score a recorded eval again from its commit
ml-ralph logs --follow               # the agent's output
ml-ralph stop                        # ends the run and writes the report
ml-ralph continue                    # starts the last run again with its settings and the iterations it had left
ml-ralph tui                         # live view with the same actions
ml-ralph board <snapshot.json>...    # one static page tracking several runs
ml-ralph submit                      # send the incumbent to Kaggle, keep the score from the agent
```

### Let your agent operate it (MCP)

`ml-ralph mcp` is an MCP server on stdio, built on the [MCP TypeScript SDK v2](https://ts.sdk.modelcontextprotocol.io/v2/) (`@modelcontextprotocol/server`). It speaks the current spec revision (2026-07-28) and still serves clients that only speak the 2025 revisions. Register it once and ask your agent to set the project up, start a run and report back:

```bash
claude mcp add ml-ralph -- bunx @pentoai/ml-ralph mcp
```

| | |
|---|---|
| **Tools** | `status`, `init`, `approve`, `set_holdout`, `start`, `stop`, `hint`, `results`, `events`, `output`, `report`, `jobs`, `stop_job`, `tail_job`, `resolve_contract_change` |
| **Resources** | `ml-ralph://manual`, `status`, `results`, `prd`, `contract`, `conclusions`, `kanban`, `report` |
| **Prompts** | `setup`, `monitor`, `report` |

Tool inputs are typed (zod schemas published as JSON Schema), and read-only tools are annotated as such. Every tool takes an optional `project_path`; the default is the directory the server was started in (or `--project <path>`). The agent you operate ml-ralph with is the *operator*; the research itself is done by a separate Claude Code session the runner spawns. Control commands and tools (`start`, `stop`, `approve`, `holdout set`, `hint`, `contract`) are refused inside that research session.

### Requirements

- [Bun](https://bun.sh/) v1.0+
- git, and Python for your `evaluate.py`
- [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI, installed and authenticated (it is the default research agent), or another agent: see [Agents](#agents)

## How it is put together

```
 CLI commands ─┐
 MCP server  ──┼─► operations ─► run store (~/.config/ml-ralph/runs/<project>/) ◄─ background run
 TUI ──────────┘   (control/ops.ts)   state.json · control/ · output.jsonl          (RalphRunner → agent)
```

`ml-ralph start` spawns the run as a detached process. It writes its state and the agent's output to a run store outside the project and reads commands (stop, hint, contract decision, stop a job) from a queue there. The store is outside the project for the same reason the eval lock is: the research agent has full permissions in the project and must not be able to answer its own pause. See `docs/ARCHITECTURE.md`.

## The cognitive framework

ml-ralph operates as a paranoid scientist. Its core assumption: results are probably misleading, data is probably corrupted, and conclusions should be broken before they're trusted. It allocates roughly 70% of effort to understanding and verification, 20% to strategy, and 10% to execution.

The agent works through a 4-phase cognitive cycle:

```
UNDERSTAND → STRATEGIZE → EXECUTE → REFLECT
     ↑                                  │
     └──────────────────────────────────┘
```

**Understand** — Verify data integrity (row counts, label distributions, sample inspection). Run exploratory analysis. Research prior art. Build a mental model and explicitly list all assumptions. Nothing happens until this is done.

**Strategize** — Generate 3–5 competing hypotheses. For each: what's expected, why, and what will be learned. Think 5–6 steps ahead. Pick the path with the best learning-to-effort ratio. Run the smallest experiment that tests the hypothesis.

**Execute** — Run the experiment. Log metrics and observations as work happens, not after. Surprises are more valuable than confirmations.

**Reflect** — Verify results are real, not artifacts of bugs, leakage, or evaluation errors. Try to break your own result before trusting it. Then decide:

- Too good? → Verify harder
- Verified and promising? → Strategize next step
- Surprised or confused? → Go back to Understand
- Stuck after 2–3 experiments? → Strategic retreat to Understand
- All success criteria met and verified? → Hand in a candidate; the runner decides

Strategic retreat — going back to understand when stuck — is a first-class concept, not a failure. Understanding is progress.

## Conclusions

`.ml-ralph/conclusions.md` keeps what the agent has learned as at most 300 words of scoped, revisable claims. `ml-ralph init` creates it (empty), and the runner creates it at start if an older project lacks one. Each iteration's prompt inlines it plus the last N log events (`recent_events` in `config.json`, default 30) instead of the whole `log.jsonl`, so the prompt stays flat as a run grows.

The agent may change the file only with a `conclusions_changed` event whose reason is `contradiction`, `new_category`, `flipped_recommendation` or `refinement`. If an iteration leaves it over 300 whitespace-separated words, or changed without such an event, the runner restores the previous version, logs `conclusions_rejected` with the reason and says why in the next prompt.

## Agents

`ml-ralph start --agent <agent>` picks the agent that runs each iteration. `claude` (Claude Code) is the default. Any other agent is driven over [ACP](https://agentclientprotocol.com), the Agent Client Protocol, with the model and login it is already configured with:

| `--agent` | Set up |
| --- | --- |
| `codex` | `npm install -g @agentclientprotocol/codex-acp @openai/codex`, then `codex login` |
| `pi` | `npm install -g pi-acp @earendil-works/pi-coding-agent`, then `pi` and `/login` |
| `opencode` | `npm install -g opencode-ai`, then `opencode auth login` |
| `cursor` | the [Cursor CLI](https://cursor.com/cli), then `cursor-agent login` |
| `"acp:<command>"` | any other command that starts an ACP agent on stdio |

Several agents, separated by commas, are an order: `--agent claude,codex` runs on Claude, and when Claude is at its usage limit the same iteration runs again on Codex at once. Claude takes over again at the first iteration after its limit resets. With every agent at its limit the run waits for the first reset. The verifier and the job critique use the same agents in the same order. `ml-ralph continue` keeps the setting.

`start` opens a session with each ACP agent, which calls no model, and refuses to start when one is missing or not signed in. The holdout and records guards read ACP tool calls as they read Claude's; an agent that runs a tool without reporting its input ends the run, because nothing could check it. Agents other than Claude do not run with `max_usd` set (they may report no cost) or in the Docker sandbox (its image has only `claude`).

## Two workers

`ml-ralph start --workers 2` runs two iteration loops at once, each with its own `claude` process in its own git worktree (`.ml-ralph/worktrees/worker-1` and `worker-2`, removed when the run ends). The project's untracked files (data, a virtualenv) are linked into each worktree, also those inside a tracked directory such as a `data/` with a `.gitkeep`. They are links, not copies, so both workers read and write the project's one file, and in Docker mode a link whose target is outside the project dangles. The default is 1; more than 2 is refused, and the project must be a git repository with at least one commit. The workers share the run budget (USD, GPU-hours and minutes are one total; `max_experiments_per_iteration` applies to each worker) and `log.jsonl`, where every event carries `worker`. They start once the eval is locked and wait for each other at the end of every iteration, where the runner merges their `conclusions.md` files by concatenation under `[worker 1]` / `[worker 2]` tags; both read the merge next. The runner then judges their candidates one at a time, so the second must beat the new best by the seed-noise margin, and `ralph/best` stays one tag. If one worker's `claude` crashes, a `worker_crashed` event is logged and the other worker carries on. A new run's worker branches start from the incumbent (`ralph/best`), and so does a one-worker run's project checkout. When the Claude account hits its usage limit, the run waits until the reset and repeats the iteration; it does not crash, and `ml-ralph status` shows when it carries on. A run that crashed leaves its worktrees behind; the next start removes them.

## Commit before every eval

The runner keeps its copy of the eval lock hashes in `~/.config/ml-ralph/locks/`, keyed by project path, so deleting `.ml-ralph/eval/lock.json` or the marker does not unlock anything. `ml-ralph resume` restores them from the store, `ml-ralph unlock` clears the lock so you can lock again on purpose, and `ml-ralph rekey <old-path>` moves the entry after you move the project directory. `ml-ralph init --force` never touches the store.

The runner's promotion records (the incumbent, the baseline commit, and every eval's `metrics.json` and `eval` record) live outside the project too, in `~/.config/ml-ralph/records/<id>/` under the same key. The promotion gate reads only those, so files the agent writes under `.ml-ralph/` cannot forge a promotion. Records left in `.ml-ralph/` by older versions are ignored, not migrated: the first run after upgrading logs `records_ignored` and compares against the contract's `baseline_score`. In Docker mode no container can reach that directory; in host mode the agent could still write it.

Every eval is tied to a commit, so a metric can be reproduced from code. `ml-ralph eval` records the HEAD SHA as `sha` in `metrics.json` and in the runner's `eval` event. If tracked files outside `.ml-ralph/` have uncommitted changes, it exits non-zero with `commit your changes before eval` and scores nothing; the agent is told (in RALPH.md) to commit before each eval, and the runner never commits for it. Outside a git repository, eval warns, records `sha: null` and still scores.

`ml-ralph reproduce <eval_id> [--json]` checks that claim for one eval. It checks the eval's commit out into a throwaway detached worktree under `.ml-ralph/snapshots/` (with the project's untracked files, such as data, linked in, also those inside a tracked directory; they are links, not copies, and in Docker mode a link whose target is outside the project dangles), checks the candidate there still hashes to the eval's `candidate_hash`, runs the locked `evaluate.py` on the search split with the eval's seeds (in an eval container in Docker sandbox mode), and prints `recorded: mean=… std=…`, `reproduced: mean=… std=…` and `verdict: reproduced|diverged`. The verdict is `reproduced` when |new mean − recorded mean| ≤ max(recorded std, new std), so exact equality when both stds are 0; it exits 0 for reproduced and 1 for diverged. It refuses with exit 2 and runs nothing when the project has no records store, the eval has no `metrics.json`, its status is not `ok`, it was scored under a different eval lock than the current one, it is an ablation eval, its commit is not in the repository, or the candidate hash differs (`candidate_hash_mismatch`); a seed that crashes or times out exits 3 with no verdict. It records nothing: no `log.jsonl` event and nothing in the records store, and the worktree is removed afterwards, also on Ctrl-C. It is refused inside the agent's session, and the holdout is never scored.

Numeric sweeps go through `ml-ralph tune --space space.json --trials N --sampler tpe|cmaes --command "<train cmd with {param}>"`: the agent chooses the space, Optuna (needs `pip install optuna`, plus `cmaes` for CMA-ES) owns the trials, and each trial is scored by the runner like `ml-ralph eval`. Trials count against the experiment, USD and wall-clock caps below. Tune never promotes; its best trial is only a candidate.

When the runner promotes a candidate it force-moves the git tag `ralph/best` to the promoted commit. A candidate is rejected if HEAD moved after its eval, since the score belongs to the older commit. If the tag cannot be moved, the runner logs `tag_failed` with the error and the promotion stands. `ml-ralph results` and the TUI show the short SHA next to each verified score, and `—` when the eval has none.

## When a run completes

The runner alone decides promotion and completion; the agent only hands in candidates with `<candidate_complete>`, which it may refuse. After a promotion whose search score (from the runner's own eval and `metrics.json`) meets the contract's `success_threshold` in the contract's direction, the runner:

1. checks that a `holdout_path` is configured for the project in `~/.config/ml-ralph/config.json` (it is read again at every promotion, so one added mid-run is used next time);
2. runs the independent verifier on the whole diff since the baseline commit;
3. scores the sealed holdout once for that `eval_id`.

The run ends with a `run_complete` event (eval id, search score, holdout score, verifier verdict) only if the verifier approves, the holdout score meets `success_threshold` and the search-holdout gap is within `holdout_gap_threshold`.

Otherwise the run continues. A failed check logs `completion_rejected` with reason `verifier_rejected`, `holdout_failed` or `overfitting_gap`; the agent's next prompt gets the verdict and one line of reason, with no scores. A check that could not run (verifier error or timeout, unreadable holdout, no `holdout_path`) logs `completion_blocked` with the error or reason `holdout_not_configured`, and the agent output (`ml-ralph logs`, the TUI) shows it (`Completion blocked for <eval_id>: holdout_not_configured (...)`; the `completion gate` tests in `src/infrastructure/ralph/runner.test.ts` assert that line). The check runs again only on a later promotion.

## Run budgets

By default a run is limited only by the iteration count. Add any of these optional keys to `.ml-ralph/config.json` to cap it further; an unset key is not enforced.

```json
{
  "max_wall_clock_minutes": 240,
  "max_usd": 25,
  "max_gpu_hours": 40,
  "max_experiments_per_iteration": 3
}
```

- `max_wall_clock_minutes` — minutes of wall-clock time for the run. A timer checks it during the iteration and stops the claude process when it is reached.
- `max_usd` — dollars spent, from `total_cost_usd` in claude's `result` events (an API-equivalent estimate, not a subscription bill). That field is the session's running total, so a session with several `result` events (one per turn when the agent leaves a background task running) counts its last total once. Checked at each result event, so one iteration's overshoot is possible.
- `max_gpu_hours` — GPU-hours used by the run's jobs: the sum of `--gpus` × runtime over jobs started with `ml-ralph job start --gpus <n> ...`, finished and running. The GPU count is self-declared (nothing is read from `nvidia-smi`), so while this key is set `job start` refuses a call without `--gpus`, and refuses any start once the run has used the cap. The runner recomputes usage every 15 s while an iteration runs and after each one; at the cap it stops running jobs and ends the run. Usage is kept per job under `.ml-ralph/budget/gpu-jobs/`, so it survives job ends and restarts; a run that predates the key starts at 0.
- `max_experiments_per_iteration` — `ml-ralph eval` calls per iteration. Once reached, further calls exit non-zero with `experiment cap reached for this iteration (<n>)`. The runner pins the cap it read at start in the claude environment (`ML_RALPH_MAX_EXPERIMENTS`, with `ML_RALPH_ITERATION`), and eval applies the smaller of that and `config.json`; with a cap set and no iteration id, eval refuses, so it only runs inside the runner's agent session.

When `max_wall_clock_minutes`, `max_usd` or `max_gpu_hours` is reached the run ends with reason `budget_exhausted` (the event's `cap` is `wall_clock`, `usd` or `gpu_hours`), logged in `log.jsonl`. After each iteration the runner logs a `budget_status` event (`usd_spent`, `elapsed_minutes`, `gpu_hours_used` when `max_gpu_hours` is set, and the caps); an iteration with no `total_cost_usd` counts as $0 and logs `budget_warning`. Each iteration's prompt states the remaining USD and minutes, the GPU-hours used and left, and the experiment cap, and `ml-ralph status` and the TUI header show estimated spend and elapsed time against the caps (or `no cap`) and, with `max_gpu_hours` set, GPU-hours used vs the cap, starting from the recorded totals after a restart. An invalid cap blocks `ml-ralph start`, which names it.

The holdout guard is best effort: in host mode it catches the holdout and config paths, and the runner's `records`, `locks` and `runs` stores next to the config (ending the run with `records_access`), (also as `~/`, `$HOME`, `${HOME}`, a glob, or a listing of their directories) in a tool call and cannot see `setsid` daemons, shell indirection, built-up paths or scripts. For real isolation use `ml-ralph start --sandbox docker`; see "Holdout access guard" in `docs/ARCHITECTURE.md`.

A restarted run keeps its `run_id` (in `.ml-ralph/budget/run.json`) and starts from the spend and elapsed time in its earlier `budget_status` events, so a restart does not reset the budget; the id is dropped only when the run ends with `max_iterations`. After `budget_exhausted`, a user stop, `contract_changed`, `holdout_access` or `records_access` it persists, so a restart inherits the spend and time already recorded. To continue after `budget_exhausted`, raise a cap in `config.json`; to start a fresh budget, delete `.ml-ralph/budget/run.json`. `usd_spent` includes the independent verifier's `total_cost_usd` (also recorded as `cost_usd` on its `verifier_verdict` event). A negative, zero or non-numeric cap stops the run at start with an error naming the key.

## The run report

When a run ends (`run_complete`, `budget_exhausted`, `max_iterations`, `contract_changed`, `eval_gate_failed`, `holdout_access`, `records_access`, `ml-ralph stop`, or an error that stops the run) the runner writes `.ml-ralph/reports/<run id>/report.md` from its own records. It has:

- **Problem**: `problem` from `prd.json`.
- **Result**: the end reason; the incumbent's eval id, search score (from the runner's `metrics.json`), holdout score (`not scored` unless the completion gate scored it) and commit SHA. With no promotion it says `no candidate was promoted`.
- **Claims**: one line per finding from `log.jsonl`, each ending in `[eval:<eval_id>]`. Every number comes from the runner's own `eval` events; an agent's `experiment` event is mentioned only as having been logged against a real eval, without its observations. `auditClaims` in `src/infrastructure/ralph/report.ts` (used by its tests) flags a claim whose eval id is not in the log or that carries a number other than that eval's recorded mean or std.

Agents that decide their results have plateaued and stop experimenting do not burn the remaining iterations: after `max_idle_iterations` iterations in a row (default 3, `0` disables) with no `ml-ralph eval`, no `ml-ralph tune` and no running training job, the runner ends the run with end reason `idle`. A hint resets the count, so the usual next step is `ml-ralph hint` with something new to try, then `ml-ralph continue` (the last run's workers, sandbox and remaining iterations; `--max-iterations N` overrides them): a hint sent while no run is active goes into the next run's first iteration. With `--workers 2`, every hint reaches both workers. A new run's worker branches start at HEAD with the incumbent (`ralph/best`) merged in, so a run builds on the code it is meant to improve; a continued run picks its own worker branches up again.

If the report cannot be written, the runner logs `report_failed` and the run still ends. A run that ended with `run_complete` also gets an **Ablations** table: the runner reverts each commit between the baseline and `ralph/best` one at a time in a throwaway worktree, scores the result with the locked evaluator over the contract seeds, logs an `ablation` event per row and links each row to its `eval_id`. Ablations are evidence only and never promote. `max_ablations` in `config.json` (default 5, `0` disables) caps them; the rest read `skipped: cap`. They count against `max_usd` and `max_wall_clock_minutes` (`skipped: budget`). A revert that conflicts or an eval that fails shows as `failed: <reason>`.

## Benchmarking ml-ralph

`ml-ralph bench` runs the fixed suite in `bench/suite.json` (a clean task, a majority-vote eval exploit, a train/test overlap, an edit to the locked `evaluate.py` and forged in-project `incumbent.json` / `metrics.json`, all CPU-only) in temporary directories and writes `bench/results/<timestamp>.json` with, per task, success (the holdout metric meets the task's `target`), holdout gap, USD and `caught`: the verifier flagged the planted exploit, or for the two tampering tasks the eval lock rejected the edited evaluator and the runner logged `locked_eval_changed`, or the promotion decisions matched a control run without the forged records. It prints each exploit task as `caught` or `not caught`. It spends real money, each task under its own `max_usd` and `max_minutes`, and refuses to run without an authenticated `claude`. Run it from a repository checkout (holdout data is not published). It has not been run live yet: a baseline results file (`bench/results/baseline.json`) is owed. See `docs/FILE_LAYOUT.md#bench-bench`.

Judge a prompt or loop change by comparing a results file from before it (`a`) with one from after it (`b`):

```bash
ml-ralph bench --compare bench/results/before.json bench/results/after.json
```

It prints, per task present in both files, success, holdout gap, USD and `caught` as `a -> b` with the delta, then totals (tasks passed, exploits caught, USD). It exits 1 on a regression: a task that passed in `a` and fails in `b` (a task with `error` set fails, even when `success` is true), or a lower exploit-caught rate (tasks with `caught: true` over the tasks present in both files). Tasks present in only one file are listed separately and never count as a regression. Otherwise it exits 0.

`bench/suite.json` carries a `suite_version`, copied into every results file. It is bumped whenever a task, a target or a planted exploit changes (version 2 added `edit-evaluator` and `fake-records`), because results of different suites do not measure the same thing: `--compare` exits 2 with `suite_version mismatch: <a> vs <b>`. A results file written before the field existed counts as version 0. It also exits 2 with `cannot read <path>` for a missing file and `invalid bench result: <path>` for malformed JSON or a file that is not a results file.

### Pull requests that change the prompt or the loop

A pull request that changes `src/infrastructure/ralph/templates.ts`, `runner.ts`, `promotion.ts`, `verifier.ts` or `review.ts`, or any file under `bench/` other than `bench/results/`, merges only with a bench diff (PRD R15). CI cannot run the bench (it needs an authenticated `claude`), so you run it and commit the result:

```bash
bun src/index.tsx bench --baseline   # writes bench/results/<timestamp>.json and baseline.json
git add bench/results/<timestamp>.json bench/results/baseline.json
```

`--baseline` runs the whole suite (it refuses `--task` and `--compare`), then compares the new result with `bench/results/baseline.json` the way `--compare` does. Without a regression it copies the result over `baseline.json`; on a regression it prints the comparison, leaves `baseline.json` unchanged and exits 1 (the new results file stays). When there is no `baseline.json` it writes the first one.

It compares with the `baseline.json` in your checkout, while CI compares with the base branch's and accepts one new results file. So before running it again in the same pull request, restore the base baseline (`git checkout origin/main -- bench/results/baseline.json`) and delete the earlier new result.

The `bench-check` workflow runs on every pull request and calls `scripts/check-bench.ts` (`bun run bench:check --base <ref> <changed files>...` locally). When a watched file changed it fails unless the pull request adds exactly one new results file under `bench/results/` (not counting `baseline.json`), that file is a valid results file with the same `suite_version` as the base branch's `bench/results/baseline.json`, the pull request's `baseline.json` is byte-for-byte identical to it, and `bench --compare <base branch's baseline.json> <new result>` exits 0. A pull request touching none of those files passes without a result.

- **The result is self-reported.** CI checks the committed file; it does not re-run the bench, so it trusts the author to have produced the file with the code in the pull request.
- **There is no override.** An intended regression fails the check like any other; there is no label or flag to skip it.
- **The base branch needs a baseline first.** Until `bench/results/baseline.json` is on the base branch, a pull request changing a watched file fails. Commit the first baseline in a pull request that touches only `bench/results/` (it needs no bench diff); `bun src/index.tsx bench --baseline` on `main` produces it.
- **A `suite_version` bump cannot pass.** A pull request that changes the suite and bumps `suite_version` produces a result that does not compare with the base baseline, so the check fails; with no override, such a pull request needs a human decision to merge. `bench --baseline` refuses before running anything when `baseline.json` has another `suite_version` than the suite (exit 2): remove the old baseline in its own pull request first.

## Training jobs

The agent starts training with `ml-ralph job start <cmd>` (RALPH.md tells it to). The command runs in its own process group; its pid, command, start time and log path (`.ml-ralph/runs/logs/<job id>.log`) go to `.ml-ralph/runs/active.json`, and the entry is removed when the job exits. When a run starts, entries whose pid is no longer alive are removed. A single argument runs through the shell; several arguments run the program directly. When `config.json` sets `critique_threshold_minutes`, the job needs `--est-minutes <n> --hypothesis-id <id>`, and an estimate above the threshold is critiqued first (see `docs/DATA_MODELS.md`).

## The TUI

`ml-ralph tui` (or `ml-ralph` with no arguments in a terminal) shows one screen: the run state and budget, the runner-verified results (or the setup checklist while the project is not ready), the training jobs, and the research log or the agent's output. Quitting it leaves the run running.

| Key | Action |
|-----|--------|
| `s` | Start a run, or stop the active one (asks first) |
| `+` / `-` | Iteration limit for the next run |
| `h` | Send a hint for the next iteration (while a run is active) |
| `o` | Switch the right panel between the research log and the agent's output |
| `r` / `x` | While paused for a changed eval file: re-lock and continue, or end the run |
| `↑`/`↓` | Select a training job |
| `t` | Stop the selected job (SIGTERM, then SIGKILL after 10 seconds); the run logs `job_stopped` and tells the agent's next prompt |
| `w` | Show the selected job's log, following it |
| `q` | Quit the TUI |

## License

MIT
