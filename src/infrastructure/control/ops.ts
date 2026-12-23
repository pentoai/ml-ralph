/**
 * Operations - everything a controller can do to or ask about a project
 *
 * The CLI commands, the MCP tools and the TUI all call these and nothing else,
 * so the three surfaces cannot drift apart. Each returns plain data.
 */

import { closeSync, openSync } from "node:fs";
import { mkdir, readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { TrainingJob } from "../../domain/types/index.ts";
import { checkAgents, DEFAULT_AGENT, parseAgents } from "../ralph/agent.ts";
import {
  type BudgetStatus,
  headerBudget,
  ITERATION_ENV,
  readRecordedBudget,
} from "../ralph/budget.ts";
import {
  type EvalSummary,
  readEvalMetrics,
  readEvalScoring,
  readVerifiedEvals,
} from "../ralph/eval-metrics.ts";
import {
  assessExperiment,
  isBetter,
  summarizeExperiments,
} from "../ralph/experiment-verification.ts";
import { initRalph, isInitialized } from "../ralph/init.ts";
import {
  isPidAlive,
  readActiveJobs,
  type StopJobResult,
  tailJobLog,
} from "../ralph/jobs.ts";
import { aggregateEvents, readLogFile } from "../ralph/log-parser.ts";
import { readIncumbent } from "../ralph/promotion.ts";
import { REPORTS_DIR } from "../ralph/report.ts";
import { RalphRunner } from "../ralph/runner.ts";
import type { RalphEvent } from "../ralph/templates.ts";
import { isLegacyVerifierEvent } from "../ralph/verifier-records.ts";
import { parseWorkers } from "../ralph/workers.ts";
import {
  daemonLogPath,
  enqueueControl,
  isRunLive,
  type OutputLine,
  type RunState,
  readOutputTail,
  readRunState,
  runDir,
} from "./run-store.ts";
import {
  approvePrd,
  checkSetup,
  type OpResult,
  type SetupReport,
  setHoldoutPath,
} from "./setup.ts";

type Env = Record<string, string | undefined>;

/** The CLI entry point, however this process was started */
const CLI_ENTRY = join(import.meta.dir, "../../index.tsx");
const DEFAULT_MAX_ITERATIONS = 10;

/**
 * Control belongs to the user and their own agent, not to the agent a run
 * spawned. The runner sets this variable in that agent's environment, so its
 * shell and any MCP server it starts inherit it. Best effort in host mode,
 * like the holdout guard.
 */
export function insideRunSession(env: Env = process.env): boolean {
  return Boolean(env[ITERATION_ENV]);
}

export const INSIDE_RUN = {
  ok: false as const,
  error:
    "refused: this is the agent session of a run. Only the user or their controlling agent may control a run, approve a PRD or configure the holdout.",
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function initProject(
  projectPath: string,
  name?: string,
): Promise<OpResult<{ files_created: string[] }>> {
  const result = await initRalph({ projectPath, name });
  return result.success
    ? { ok: true, files_created: result.filesCreated }
    : { ok: false, error: result.error ?? "init failed" };
}

export interface StartOptions {
  maxIterations?: number;
  workers?: number;
  sandbox?: "docker" | "none";
  /** The agents to run, in order, comma separated (default claude) */
  agent?: string;
  env?: Env;
  /** How long to watch the new run for an immediate failure */
  settleMs?: number;
  /** The command that runs the daemon (tests) */
  command?: string[];
}

/** Start a background run and return once it is running (or has already failed) */
export async function startRun(
  projectPath: string,
  options: StartOptions = {},
): Promise<OpResult<{ run: RunState }>> {
  const env = options.env ?? process.env;
  if (insideRunSession(env)) return INSIDE_RUN;

  const maxIterations = options.maxIterations ?? DEFAULT_MAX_ITERATIONS;
  if (!Number.isInteger(maxIterations) || maxIterations < 1) {
    return { ok: false, error: "max_iterations must be a whole number >= 1" };
  }
  const workers = parseWorkers(String(options.workers ?? 1));
  if (!workers.ok) return { ok: false, error: workers.error };

  const agents = parseAgents(options.agent);
  if (!agents.ok) return agents;

  const setup = await checkSetup(projectPath, { env, agents: agents.agents });
  if (!setup.ready) {
    const missing = setup.checks
      .filter((c) => c.status === "missing")
      .map((c) => `- ${c.detail}${c.fix ? ` → ${c.fix}` : ""}`);
    return {
      ok: false,
      error: `the project is not ready to run:\n${missing.join("\n")}`,
    };
  }

  const current = await readRunState(projectPath, env);
  if (isRunLive(current)) {
    return {
      ok: false,
      error: `a run is already active (pid ${current.pid}, iteration ${current.iteration}/${current.max_iterations}); stop it first with \`ml-ralph stop\``,
    };
  }

  const refused = await checkAgents(agents.agents, {
    projectPath,
    env,
    ...(options.sandbox ? { sandbox: options.sandbox } : {}),
  });
  if (refused) return { ok: false, error: refused };

  const dir = await runDir(projectPath, env);
  await mkdir(dir, { recursive: true });
  const logFd = openSync(daemonLogPath(dir), "a");
  let pid: number;
  try {
    const proc = Bun.spawn(
      options.command ?? [
        process.execPath,
        CLI_ENTRY,
        "_run",
        projectPath,
        "--max-iterations",
        String(maxIterations),
        "--workers",
        String(workers.workers),
        "--agent",
        agents.agents.join(","),
        ...(options.sandbox ? ["--sandbox", options.sandbox] : []),
      ],
      {
        cwd: projectPath,
        detached: true,
        stdin: "ignore",
        stdout: logFd,
        stderr: logFd,
        env: env as Record<string, string>,
      },
    );
    pid = proc.pid;
    proc.unref();
  } finally {
    closeSync(logFd);
  }

  // The run reports for itself: wait for its state, then a moment longer for a start-up refusal
  const deadline = Date.now() + 15_000;
  let state: RunState | null = null;
  while (Date.now() < deadline) {
    state = await readRunState(projectPath, env);
    if (state?.pid === pid && state.status !== "starting") break;
    if (!isPidAlive(pid) && state?.pid !== pid) {
      return {
        ok: false,
        error: `the run's process exited before it started; see ${daemonLogPath(dir)}`,
      };
    }
    await sleep(50);
  }
  if (state?.pid !== pid) {
    return {
      ok: false,
      error: `the run did not report in time; see ${daemonLogPath(dir)}`,
    };
  }
  const settleUntil = Date.now() + (options.settleMs ?? 1500);
  while (Date.now() < settleUntil && state.status !== "ended") {
    await sleep(100);
    state = (await readRunState(projectPath, env)) ?? state;
  }
  if (state.status === "ended" && state.end_reason === "error") {
    return {
      ok: false,
      error: `the run could not start: ${state.error ?? "unknown error"}`,
    };
  }
  return { ok: true, run: state };
}

/** Ask the live run to stop and wait until it has ended and written its report */
export async function stopRun(
  projectPath: string,
  options: { env?: Env; waitMs?: number } = {},
): Promise<OpResult<{ run: RunState }>> {
  const env = options.env ?? process.env;
  if (insideRunSession(env)) return INSIDE_RUN;
  const state = await readRunState(projectPath, env);
  if (!isRunLive(state)) return { ok: false, error: "no run is active" };

  await enqueueControl(projectPath, { cmd: "stop" }, env);
  const deadline = Date.now() + (options.waitMs ?? 60_000);
  while (Date.now() < deadline) {
    const now = await readRunState(projectPath, env);
    if (now && (now.status === "ended" || !isPidAlive(now.pid))) {
      return { ok: true, run: now };
    }
    await sleep(100);
  }
  // The queue was not read: signal the process, which stops the same way
  try {
    process.kill(state.pid, "SIGTERM");
  } catch {
    // already gone
  }
  return {
    ok: false,
    error: `the run (pid ${state.pid}) did not stop in time; SIGTERM sent`,
  };
}

export async function sendHint(
  projectPath: string,
  text: string,
  env: Env = process.env,
): Promise<OpResult<{ delivery: "next_iteration" | "next_run" }>> {
  if (insideRunSession(env)) return INSIDE_RUN;
  if (!text.trim()) return { ok: false, error: "the hint is empty" };
  // Without a live run the hint waits for the next start: its first iteration reads it
  const live = isRunLive(await readRunState(projectPath, env));
  await enqueueControl(projectPath, { cmd: "hint", text: text.trim() }, env);
  return {
    ok: true,
    delivery: live ? "next_iteration" : "next_run",
  };
}

/** Answer a pause caused by a changed eval file */
export async function resolveContract(
  projectPath: string,
  decision: "relock" | "stop",
  env: Env = process.env,
): Promise<OpResult> {
  if (insideRunSession(env)) return INSIDE_RUN;
  const state = await readRunState(projectPath, env);
  if (!isRunLive(state) || state.status !== "paused") {
    return {
      ok: false,
      error: "the run is not paused for a contract change",
    };
  }
  await enqueueControl(projectPath, { cmd: "contract", decision }, env);
  return { ok: true };
}

export async function approve(
  projectPath: string,
  env: Env = process.env,
): Promise<OpResult<{ already: boolean }>> {
  if (insideRunSession(env)) return INSIDE_RUN;
  return approvePrd(projectPath);
}

export async function setHoldout(
  projectPath: string,
  holdoutPath: string,
  env: Env = process.env,
): Promise<OpResult> {
  if (insideRunSession(env)) return INSIDE_RUN;
  return setHoldoutPath(projectPath, resolve(holdoutPath), env);
}

interface RunView {
  /** idle: no run has been started for this project */
  state: "idle" | RunState["status"];
  pid?: number;
  iteration: number;
  max_iterations?: number;
  workers?: number;
  /** The agents the run uses, in order, comma separated */
  agent?: string;
  started_at?: string;
  ended_at?: string;
  end_reason?: RunState["end_reason"];
  error?: string;
  pending_hints?: number;
  contract_change?: RunState["contract_change"];
  waiting_until?: string;
}

export interface StatusReport {
  project_path: string;
  run: RunView;
  /** The agent's last logged phase (UNDERSTAND, STRATEGIZE, ...) */
  phase: string | null;
  budget: BudgetStatus;
  active_jobs: number;
  setup: SetupReport;
  /** The promoted incumbent, scored from its metrics.json in the runner's records store (outside the project) */
  incumbent?: IncumbentScore | null;
  /** What to do next, in one line */
  next_step: string;
}

interface IncumbentScore {
  eval_id: string;
  mean: number;
  std: number;
  /** Commit of the incumbent */
  ref: string;
}

/** The incumbent and its runner-scored mean; null when none was promoted or its metrics are unusable */
async function readIncumbentScore(
  projectPath: string,
): Promise<IncumbentScore | null> {
  const stored = await readIncumbent(projectPath);
  if (stored.state !== "ok") return null;
  const { eval_id, ref } = stored.incumbent;
  const metrics = await readEvalMetrics(projectPath, eval_id);
  return metrics?.status === "ok"
    ? { eval_id, mean: metrics.mean, std: metrics.std, ref }
    : null;
}

function viewRun(state: RunState | null): RunView {
  if (!state) return { state: "idle", iteration: 0 };
  const view: RunView = {
    state: state.status,
    pid: state.pid,
    iteration: state.iteration,
    max_iterations: state.max_iterations,
    workers: state.workers,
    agent: state.agent ?? DEFAULT_AGENT,
    started_at: state.started_at,
    ...(state.ended_at ? { ended_at: state.ended_at } : {}),
    ...(state.end_reason ? { end_reason: state.end_reason } : {}),
    ...(state.error ? { error: state.error } : {}),
    ...(state.pending_hints ? { pending_hints: state.pending_hints } : {}),
    ...(state.contract_change
      ? { contract_change: state.contract_change }
      : {}),
    ...(state.waiting_until ? { waiting_until: state.waiting_until } : {}),
  };
  // The process died without writing its end (killed outright, a reboot)
  if (state.status !== "ended" && !isPidAlive(state.pid)) {
    return {
      ...view,
      state: "ended",
      end_reason: "error",
      error: "the run's process is gone without a recorded end",
      waiting_until: undefined,
    };
  }
  return view;
}

/** "2026-12-03 06:51 UTC" */
export const utcMinute = (iso: string) =>
  `${iso.slice(0, 16).replace("T", " ")} UTC`;

const END_NOTES: Record<NonNullable<RunState["end_reason"]>, string> = {
  completed:
    "the run completed: the verifier approved and the sealed holdout met the success criteria; read the report",
  max_iterations:
    "the iteration limit was reached and the run is not complete; read the results, then `ml-ralph continue --max-iterations N` continues it",
  idle: "the agents ran no eval for max_idle_iterations iterations in a row, so the run ended; send a hint with something new to try, then `ml-ralph continue`",
  budget_exhausted:
    "a budget cap was reached and the run is not complete; raise the cap in .ml-ralph/config.json, then `ml-ralph continue`",
  contract_changed:
    "the run was stopped because a locked eval file changed; restore it or `ml-ralph unlock` and approve again",
  holdout_access:
    "the run was stopped because a tool call named the sealed holdout; review the log before starting again",
  records_access:
    "the run was stopped because a tool call named the runner's records, locks or runs store; review the log before starting again",
  user_stopped:
    "the run was stopped; `ml-ralph continue` continues it with the same settings",
  error: "the run ended with an error; fix it, then `ml-ralph continue`",
};

export async function getStatus(
  projectPath: string,
  env: Env = process.env,
): Promise<StatusReport> {
  const state = await readRunState(projectPath, env);
  // The checklist is for the agents the last run used: a machine without claude can still be ready
  const agents = parseAgents(state?.agent);
  const setup = await checkSetup(projectPath, {
    env,
    ...(agents.ok ? { agents: agents.agents } : {}),
  });
  const run = viewRun(state);
  const live = run.state !== "idle" && run.state !== "ended";

  let config: unknown = {};
  try {
    config = await Bun.file(join(projectPath, ".ml-ralph/config.json")).json();
  } catch {
    // No config: no caps
  }
  // A run reports its own budget, also after it ended; before any run, the recorded totals and the caps
  const budget =
    state?.budget ??
    headerBudget(config, await readRecordedBudget(projectPath)).status;

  const initialized = await isInitialized(projectPath);
  const phase = initialized
    ? aggregateEvents(await readLogFile(projectPath)).currentPhase
    : null;

  let next: string;
  if (run.state === "paused") {
    next = `the run is paused: a locked eval file changed (${run.contract_change?.changes ?? "unknown"}); answer with \`ml-ralph contract relock\` or \`ml-ralph contract stop\``;
  } else if (live && run.waiting_until) {
    next = `the run hit its usage limit (agent ${run.agent}): it waits until ${utcMinute(run.waiting_until)} and then carries on by itself`;
  } else if (live) {
    next = "the run is active: watch `ml-ralph results`, or send a hint";
  } else if (!setup.ready) {
    next = setup.next_step;
  } else if (run.state === "ended" && run.end_reason) {
    next = `${END_NOTES[run.end_reason]}${run.error ? ` (${run.error})` : ""}`;
  } else {
    next = setup.next_step;
  }

  return {
    project_path: projectPath,
    run,
    phase,
    budget,
    active_jobs: (await readActiveJobs(projectPath)).filter((j) =>
      isPidAlive(j.pid),
    ).length,
    setup,
    incumbent: await readIncumbentScore(projectPath),
    next_step: next,
  };
}

export interface ScoredEval extends EvalSummary {
  eval_id: string;
  ts?: string;
  candidate?: string;
  /** The experiment the agent logged against this eval, if any */
  experiment?: string;
  hypothesis_id?: string;
  /** The agent reported a different number for the primary metric than the runner scored */
  reported_mismatch?: true;
}

export interface ResultsReport {
  /** From the eval contract; null until it is written and valid */
  metric: string | null;
  direction: "max" | "min" | null;
  baseline_score: number | null;
  success_threshold: number | null;
  /** The candidate the runner promoted last: verified by the independent verifier */
  incumbent: (ScoredEval & { promoted_at: string }) | null;
  /** The best runner-scored eval so far, promoted or not */
  best_eval: ScoredEval | null;
  /** The incumbent's search score meets success_threshold (the holdout decides completion) */
  search_target_met: boolean;
  /** Runner-scored evals, newest first */
  evals: ScoredEval[];
  experiments: { total: number; without_runner_eval: number };
  /** The runner's promotion decisions, newest first */
  promotions: Array<{
    ts?: string;
    verdict: string;
    reason: string;
    eval_id?: string;
  }>;
  /** The last completion check, when one ran */
  completion: Record<string, unknown> | null;
  report_path: string | null;
}

const num = (value: unknown) =>
  typeof value === "number" && Number.isFinite(value) ? value : null;

async function latestReportPath(projectPath: string): Promise<string | null> {
  const dir = join(projectPath, REPORTS_DIR);
  let best: { path: string; mtime: number } | null = null;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return null;
  }
  for (const name of names) {
    const path = join(dir, name, "report.md");
    try {
      const mtime = (await stat(path)).mtimeMs;
      if (!best || mtime > best.mtime) best = { path, mtime };
    } catch {
      // No report in this directory
    }
  }
  return best?.path ?? null;
}

/**
 * What the run has found so far. Every score is the runner's own (metrics.json
 * and its eval events); numbers the agent reported are never repeated here,
 * and holdout scores appear only through the run_complete event.
 */
export async function getResults(
  projectPath: string,
  limit = 20,
): Promise<ResultsReport> {
  const events = (await readLogFile(projectPath)) as unknown as Array<
    Record<string, unknown>
  >;
  const evals = await readVerifiedEvals(projectPath);
  const scoring = await readEvalScoring(projectPath);
  let contract: Record<string, unknown> = {};
  try {
    contract = await Bun.file(
      join(projectPath, ".ml-ralph/eval/contract.json"),
    ).json();
  } catch {
    // No contract yet
  }

  const experimentEvents = events.filter((e) => e.type === "experiment");
  const summary = summarizeExperiments(experimentEvents, evals, scoring);
  const experimentByEval = new Map<
    string,
    { name?: string; hypothesis_id?: string; mismatch: boolean }
  >();
  for (const e of experimentEvents) {
    const trust = assessExperiment(e, evals, scoring);
    if (typeof e.eval_id !== "string" || !trust.eval) continue;
    experimentByEval.set(e.eval_id, {
      ...(typeof e.name === "string" ? { name: e.name } : {}),
      ...(typeof e.hypothesis_id === "string"
        ? { hypothesis_id: e.hypothesis_id }
        : {}),
      mismatch: trust.mismatch,
    });
  }

  const scored: ScoredEval[] = [];
  const seen = new Set<string>();
  const describe = (
    evalId: string,
    extra: Partial<ScoredEval> = {},
  ): ScoredEval | null => {
    const summary = evals.get(evalId);
    if (!summary) return null;
    const experiment = experimentByEval.get(evalId);
    return {
      eval_id: evalId,
      ...summary,
      ...extra,
      ...(experiment?.name ? { experiment: experiment.name } : {}),
      ...(experiment?.hypothesis_id
        ? { hypothesis_id: experiment.hypothesis_id }
        : {}),
      ...(experiment?.mismatch ? { reported_mismatch: true as const } : {}),
    };
  };
  for (const e of events) {
    if (e.type !== "eval" || typeof e.eval_id !== "string") continue;
    if (seen.has(e.eval_id)) continue;
    const row = describe(e.eval_id, {
      ...(typeof e.ts === "string" ? { ts: e.ts } : {}),
      ...(typeof e.candidate === "string" ? { candidate: e.candidate } : {}),
    });
    if (row) {
      seen.add(e.eval_id);
      scored.push(row);
    }
  }
  scored.reverse();

  const direction = scoring?.direction ?? null;
  let best: ScoredEval | null = null;
  for (const row of scored) {
    if (!best || isBetter(row.mean, best.mean, direction ?? "max")) best = row;
  }

  const incumbentFile = await readIncumbent(projectPath);
  const incumbentRow =
    incumbentFile.state === "ok"
      ? describe(incumbentFile.incumbent.eval_id)
      : null;
  const incumbent =
    incumbentRow && incumbentFile.state === "ok"
      ? { ...incumbentRow, promoted_at: incumbentFile.incumbent.promoted_at }
      : null;

  const threshold = num(contract.success_threshold);
  const targetMet =
    incumbent !== null &&
    threshold !== null &&
    direction !== null &&
    (direction === "max"
      ? incumbent.mean >= threshold
      : incumbent.mean <= threshold);

  const promotions = events
    .filter((e) => e.type === "promotion")
    .map((e) => ({
      ...(typeof e.ts === "string" ? { ts: e.ts } : {}),
      verdict: String(e.verdict),
      reason: String(e.reason ?? ""),
      ...(typeof e.candidate_eval_id === "string"
        ? { eval_id: e.candidate_eval_id }
        : {}),
    }))
    .reverse()
    .slice(0, limit);

  const completion =
    events.findLast(
      (e) =>
        e.type === "run_complete" ||
        e.type === "completion_rejected" ||
        e.type === "completion_blocked",
    ) ?? null;

  return {
    metric: scoring?.primaryMetric ?? null,
    direction,
    baseline_score: num(contract.baseline_score),
    success_threshold: threshold,
    incumbent,
    best_eval: best,
    search_target_met: targetMet,
    evals: scored.slice(0, limit),
    experiments: {
      total: summary.total,
      without_runner_eval: summary.unverified,
    },
    promotions,
    completion,
    report_path: await latestReportPath(projectPath),
  };
}

/**
 * The last `limit` events of log.jsonl, optionally only some types.
 * verifier_verdict events from before the records store are left out.
 */
export async function readEvents(
  projectPath: string,
  options: { limit?: number; types?: string[] } = {},
): Promise<RalphEvent[]> {
  const all = (await readLogFile(projectPath)).filter(
    (e) => !isLegacyVerifierEvent(e as unknown as Record<string, unknown>),
  );
  const wanted = options.types?.length ? new Set(options.types) : null;
  const filtered = wanted ? all.filter((e) => wanted.has(e.type)) : all;
  return filtered.slice(-Math.max(1, options.limit ?? 30));
}

export function readOutput(
  projectPath: string,
  limit = 50,
  env: Env = process.env,
): Promise<OutputLine[]> {
  return readOutputTail(projectPath, limit, env);
}

export async function readReport(
  projectPath: string,
): Promise<OpResult<{ path: string; text: string }>> {
  const path = await latestReportPath(projectPath);
  if (!path) {
    return {
      ok: false,
      error: "no report yet: the runner writes one when a run ends",
    };
  }
  return { ok: true, path, text: await Bun.file(path).text() };
}

export interface JobView {
  id: string;
  pid: number;
  command: string;
  started_at: string;
  log_path: string;
  gpus?: number;
  alive: boolean;
}

const viewJob = (job: TrainingJob): JobView => ({
  id: job.id,
  pid: job.pid,
  command: job.command,
  started_at: job.startedAt,
  log_path: job.logPath,
  ...(job.gpus !== undefined ? { gpus: job.gpus } : {}),
  alive: isPidAlive(job.pid),
});

export async function listJobs(projectPath: string): Promise<JobView[]> {
  return (await readActiveJobs(projectPath)).map(viewJob);
}

/**
 * Stop a training job. A live run does it, so its agent is told in the next
 * prompt; with no run the job is stopped and logged from here.
 */
export async function stopJobById(
  projectPath: string,
  jobId: string,
  env: Env = process.env,
): Promise<OpResult<{ outcome: StopJobResult["outcome"] | "queued" }>> {
  if (insideRunSession(env)) return INSIDE_RUN;
  const job = (await readActiveJobs(projectPath)).find((j) => j.id === jobId);
  if (!job) return { ok: false, error: `no active job ${jobId}` };
  if (isRunLive(await readRunState(projectPath, env))) {
    await enqueueControl(projectPath, { cmd: "stop_job", job_id: jobId }, env);
    return { ok: true, outcome: "queued" };
  }
  const result = await new RalphRunner({ projectPath }).stopJob(job);
  return result.outcome === "error"
    ? { ok: false, error: result.message }
    : { ok: true, outcome: result.outcome };
}

export async function tailJob(
  projectPath: string,
  jobId: string,
  lines = 50,
): Promise<OpResult<{ lines: string[] }>> {
  const job = (await readActiveJobs(projectPath)).find((j) => j.id === jobId);
  if (!job) return { ok: false, error: `no active job ${jobId}` };
  const path = job.logPath.startsWith("/")
    ? job.logPath
    : join(projectPath, job.logPath);
  const tail = await tailJobLog(path, lines);
  return tail
    ? { ok: true, lines: tail }
    : { ok: false, error: "log not found" };
}
