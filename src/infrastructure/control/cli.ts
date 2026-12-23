/**
 * The control commands of the CLI: status, start, stop, hint, results,
 * events, logs, report, approve, holdout, contract, job list|stop|tail, manual
 * (snapshot, board and submit are in cli-tracking.ts).
 * Each is a thin text (or --json) rendering of an operation in ops.ts.
 */

import { resolve } from "node:path";
import { DEFAULT_AGENT } from "../ralph/agent.ts";
import { formatBudget } from "../ralph/budget.ts";
import { findProjectDir } from "../ralph/log-command.ts";
import { type CliResult, fail, json, ok } from "./cli-result.ts";
import {
  runTrackingCommand,
  TRACKING_COMMANDS,
  TRACKING_HELP,
} from "./cli-tracking.ts";
import { continueRun } from "./continue-run.ts";
import { MANUAL } from "./manual.ts";
import {
  approve,
  getResults,
  getStatus,
  listJobs,
  type ResultsReport,
  readEvents,
  readOutput,
  readReport,
  resolveContract,
  type ScoredEval,
  type StatusReport,
  sendHint,
  setHoldout,
  startRun,
  stopJobById,
  stopRun,
  tailJob,
  utcMinute,
} from "./ops.ts";
import { REPRODUCE_HELP, runReproduceCommand } from "./reproduce.ts";
import {
  isRunLive,
  type OutputLine,
  readOutputFrom,
  readRunState,
} from "./run-store.ts";
import type { OpResult } from "./setup.ts";

export const CONTROL_COMMANDS = [
  "status",
  "start",
  "continue",
  "stop",
  "hint",
  "results",
  "events",
  "logs",
  "report",
  "approve",
  "holdout",
  "contract",
  "manual",
  "reproduce",
  ...TRACKING_COMMANDS,
] as const;

const fromOp = (result: OpResult, message: string): CliResult =>
  result.ok ? ok(message) : fail(result.error);

interface Parsed {
  flags: Map<string, string | true>;
  rest: string[];
}

/** `--name value`, `--name=value` and bare `--flag`; everything else is positional */
export function parseArgs(args: string[], valued: string[]): Parsed {
  const flags = new Map<string, string | true>();
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    const m = /^(--?[a-zA-Z][\w-]*)(?:=(.*))?$/.exec(arg);
    if (!m) {
      rest.push(arg);
      continue;
    }
    const name = m[1] as string;
    if (m[2] !== undefined) flags.set(name, m[2]);
    else if (valued.includes(name) && i + 1 < args.length) {
      flags.set(name, args[++i] as string);
    } else flags.set(name, true);
  }
  return { flags, rest };
}

/** The project a command acts on: --project, else the enclosing ml-ralph project, else the cwd */
export async function resolveProject(
  flags: Map<string, string | true>,
  cwd = process.cwd(),
): Promise<string> {
  const explicit = flags.get("--project");
  if (typeof explicit === "string") return resolve(cwd, explicit);
  return (await findProjectDir(cwd)) ?? cwd;
}

const mark = { ok: "✓", missing: "✗", warning: "!" } as const;

function renderStatus(s: StatusReport): string {
  const r = s.run;
  const budget = formatBudget(s.budget);
  const agent = `agent ${r.agent ?? DEFAULT_AGENT}`;
  const run =
    r.state === "idle"
      ? "idle (no run started yet)"
      : r.state === "ended"
        ? `ended: ${r.end_reason ?? "unknown"} after iteration ${r.iteration}/${r.max_iterations ?? "?"} (${agent})${r.error ? ` — ${r.error}` : ""}`
        : `${r.state} — iteration ${r.iteration}/${r.max_iterations ?? "?"} (pid ${r.pid}, ${agent}${r.workers && r.workers > 1 ? `, ${r.workers} workers` : ""})`;
  const lines = [
    `Project  ${s.project_path}`,
    `Run      ${run}`,
    ...(r.waiting_until && r.state !== "ended"
      ? [
          `Waiting  usage limit: iteration ${r.iteration} runs again at ${utcMinute(r.waiting_until)}`,
        ]
      : []),
    ...(r.contract_change
      ? [
          `Paused   locked eval file changed: ${r.contract_change.changes}${r.contract_change.relock_error ? ` (re-lock failed: ${r.contract_change.relock_error})` : ""}`,
        ]
      : []),
    `Phase    ${s.phase ?? "—"}`,
    `Best     ${s.incumbent ? `${score(s.incumbent)}  ${s.incumbent.eval_id}  ${s.incumbent.ref.slice(0, 7)} (promoted incumbent)` : "none promoted yet"}`,
    `Budget   ${budget.usd} · ${budget.time}${budget.gpu ? ` · GPU ${budget.gpu}` : ""}`,
    `Jobs     ${s.active_jobs} active`,
    "Setup",
    ...s.setup.checks.flatMap((c) => [
      `  ${mark[c.status]} ${c.id.padEnd(14)} ${c.detail}`,
      ...(c.status !== "ok" && c.fix ? [`      → ${c.fix}`] : []),
    ]),
    `Next     ${s.next_step}`,
  ];
  return lines.join("\n");
}

