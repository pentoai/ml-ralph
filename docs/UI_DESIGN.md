# UI Design

ml-ralph has three surfaces over one set of operations (`src/infrastructure/control/ops.ts`): the CLI, the MCP server and the TUI. This file describes the TUI. It is deliberately one screen: anything it cannot show, `ml-ralph results --json`, `ml-ralph events` and `ml-ralph logs` can.

## Principles

- **It owns nothing.** The run is a background process. The TUI polls `getStatus`, `getResults`, `readEvents`, `readOutput` and `listJobs` every 1.5 seconds and queues commands; quitting leaves the run running.
- **Verified numbers only in the results panel.** Scores there come from the runner's `metrics.json`. What the agent says about its own results appears only in the research log, labelled `(reported)`.
- **Every action is also a command.** A key does exactly what the CLI command and the MCP tool of the same name do. Actions that spend money or end something ask `y/n` first.
- **The bottom line says what to do next.** It shows `next_step` from `status` (the same sentence the CLI and the MCP tool return), a pause reason, or the result of the last action.

## Layout

```
 ml-ralph churn                                         $1.30 / $25.00 · 14.2 / 240 min
 ● running  iteration 3/10  EXECUTE
╭──────────────────────────────────╮╭────────────────────────────────────────────────╮
│ Results (runner-verified)        ││ Research log                  (o: agent output)│
│ auc (max)  baseline 0.81  target ││ 10:02 = phase: EXECUTE training model          │
│ Incumbent  0.8731 ± 0.004 abc123 ││ 10:02 * hypothesis: H-3: more trees help       │
│ Experiments 5  (1 unverified)    ││ 10:09 # eval: preds.csv scored 0.8731 +/- 0.004│
│                                  ││ 10:10 v verifier_verdict: approve - checks_pa… │
│ Evals (newest first)             ││ 10:10 ^ promotion: promoted: mean 0.8731 vs ...│
│ ★ 0.8731 ± 0.004  abc1234  gbm   ││                                                │
│   0.8502 ± 0.006  9f2e1aa  rf    ││                                                │
│                                  ││                                                │
│ Last decision                    ││                                                │
│ promoted: mean 0.8731 vs ...     ││                                                │
╰──────────────────────────────────╯│                                                │
╭──────────────────────────────────╮│                                                │
│ Training jobs                    ││                                                │
│ › job_1 pid 4242 python train.py ││                                                │
╰──────────────────────────────────╯╰────────────────────────────────────────────────╯
 the run is active: watch `ml-ralph results`, or send a hint
 s stop   h hint   o output   ↑↓ job   t stop job   w job log   q quit
```

- **Header**: project, budget against the caps; run state (`○ idle`, `● running`, `■ paused`, `○ ended: <reason>`), iteration, the agent's phase, queued hints, and the iteration limit for the next run.
- **Left, top**: the results, then `Verifier checks (newest first)`: the last five verifier runs with `leakage`, `protocol_change` and `rubrics` marked `✓`, `✗` or `?` and the verifier's own reason, read from the records store outside the project (the log has only the verdict and a code). Or the **setup checklist** (each item with its fix) while the project is not ready and no run is active.
- **Left, bottom**: training jobs, with a selection.
- **Right**: the research log (`log.jsonl`, without budget bookkeeping), the agent's raw output (`o`), or the selected job's log (`w`). Each shows the newest lines that fit.

## Keys

| Key | When | Action |
| --- | --- | --- |
| `s` | no run | start a run of up to N iterations (confirm) |
| `s` | run active | stop it (confirm) |
| `+` / `-` | no run | N for the next run |
| `h` | run active | type a hint; Enter sends, Esc cancels |
| `r` / `x` | paused | re-lock the eval files and continue / end the run (confirm) |
| `o` | always | research log ↔ agent output |
| `↑` `↓` | jobs | select a job |
| `t` | jobs | stop the selected job (confirm) |
| `w` | jobs | show the selected job's log |
| `Esc` | always | clear the notice |
| `q`, `Ctrl+C` | always | quit the TUI (the run continues) |

## Code

- `src/ui/view.ts` turns the operations' data into lines (`resultLines`, `setupLines`, `activityLines`, `outputLines`, `jobLines`, `runBadge`, `keyHints`). It has no React in it and is what the tests cover.
- `src/ui/app.tsx` polls, keeps the small amount of UI state (mode, selected job, notice) and draws the lines.
- `src/ui/widgets/log-event-formatter.ts` formats one log event as one line.
