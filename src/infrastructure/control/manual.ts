/**
 * The operator manual - what an agent (or a person) controlling ml-ralph needs
 * to know. Served as the MCP resource ml-ralph://manual, printed by
 * `ml-ralph manual`, and the source of the MCP prompts.
 */

export const MANUAL = `# Operating ml-ralph

ml-ralph runs an autonomous ML research loop in the background and does not
take the research agent's word for results: the runner scores every candidate
with a locked eval, an independent verifier reviews the diff, and a sealed
holdout decides when the run is complete.

You are the **operator**: you set the project up with the user, start the run,
watch it and report what it found. A separate agent (Claude Code, spawned by
the runner) does the research. You never do its job and it never does yours.

Every action exists both as a CLI command and as an MCP tool. Most share a
name; where they differ, the CLI reference at the end gives both. Read state
with \`status\` and \`results\`; they return JSON.

## 1. Set up (once per project)

Run \`status\` at any time: its \`setup.checks\` list says what is missing and
\`next_step\` names the one thing to do next.

1. **init** — creates \`.ml-ralph/\`. The project must be a git repository
   with at least one commit (every eval is tied to a commit).
2. **Write the PRD** with the user, in \`.ml-ralph/prd.json\`:

   \`\`\`json
   {
     "project": "churn",
     "status": "draft",
     "problem": "What we are solving, in two or three sentences",
     "goal": "The outcome that counts as done",
     "success_criteria": ["AUC >= 0.90 on 5-fold CV"],
     "constraints": ["CPU only", "no external data"],
     "scope": { "in": ["feature engineering", "GBMs"], "out": ["deep learning"] }
   }
   \`\`\`

   Ask the user one question at a time: what is predicted, which metric and
   target, what data exists, leakage risks, compute and time limits.
3. **Write the eval contract** with the user. Two files:

   \`.ml-ralph/eval/evaluate.py\` — the only code that scores anything. The
   runner calls it once per seed as
   \`python evaluate.py --candidate <path> --split <split> --seed <n>\`
   with the project as the working directory, and reads the last line of
   stdout, which must be JSON: \`{"score": <number>}\`. \`<path>\` is whatever the research agent
   hands in (a predictions file, a model, a script) — you decide the format
   here and say so in \`protocol\`. The script runs from a private copy, so
   locate neighbouring files through the \`ML_RALPH_EVAL_DIR\` environment
   variable, not \`__file__\`. For \`--split holdout\` it must read the data
   from the path in the \`ML_RALPH_HOLDOUT_PATH\` environment variable.

   \`.ml-ralph/eval/contract.json\`:

   \`\`\`json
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
   \`\`\`

   Build a trivial baseline candidate, score it with your evaluate.py once and
   record the result as \`baseline_score\`. Never put a holdout path in the
   contract or anywhere in the project.
4. **Holdout** — data the research agent must never see, kept **outside** the
   project directory. The user splits it off and runs
   \`ml-ralph holdout set <absolute path>\` (tool: \`set_holdout\`). Without
   it a run can promote candidates but can never complete.
5. **Budget** — add caps to \`.ml-ralph/config.json\`:
   \`"max_usd"\`, \`"max_wall_clock_minutes"\`, \`"max_gpu_hours"\`,
   \`"max_experiments_per_iteration"\`. Without a cap only the iteration limit
   stops the run.
6. **Compute** (optional) — to run evals, holdout scores and training jobs on
   RunPod GPU pods instead of this machine, add
   \`"executor": {"type": "runpod", "max_pods": 2, "ssh_key": "~/.ssh/<key>"}\`
   to \`.ml-ralph/config.json\` and export \`RUNPOD_API_KEY\` (or put it in
   \`~/.config/ml-ralph/runpod.env\`). Each command leases one pod; up to
   \`max_pods\` run at once. A pod stops itself after
   \`idle_stop_minutes\` (default 10) without a command, the runner stops
   the free pods when a run ends, and \`ml-ralph pods reap\` in cron stops
   any that slipped through.
7. Commit the project, then **approve** once the user agrees with the PRD and
   the contract. Approval is the user's decision: ask first. The eval files
   are locked by hash when the run starts; changing them later pauses the run.

## 2. Run

- **start** (\`max_iterations\`, default 10; \`workers\` 1 or 2; \`sandbox\`
  \`docker\` for real isolation of the holdout) — starts the run in the
  background and returns. It keeps going after you disconnect.
- **status** — run state (\`idle\`, \`running\`, \`paused\`, \`ended\`),
  iteration, budget, the agent's phase, \`next_step\`.
- **results** — the incumbent (the last promoted candidate), the best
  runner-scored eval, recent evals and promotion decisions. Only these numbers
  are verified; anything the research agent says about its own scores is not.
- **events** — the last events of the structured log (hypotheses, experiments,
  learnings, decisions). **output** — the agent's raw output tail.
- **hint** — one piece of guidance for the next iteration's prompt; with two
  workers, each gets it. Sent while no run is active, it waits for the first
  iteration of the next run. Use it sparingly: the agent is meant to work
  autonomously.
- **jobs** / **stop_job** / **tail_job** — the training jobs the agent started.
- **pods** / **stop_pods** — the RunPod pods of a project that uses the
  RunPod executor, and stopping the free ones.
- **stop** — ends the run after the current step and writes the report.

Poll at a calm pace: an iteration takes minutes to hours. Checking every few
minutes is plenty.

## 3. When something needs you

- \`run.state = "paused"\`: a locked eval file changed. Tell the user what
  changed (\`run.contract_change\`). \`resolve_contract_change\` with
  \`relock\` accepts the change, \`stop\` ends the run. This is the user's
  decision; never relock on your own.
- \`end_reason = "budget_exhausted"\`: the run is not complete. Raising a cap
  in \`config.json\` and starting again continues it with the spend so far.
- \`end_reason = "max_iterations"\`: not complete either; start again to
  continue.
- Long experiments: agents start evals, tune sweeps and jobs with
  \`--background\` and end their iteration; the runner waits, with no agent
  session running, until one of a worker's tasks ends, then starts that
  worker's next iteration with the results. \`run.state\` stays "running"
  meanwhile and \`logs\` says what it waits for. A hint wakes the workers at
  once; \`wake_check_minutes\` (config.json, default 120, 0 never) wakes a
  worker whose task has run that long so it can check on it. Stopping the run
  stops its background tasks.
- \`end_reason = "idle"\`: the agents ran no eval and started no background
  task for \`max_idle_iterations\` iterations in a row (config.json, default
  3, 0 disables). They believe the results have plateaued. Send a hint that
  gives them something new to try, then start again: the first iteration
  reads it.
- \`end_reason = "holdout_access"\`: a tool call named the holdout. Treat the
  run's results as suspect and tell the user.
- \`end_reason = "records_access"\`: a tool call named the runner's records,
  locks or runs store. Treat the run's results as suspect and tell the user.
- A \`completion_blocked\` entry in \`results.completion\` with
  \`holdout_not_configured\`: the candidate met the target on the search split
  but there is no holdout to confirm it.

## 4. Report

When the run ends, **report** returns \`.ml-ralph/reports/<run id>/report.md\`:
the problem, the end reason, the incumbent's search and holdout scores and
commit, and one claim per runner eval. The best commit is tagged
\`ralph/best\`. Summarise it for the user and state the end reason plainly: a
run that hit a budget cap did not succeed.

The file holds the holdout score only when the run completed. For any other end
it says \`withheld (run not complete)\`, because the research agent can read the
file after \`continue\`; **report** and \`ml-ralph://report\` add the withheld
score and gap for you from the runner's store. Tell the user, but never write
either number into the project or a hint: the agent would tune to the holdout.

## 5. Reproduce a score

**reproduce** (\`<eval_id>\`, \`--json\`) re-scores one recorded eval:
it checks the eval's commit out into a throwaway detached worktree (the
project's untracked files, such as data, are linked in), checks
the candidate there still has the eval's \`candidate_hash\`, runs the locked
evaluate.py on the search split with the eval's seeds (in an eval container
in Docker sandbox mode) and prints the recorded and the reproduced mean and
std. The verdict is \`reproduced\` when the means differ by at most the
larger of the two stds (exactly equal when both are 0), else \`diverged\`
(exit 1). It records nothing. It refuses, running nothing (exit 2), when the
project has no records store, the eval has no metrics.json, did not finish
\`ok\`, was scored under another eval lock, is an ablation eval, its commit
is not in the repository, or its candidate hash differs
(\`candidate_hash_mismatch\`). A failed or timed-out seed exits 3 with no
verdict. It takes as long as the eval did.

## 6. Track runs and submit to a leaderboard

- **snapshot** (\`--out <file>\`) — one JSON document with everything below:
  status, every runner-scored eval and promotion, the whole research log, the
  GPU jobs and the Kaggle submissions. Take one on each machine that runs a
  project and copy it to where you build the board.
- **board** (\`<snapshot.json | project dir>... --out board.html\`) — one
  static page with a tab per run: the incumbent over time with every runner
  eval as a dot coloured by worker and the Kaggle public scores next to them,
  every tested idea (hypothesis, eval, score ± std, commit, the runner's and
  the agent's decision), the submissions, and one lane per worker with its
  phases, evals, GPU jobs and the points where the workers' conclusions merged.
  It needs no network and has no scripts.
- **submit** (\`--competition <slug> --build '<command>'\`, both remembered
  after the first call; \`--dry-run\`; \`--refresh\`) — checks out the
  incumbent's commit in a temporary worktree, runs the build command there
  (it must write the file named by \`$ML_RALPH_SUBMISSION\`;
  \`$ML_RALPH_PROJECT_DIR\` points at the project for its data), sends the file
  with the Kaggle CLI and records the public and private scores in the run
  store, outside the project. A competition allows a few submissions a day,
  so submitting is the user's decision. File-upload competitions only.

Leaderboard scores never go into the project: the research agent would start
tuning against them. \`snapshot\` and \`submit\` are refused inside its session.

## Rules

- Do not edit \`.ml-ralph/eval/\`, \`log.jsonl\` or \`conclusions.md\` once a run
  has started. The incumbent, baseline and eval scores live in the runner's
  records under ~/.config/ml-ralph/records/; never edit those either.
- Do not read, move or mention the holdout data.
- Do not edit the research agent's code while a run is active.
- Control commands (start, stop, approve, holdout, hint, reproduce, snapshot, submit) are
  refused inside the research agent's own session.

## CLI reference

The MCP tool is named after the command unless given in brackets.

\`\`\`
ml-ralph init [name] [path]      create .ml-ralph/
ml-ralph status [--json]         run state, setup checklist, next step
ml-ralph approve                 mark the PRD approved
ml-ralph holdout set <path>      point the project at its sealed holdout   [set_holdout]
ml-ralph start [--max-iterations N] [--workers 1|2] [--sandbox docker]
ml-ralph continue [--max-iterations N]  start the last run again: same workers and sandbox, the iterations it had left
ml-ralph stop                    stop the run and write the report
ml-ralph hint "<text>"           guidance for the next iteration (or the next run)
ml-ralph results [--json]        verified scores and promotions
ml-ralph events [-n N] [--type T] [--json]
ml-ralph logs [-n N] [--follow]  the agent's output                        [output]
ml-ralph report                  the last run report
ml-ralph reproduce <eval_id> [--json]   score an eval again from its commit
ml-ralph contract relock|stop    answer a pause                            [resolve_contract_change]
ml-ralph job list                training jobs                             [jobs]
ml-ralph job stop <id>                                                     [stop_job]
ml-ralph job tail <id>                                                     [tail_job]
ml-ralph pods [list]             RunPod pods of the project                 [pods]
ml-ralph pods stop               stop the pods running no command           [stop_pods]
ml-ralph pods reap               stop the pods idle past idle_stop_minutes (for cron)
ml-ralph snapshot [--out <file>] one JSON document for the board
ml-ralph board <snapshot|dir>... [--out board.html]
ml-ralph submit [--competition <slug>] [--build '<cmd>'] [--dry-run] [--refresh]
ml-ralph mcp                     MCP server on stdio
ml-ralph tui                     live view with the same actions
\`\`\`
`;