const score = (e: Pick<ScoredEval, "mean" | "std">) =>
  `${e.mean.toPrecision(5)} ± ${e.std.toPrecision(2)}`;

function renderResults(r: ResultsReport): string {
  if (!r.metric) {
    return "No eval contract yet: nothing has been scored.";
  }
  const lines = [
    `Metric      ${r.metric} (${r.direction}) · baseline ${r.baseline_score ?? "?"} · target ${r.success_threshold ?? "?"}`,
    r.incumbent
      ? `Incumbent   ${score(r.incumbent)}  ${r.incumbent.eval_id}  ${r.incumbent.sha?.slice(0, 7) ?? "—"}${r.search_target_met ? "  (meets the target on the search split)" : ""}`
      : "Incumbent   none: no candidate has been promoted",
    ...(r.best_eval && r.best_eval.eval_id !== r.incumbent?.eval_id
      ? [
          `Best eval   ${score(r.best_eval)}  ${r.best_eval.eval_id}  (scored, not promoted)`,
        ]
      : []),
    `Experiments ${r.experiments.total}${r.experiments.without_runner_eval ? ` (${r.experiments.without_runner_eval} without a runner eval: unverified)` : ""}`,
  ];
  if (r.evals.length > 0) {
    lines.push("Recent evals (runner-scored, newest first)");
    for (const e of r.evals) {
      lines.push(
        `  ${score(e)}  ${e.eval_id}  ${e.sha?.slice(0, 7) ?? "—"}${e.experiment ? `  ${e.experiment}` : ""}${e.reported_mismatch ? "  (the agent reported a different number)" : ""}`,
      );
    }
  }
  if (r.promotions.length > 0) {
    lines.push("Promotion decisions (newest first)");
    for (const p of r.promotions) {
      lines.push(`  ${p.verdict.padEnd(8)} ${p.eval_id ?? "—"}  ${p.reason}`);
    }
  }
  if (r.completion) {
    const c = r.completion;
    lines.push(
      `Completion  ${String(c.type)}${c.reason ? `: ${String(c.reason)}` : ""}${c.type === "run_complete" ? ` (search ${String(c.search_score)}, holdout ${String(c.holdout_score)})` : ""}`,
    );
  }
  if (r.report_path) lines.push(`Report      ${r.report_path}`);
  return lines.join("\n");
}

function renderOutputLine(line: OutputLine): string {
  const worker = line.worker ? `[w${line.worker}] ` : "";
  const text = line.content.replace(/\s+$/, "");
  switch (line.type) {
    case "iteration_marker":
      return `\n${text}`;
    case "tool_call":
      return `${worker}→ ${text}`;
    case "tool_result":
      return `${worker}  ${text.split("\n")[0]?.slice(0, 200) ?? ""}`;
    case "error":
      return `${worker}! ${text}`;
    default:
      return `${worker}${text}`;
  }
}

const HELP: Record<string, string> = {
  start:
    'Usage: ml-ralph start [--max-iterations N] [--workers 1|2] [--sandbox docker|none] [--agent <agent>[,<agent>...]] [--project <path>]\n\n--agent: claude (default), codex, pi, opencode, cursor or "acp:<command>" for any other ACP agent.\nWith several, separated by commas, the run uses the first and moves to the next while one is at its usage limit.\nAgents other than claude do not run with max_usd or in the Docker sandbox.',
  continue:
    "Usage: ml-ralph continue [--max-iterations N] [--project <path>]\n\nStarts the last run again with its workers, sandbox and agent and the iterations it had left (or N).",
  hint: 'Usage: ml-ralph hint "<text>"',
  holdout:
    "Usage: ml-ralph holdout set <absolute path outside the project>\n       ml-ralph holdout status",
  contract: "Usage: ml-ralph contract relock|stop",
  job: "Usage: ml-ralph job list | stop <job id> | tail <job id> [-n N]",
  reproduce: REPRODUCE_HELP,
};

