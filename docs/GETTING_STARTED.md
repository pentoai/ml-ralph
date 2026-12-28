# Getting Started with ml-ralph

ml-ralph runs an autonomous ML research loop in the background and verifies what it produces: the runner scores every candidate with a locked eval, an independent verifier reviews the diff, and a sealed holdout decides when the run is complete. You operate it from the CLI, from an MCP client, or in a TUI.

## Requirements

- [Bun](https://bun.sh) v1.0+
- git, and Python for your eval script
- The [Claude Code](https://docs.anthropic.com/en/docs/claude-code) CLI, installed and signed in: it is the research agent

## 1. Initialize

```bash
cd my-ml-project
git init && git add -A && git commit -m baseline   # if it is not a repository yet
bunx @pentoai/ml-ralph init
bunx @pentoai/ml-ralph status
```

`status` prints the setup checklist. Each `✗` blocks a run and comes with the thing to do; each `!` is a warning. Work through it top to bottom; `ml-ralph manual` has the details.

## 2. Set the project up

You can do this by hand, or let your coding agent do it with you (see "With an agent" below).

**PRD**: `.ml-ralph/prd.json`: `project`, `problem`, `goal`, `success_criteria`, `constraints`, `scope`.

**Eval contract**: two files that become read-only once the run starts:

- `.ml-ralph/eval/evaluate.py` takes `--candidate <path> --split <split> --seed <n>` and prints `{"score": <number>}` as its last line. It is the only code that scores anything.
- `.ml-ralph/eval/contract.json` names the metric, direction, seeds, thresholds and the baseline score:

```json
{
  "primary_metric": "auc",
  "direction": "max",
  "search_split": "cv_5fold",
  "seeds": [0, 1, 2],
  "protocol": "5-fold stratified CV on data/train.csv; the candidate is a CSV of out-of-fold predictions",
  "success_threshold": 0.9,
  "holdout_gap_threshold": 0.02,
  "eval_timeout_seconds": 1800,
  "baseline_score": 0.81
}
```

**Holdout** (recommended): split off data the agent must never see, keep it outside the project, and run `ml-ralph holdout set /absolute/path`. For `--split holdout` your `evaluate.py` reads it from `ML_RALPH_HOLDOUT_PATH`. Without a holdout a run can promote candidates but never complete.

**Budget** (recommended): caps in `.ml-ralph/config.json`:

```json
{ "max_usd": 25, "max_wall_clock_minutes": 240 }
```

Commit, then approve:

```bash
git add -A && git commit -m "ml-ralph setup"
ml-ralph approve
```

## 3. Run and watch

```bash
ml-ralph start --max-iterations 10
ml-ralph status          # state, iteration, budget, what to do next
ml-ralph results         # the incumbent, runner-scored evals, promotion decisions
ml-ralph logs --follow   # the agent's output
ml-ralph hint "try target encoding for the categorical features"
ml-ralph stop
```

The run is a background process: closing the terminal does not stop it. `ml-ralph tui` shows the same information live, with keys for the same actions.

When the run ends, `ml-ralph report` prints `.ml-ralph/reports/<run id>/report.md`, and the best commit is tagged `ralph/best`. Read the end reason first: `completed` means the verifier approved and the holdout confirmed the result; `max_iterations` and `budget_exhausted` mean it did not get there. For a run that did not complete, the file withholds the holdout score, since the research agent can read it if you continue the run; `ml-ralph report` adds the score and gap for you.

### Track several runs and a leaderboard

```bash
ml-ralph snapshot --out s6e11.json      # on each machine that runs a project
ml-ralph board s6e11.json s6e12.json --out board.html
ml-ralph submit --competition playground-series-s6e11 \
  --build 'python predict.py --data "$ML_RALPH_PROJECT_DIR/data" --out "$ML_RALPH_SUBMISSION"'
ml-ralph submit --refresh               # fetch scores Kaggle had not computed yet
```

`board` writes one static page with a tab per run: the incumbent over time with every runner eval (one dot per eval, coloured by worker) and the Kaggle public scores, every tested idea with its runner score, commit and decisions, the submissions, and one lane per worker showing its phases, evals, GPU jobs and where the workers' conclusions merged. Stretches of an hour or more with nothing in them (a run stopped and started again the next day) are collapsed into a narrow labelled break, so the work keeps the width; a toggle above the charts switches back to real time. `submit` builds the incumbent's submission at its commit in a temporary worktree and keeps the leaderboard scores in the user-level run store, where the research agent cannot read them. `--competition` and `--build` are remembered after the first successful submit.

If a locked eval file changes mid-run, the run pauses. `ml-ralph status` says what changed; answer with `ml-ralph contract relock` or `ml-ralph contract stop`.

## With an agent (MCP)

```bash
claude mcp add ml-ralph -- bunx @pentoai/ml-ralph mcp
```

Then, in your agent, in the project directory:

> Use the ml-ralph `setup` prompt: I want to predict churn from data/train.csv and reach 0.90 AUC.

The agent reads the manual resource, walks the checklist with you, and asks before it approves or starts anything. Later: "check on the ml-ralph run" (the `monitor` prompt) or "summarise the ml-ralph run" (the `report` prompt).

Any MCP client works; the server is `ml-ralph mcp` on stdio and takes `--project <path>`. It is built on the MCP TypeScript SDK v2 and speaks the 2026-07-28 spec revision; clients that still open with a 2025-era `initialize` are served too.

## How the agent works

Inside a run the research agent follows a four-phase cycle: UNDERSTAND (verify the data, research prior art), STRATEGIZE (competing hypotheses, smallest test), EXECUTE, REFLECT (try to break the result). It logs each step to `.ml-ralph/log.jsonl`, which `ml-ralph events` and the TUI show. It cannot score its own work, promote a candidate or end the run: it hands in candidates and the runner decides. See the README for the gates and `docs/ARCHITECTURE.md` for how they are built.