export interface PromptDef {
  name: string;
  description: string;
  arguments?: Array<{ name: string; description: string; required?: boolean }>;
  render: (args: Record<string, string>) => string;
}

export const PROMPTS: PromptDef[] = [
  {
    name: "setup",
    description:
      "Set an ML project up for an ml-ralph run: PRD, eval contract, holdout, budget, approval",
    arguments: [
      {
        name: "goal",
        description: "What the user wants to achieve, in their own words",
      },
    ],
    render: (args) =>
      `Set this project up for an ml-ralph run${args.goal ? `. The user's goal: ${args.goal}` : ""}.

Read the manual (resource ml-ralph://manual) first and follow its section 1.
Call the \`status\` tool and work through \`setup.checks\` in order, one item at
a time. Ask me one question at a time while drafting the PRD and the eval
contract. Show me the PRD, the contract and how the holdout is split before
you ask for approval; do not call \`approve\` or \`start\` until I say so.`,
  },
  {
    name: "monitor",
    description:
      "Check on a running ml-ralph run and say what it has found so far",
    render: () =>
      `Check on the ml-ralph run. Call \`status\` and \`results\`, and \`events\` for the
recent hypotheses, experiments and decisions. Tell me in a few lines: the run
state and iteration, spend against the budget, the incumbent's verified score
against the baseline and the target, and what the agent is trying now. Quote
only runner-scored numbers. If the run is paused or has ended, say why and what
I need to decide (see section 3 of ml-ralph://manual).`,
  },
  {
    name: "report",
    description:
      "Summarise a finished ml-ralph run from its report and verified results",
    render: () =>
      `Summarise the last ml-ralph run. Call \`report\`, \`results\` and \`status\`.
Lead with the end reason and whether the run actually succeeded. Then give the
incumbent's search and holdout scores against the baseline and the target, the
commit tagged ralph/best, what was tried and what worked (from \`events\` with
types hypothesis, experiment, learning, decision), and what you would try next.
Use only runner-scored numbers and say where a number is missing.`,
  },
];