const positiveInt = (value: string | true | undefined, fallback: number) => {
  if (value === undefined) return fallback;
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** `logs --follow`: print new output until the run ends or the user interrupts */
async function followLogs(project: string, lines: number): Promise<CliResult> {
  let next = Math.max(0, (await readOutputFrom(project, 0)).total - lines);
  while (true) {
    const live = isRunLive(await readRunState(project));
    const fresh = await readOutputFrom(project, next);
    for (const line of fresh.lines) {
      process.stdout.write(`${renderOutputLine(line)}\n`);
    }
    next = fresh.total;
    // Checked before the read, so output written just before the end is still printed
    if (!live) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  return { code: 0, stdout: "", stderr: "" };
}

/** `continue [--max-iterations N]`: the last run again, with its settings */
async function continueCommand(
  project: string,
  flags: Parsed["flags"],
  asJson: boolean,
): Promise<CliResult> {
  const maxIterations = positiveInt(flags.get("--max-iterations"), 0);
  if (maxIterations === null) {
    return fail("--max-iterations must be a whole number >= 1");
  }
  const result = await continueRun(project, {
    ...(maxIterations > 0 ? { maxIterations } : {}),
  });
  if (!result.ok) return fail(result.error);
  const { run, previous } = result;
  if (asJson) return json(run);
  const workers = `${run.workers} worker${run.workers > 1 ? "s" : ""}`;
  return ok(
    `Run continued in the background (pid ${run.pid}, up to ${run.max_iterations} iterations, ${workers}, agent ${run.agent ?? DEFAULT_AGENT}). The last run ended: ${previous.end_reason ?? "unknown"} after iteration ${previous.iteration}/${previous.max_iterations}.\nWatch it with \`ml-ralph status\` or \`ml-ralph logs --follow\`.`,
  );
}

export async function runControlCommand(
  command: string,
  args: string[],
  cwd = process.cwd(),
): Promise<CliResult> {
  const { flags, rest } = parseArgs(args, [
    "--project",
    "--max-iterations",
    "--workers",
    "--sandbox",
    "--agent",
    "-n",
    "--type",
    "--out",
    "--competition",
    "--build",
    "--message",
  ]);
  if (flags.has("--help") || flags.has("-h")) {
    return ok(
      HELP[command] ??
        TRACKING_HELP[command] ??
        `Usage: ml-ralph ${command} [--project <path>]`,
    );
  }
  const project = await resolveProject(flags, cwd);
  const asJson = flags.has("--json");

  switch (command) {
    case "manual":
      return ok(MANUAL);

    case "reproduce":
      return runReproduceCommand(project, flags, rest);

    case "status": {
      const status = await getStatus(project);
      return asJson ? json(status) : ok(renderStatus(status));
    }

    case "results": {
      const results = await getResults(project);
      return asJson ? json(results) : ok(renderResults(results));
    }

    case "start": {
      const maxIterations = positiveInt(flags.get("--max-iterations"), 10);
      if (maxIterations === null) {
        return fail("--max-iterations must be a whole number >= 1");
      }
      const workers = positiveInt(flags.get("--workers"), 1);
      if (workers === null) return fail("--workers must be 1 or 2");
      const sandbox = flags.get("--sandbox");
      if (sandbox !== undefined && sandbox !== "docker" && sandbox !== "none") {
        return fail('--sandbox must be "docker" or "none"');
      }
      const agent = flags.get("--agent");
      if (agent === true) return fail(HELP.start as string);
      const result = await startRun(project, {
        maxIterations,
        workers,
        ...(agent !== undefined ? { agent } : {}),
        ...(sandbox ? { sandbox } : {}),
      });
      if (!result.ok) return fail(result.error);
      return asJson
        ? json(result.run)
        : ok(
            `Run started in the background (pid ${result.run.pid}, up to ${result.run.max_iterations} iterations, agent ${result.run.agent ?? DEFAULT_AGENT}).\nWatch it with \`ml-ralph status\`, \`ml-ralph results\`, \`ml-ralph logs --follow\` or \`ml-ralph tui\`.`,
          );
    }

    case "continue":
      return continueCommand(project, flags, asJson);

    case "stop": {
      const result = await stopRun(project);
      if (!result.ok) return fail(result.error);
      return ok(
        `Run stopped (${result.run.end_reason ?? "ended"}). The report is in .ml-ralph/reports/.`,
      );
    }

    case "hint": {
      const text = rest.join(" ");
      if (!text.trim()) return fail(HELP.hint as string);
      const sent = await sendHint(project, text);
      if (!sent.ok) return fail(sent.error);
      return ok(
        sent.delivery === "next_run"
          ? "No run is active: the hint goes into the first iteration of the next run, for every worker."
          : "Hint queued: every worker gets it in its next iteration.",
      );
    }

    case "approve": {
      const result = await approve(project);
      if (!result.ok) return fail(result.error);
      return ok(
        result.already
          ? "The PRD was already approved."
          : "PRD approved. The eval files are locked when the run starts: `ml-ralph start`.",
      );
    }

    case "holdout": {
      if (rest[0] === "set" && rest[1]) {
        return fromOp(
          await setHoldout(project, rest[1]),
          "Holdout configured for this project (stored outside the project, in the user-level config).",
        );
      }
      if (rest[0] === "status" || rest.length === 0) {
        const check = (await getStatus(project)).setup.checks.find(
          (c) => c.id === "holdout",
        );
        return ok(check?.detail ?? "unknown");
      }
      return fail(HELP.holdout as string);
    }

    case "contract": {
      const decision = rest[0];
      if (decision !== "relock" && decision !== "stop") {
        return fail(HELP.contract as string);
      }
      return fromOp(
        await resolveContract(project, decision),
        decision === "relock"
          ? "Re-lock requested: the run continues with the eval files as they are now."
          : "Stop requested: the run ends with reason contract_changed.",
      );
    }

    case "events": {
      const limit = positiveInt(flags.get("-n"), 30);
      if (limit === null) return fail("-n must be a whole number >= 1");
      const type = flags.get("--type");
      const events = await readEvents(project, {
        limit,
        ...(typeof type === "string" ? { types: type.split(",") } : {}),
      });
      return asJson
        ? json(events)
        : ok(events.map((e) => JSON.stringify(e)).join("\n"));
    }

    case "logs": {
      const limit = positiveInt(flags.get("-n"), 50);
      if (limit === null) return fail("-n must be a whole number >= 1");
      if (flags.has("--follow") || flags.has("-f")) {
        return followLogs(project, limit);
      }
      const lines = await readOutput(project, limit);
      return asJson
        ? json(lines)
        : ok(
            lines.length > 0
              ? lines.map(renderOutputLine).join("\n")
              : "No output yet.",
          );
    }

    case "report": {
      const report = await readReport(project);
      return report.ok ? ok(report.text) : fail(report.error);
    }

    case "job": {
      const sub = rest[0];
      if (sub === "list" || sub === undefined) {
        const jobs = await listJobs(project);
        if (asJson) return json(jobs);
        return ok(
          jobs.length > 0
            ? jobs
                .map(
                  (j) =>
                    `${j.id}  pid ${j.pid}${j.alive ? "" : " (gone)"}  since ${j.started_at}${j.gpus !== undefined ? `  gpus ${j.gpus}` : ""}  ${j.command}`,
                )
                .join("\n")
            : "No active training jobs.",
        );
      }
      const id = rest[1];
      if (sub === "stop" && id) {
        const result = await stopJobById(project, id);
        if (!result.ok) return fail(result.error);
        return ok(
          result.outcome === "queued"
            ? `Stop requested for ${id}; the run stops it and tells its agent.`
            : result.outcome === "stopped"
              ? `Stopping ${id}.`
              : `${id} was not running; its entry was removed.`,
        );
      }
      if (sub === "tail" && id) {
        const limit = positiveInt(flags.get("-n"), 50);
        if (limit === null) return fail("-n must be a whole number >= 1");
        const result = await tailJob(project, id, limit);
        return result.ok ? ok(result.lines.join("\n")) : fail(result.error);
      }
      return fail(HELP.job as string);
    }

    default:
      return (
        (await runTrackingCommand(command, { flags, rest, project, cwd })) ??
        fail(`unknown command: ${command}`)
      );
  }
}
