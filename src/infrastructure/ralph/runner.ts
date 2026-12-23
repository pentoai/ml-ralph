/**
 * ML-Ralph runner - executes the autonomous agent loop
 */

import { join } from "node:path";
import type { Subprocess } from "bun";
import type { TrainingJob } from "../../domain/types/index.ts";
import {
  type AblationOutcome,
  readMaxAblations,
  runAblationPhase,
} from "./ablation.ts";
import {
  AGENTS_ENV,
  agentProcess,
  DEFAULT_AGENT,
  noCostReason,
} from "./agent.ts";
import { agentBinDir, pathWithBin } from "./agent-bin.ts";
import { type AgentFailure, exitError } from "./agent-failure.ts";
import { AgentPool } from "./agent-pool.ts";
import { stopBackground } from "./background.ts";
import {
  type BudgetCaps,
  type BudgetExhaustion,
  type BudgetStatus,
  budgetPrompt,
  budgetStatus,
  clearRunId,
  exhaustedCap,
  ITERATION_ENV,
  MAX_EXPERIMENTS_ENV,
  priorBudget,
  readBudgetCaps,
  readRunId,
  resetExperimentCount,
  writeRunId,
} from "./budget.ts";
import {
  buildContextPrompt,
  countLogLines,
  enforceConclusions,
  ensureConclusions,
  readConclusions,
} from "./conclusions.ts";
import { readCritiqueCosts, readCritiqueThreshold } from "./critique.ts";
import { HOLDOUT_PATH_ENV, killTree } from "./eval-command.ts";
import {
  checkEvalGate,
  describeEvalChanges,
  type EvalChange,
  type EvalLock,
  findEvalChanges,
  readLockHashes,
  relockEvalContract,
} from "./eval-lock.ts";
import { readGpuHours } from "./gpu-hours.ts";
import { formatHints, HintQueue } from "./hints.ts";
import { type HoldoutResult, scoreHoldout } from "./holdout.ts";
import { readHoldoutPath } from "./holdout-config.ts";
import {
  type HoldoutNeedles,
  loadHoldoutNeedles,
  loadStoreNeedles,
  type RunnerStore,
  type StoreNeedles,
} from "./holdout-guard.ts";
import { IdleStop, readMaxIdleIterations } from "./idle.ts";
import { refreshRalphMd } from "./ralph-md.ts";
import {
  parseStreamEvent,
  parseStreamLine,
  type StreamEvent,
  type ToolCallRef,
} from "./stream-parse.ts";
import { readWakeCheckMs, Wakes } from "./wake.ts";

export type { StreamEvent } from "./stream-parse.ts";

import {
  pruneStaleJobs,
  readActiveJobs,
  type StopJobResult,
  stopJob,
} from "./jobs.ts";
import { appendValidatedEvent, WORKER_ENV } from "./log-command.ts";
import {
  judgeCandidate,
  type PromotedCandidate,
  type PromotionDeps,
  parseCandidateComplete,
  recordBaselineRef,
} from "./promotion.ts";
import { takeIgnoredLegacyRecords } from "./records.ts";
import { type ReportEndReason, writeReport } from "./report.ts";
import { stopIdlePods } from "./runpod/pods-command.ts";
import {
  checkSandbox,
  commandWrapper,
  containerArgs,
  containerName,
  gitIdentityEnv,
  readSandboxMode,
  removeContainer,
  removeStaleContainers,
  SANDBOX_DIR_ENV,
  type SandboxMode,
  sandboxProjectPath,
} from "./sandbox.ts";
import { FORWARD_DIR, startForwarder } from "./sandbox-forward.ts";
import { isUsageLimit, UsageLimitError, waitUntil } from "./usage-limit.ts";
import { type VerifyCandidateOptions, verifyCandidate } from "./verifier.ts";
import { takeIgnoredLegacyVerifier } from "./verifier-records.ts";
import {
  checkWorktreeSupport,
  cleanStaleWorktrees,
  createWorktree,
  mergeConclusions,
  mergeIncumbent,
  parseWorkers,
  removeWorktrees,
  splitConclusions,
  type Worktree,
} from "./workers.ts";

/** Why a run ended. Only the runner ends a run: the agent's output never does */
export type RunCompleteReason =
  | "completed"
  | "max_iterations"
  | "contract_changed"
  | "holdout_access"
  | "records_access"
  | "budget_exhausted"
  | "idle";

/** How often the TUI hears about elapsed time while claude runs */
const BUDGET_TICK_MS = 15_000;
/** setTimeout rejects delays above 2^31 - 1 ms */
const MAX_TIMER_MS = 2_147_483_647;

export interface RunnerConfig {
  projectPath: string;
  maxIterations?: number;
  /** The agents to run, in order (default claude): the next one only while one is at its usage limit */
  agents?: string[];
  /** Iteration loops to run, each in its own git worktree, sharing one budget (1 or 2; default 1) */
  workers?: number;
  /** "docker": claude runs in a container that mounts only the project (default: config.json `sandbox`, else host) */
  sandbox?: SandboxMode | "none";
  /** The docker executable (default: docker; tests) */
  dockerBin?: string;
  onOutput?: (event: StreamEvent) => void;
  onIterationStart?: (iteration: number) => void;
  onIterationEnd?: (iteration: number, result: string) => void;
  onComplete?: (reason: RunCompleteReason) => void;
  /** Spend and elapsed time against the caps: at start, at each result event, and while claude runs */
  onBudget?: (status: BudgetStatus) => void;
  /** A usage limit pauses the run until `until` (epoch ms); null once it carries on */
  onUsageLimit?: (until: number | null) => void;
  /**
   * A locked eval file changed; the run is paused until resolveContractChange
   * is called. `relockError` is set when the previous re-lock attempt failed.
   */
  onContractChanged?: (changes: EvalChange[], relockError?: string) => void;
  onError?: (error: Error) => void;
  /** Replaces the verifier and git lookups of the promotion gate (tests) */
  promotionDeps?: Partial<PromotionDeps>;
  /** Replaces the holdout lookup and scoring of the completion gate (tests); its verifier is promotionDeps.verify */
  completionDeps?: Partial<CompletionDeps>;
  /** How often a worker waiting out a usage limit checks for a stop or the budget (default 15 s; tests) */
  usageLimitPollMs?: number;
  /** When to retry after a usage-limit message (default: a minute after the reset it states; tests) */
  usageLimitResetAt?: (message: string) => number;
  /** How often the runner checks background tasks while every worker waits on one (default 15 s; tests) */
  backgroundPollMs?: number;
}

type CompletionBlockedReason =
  | "holdout_not_configured"
  | "holdout_unavailable"
  | "holdout_already_scored"
  | "verifier_error"
  | "holdout_error"
  | "completion_error";

export interface CompletionDeps {
  scoreHoldout: (evalId: string) => Promise<HoldoutResult>;
  readHoldoutPath: (projectPath: string) => ReturnType<typeof readHoldoutPath>;
}

const MAX_ERROR_CHARS = 300;
const oneLine = (text: string) => {
  const line = (text.split("\n").find((l) => l.trim()) ?? "").trim();
  return line.length > MAX_ERROR_CHARS
    ? `${line.slice(0, MAX_ERROR_CHARS - 3)}...`
    : line;
};
const errorText = (error: unknown) =>
  oneLine(error instanceof Error ? error.message : String(error));

/** The contract's success criterion, in its direction: at or past success_threshold */
function meetsSuccess(
  contract: { direction: "max" | "min"; success_threshold: number },
  score: number,
): boolean {
  return contract.direction === "max"
    ? score >= contract.success_threshold
    : score <= contract.success_threshold;
}

export type ContractDecision = "relock" | "stop";

/**
 * One iteration loop: its claude process, where that runs and what the
 * runner will tell it next. Without --workers there is exactly one, in the
 * project directory, and its events carry no worker tag.
 */
interface WorkerCtx {
  /** 1-based */
  id: number;
  /** More than one worker runs: output and log events carry the worker number */
  tagged: boolean;
  /** The cwd of its claude process: its worktree, or the project itself */
  dir: string;
  /** Added to its claude process's environment (the git settings of a worktree) */
  env: Record<string, string>;
  process: Subprocess | null;
  /** Name of the container claude runs in, in sandbox mode */
  container: string | null;
  lastToolCall: ToolCallRef | null;
  /** The running total_cost_usd of its current claude session; null until a result event reports one */
  iterationCost: number | null;
  /** The runner's decisions on this worker's candidates, for its next prompt */
  feedback: string[];
  /** False once its claude process failed; the other worker carries on */
  alive: boolean;
  /** The agent its current iteration runs on */
  agent: string;
  /** The usage-limit message its claude printed in this iteration, if any */
  usageLimit: string | null;
  /** The failure its ACP agent reported in this iteration, if any */
  failure: AgentFailure | null;
}

/** What a worker's iteration hands back for judging */
interface WorkerIteration {
  worker: WorkerCtx;
  result: string;
  startedAt: string;
  /** Evals logged since then are the worker's to hand in (a background eval ends between iterations) */
  windowStart: string;
}

const workerTag = (w: WorkerCtx | undefined) =>
  w?.tagged ? { worker: w.id } : {};

const newWorker = (
  id: number,
  dir: string,
  tagged: boolean,
  env: Record<string, string> = {},
): WorkerCtx => ({
  id,
  tagged,
  dir,
  env,
  process: null,
  container: null,
  lastToolCall: null,
  iterationCost: null,
  feedback: [],
  alive: true,
  agent: DEFAULT_AGENT,
  usageLimit: null,
  failure: null,
});

const BASE_PROMPT = `Read .ml-ralph/RALPH.md for instructions.

The prompt below inlines .ml-ralph/conclusions.md and the last log events. Do not read the whole log.jsonl.

Execute one iteration of the cognitive loop. Update state files as needed.
When done, output exactly: <iteration_complete>

If you have a candidate you believe is a new best, follow "Completing a Candidate" in RALPH.md and also output: <candidate_complete eval_id="...">
Only the runner decides whether a candidate is promoted, and only the runner ends the run.`;

export class RalphRunner {
  private config: RunnerConfig & { maxIterations: number };
  private agents: AgentPool;
  private running = false;
  /** The run's loops, in worker order; empty until start() */
  private workers: WorkerCtx[] = [];
  /** The git worktrees of this run's workers (empty with one worker) */
  private worktrees: Worktree[] = [];
  /** With more than one worker: the workers' conclusions merged, what every prompt inlines */
  private mergedConclusions: string | null = null;
  private sandbox: SandboxMode | "none" | undefined;
  private currentIteration = 0;
  private hints = new HintQueue();
  /** Jobs the user stopped; kept across start() so a stop while idle still reaches the next prompt */
  private pendingJobNotes: string[] = [];
  /** eval_ids the completion gate has asked scoreHoldout about in this run */
  private holdoutScored = new Set<string>();
  private holdoutNeedles: HoldoutNeedles = [];
  private storeNeedles: StoreNeedles[] = [];
  /** The tool call that named the holdout, or (with `store`) one of the runner's stores */
  private holdoutAccess: {
    toolName: string;
    worker: WorkerCtx;
    store?: RunnerStore;
  } | null = null;
  private pinnedHashes: EvalLock["files"] | null = null;
  private budgetCaps: BudgetCaps = {};
  private budgetRunId = "";
  private budgetBase = {
    usd_spent: 0,
    elapsed_minutes: 0,
    iterations_finished: 0,
  };
  private budgetStartedAt = 0;
  private budgetUsd = 0;
  /** GPU-hours of this run's jobs as of the last ledger read */
  private budgetGpuHours = 0;
  /** Lines of the critique cost ledger already counted in budgetUsd */
  private critiqueLinesCounted = 0;
  private budgetStop: BudgetExhaustion | null = null;
  private userStopped = false;
  private reported = false;
  /** Why the loop returned early without its own report, when the cause is known */
  private endCause: ReportEndReason | null = null;
  private maxAblations = 0;
  /** Ends the run after iterations in a row in which no worker ran an eval */
  private idle = new IdleStop(0);
  private wakes = new Wakes("", 0);
  private ablation: AblationOutcome | undefined;
  /** Pending from start() until the run has ended and its report is on disk */
  private settled: Promise<void> | null = null;
  private contractDecision: ((d: ContractDecision | null) => void) | null =
    null;

  constructor(config: RunnerConfig) {
    this.config = { ...config, maxIterations: config.maxIterations ?? 10 };
    this.agents = new AgentPool(config.agents);
  }

  /**
   * Check if RALPH.md exists (initialized)
   */
  async isInitialized(): Promise<boolean> {
    const ralphMdPath = `${this.config.projectPath}/.ml-ralph/RALPH.md`;
    return Bun.file(ralphMdPath).exists();
  }

  /**
   * Start the autonomous loop
   */
  async start(): Promise<void> {
    if (this.isRunning()) return;

    const initialized = await this.isInitialized();
    if (!initialized) {
      this.config.onError?.(new Error("Not initialized. Run init first."));
      return;
    }
    const refreshed = await refreshRalphMd(this.config.projectPath);
    if (refreshed) this.config.onOutput?.({ type: "text", content: refreshed });

    const workerCount = parseWorkers(String(this.config.workers ?? 1));
    if (!workerCount.ok) {
      this.config.onError?.(new Error(workerCount.error));
      return;
    }
    if (workerCount.workers > 1) {
      const unsupported = await checkWorktreeSupport(this.config.projectPath);
      if (unsupported) {
        this.config.onError?.(new Error(unsupported));
        return;
      }
    }

    await ensureConclusions(this.config.projectPath);
    // A run that crashed leaves its worktrees behind; they never outlive the next start
    const stale = await cleanStaleWorktrees(this.config.projectPath).catch(
      () => [],
    );
    if (stale.length > 0) {
      await this.appendLogEvent({
        type: "worktrees_cleaned",
        removed: stale.length,
      }).catch(() => {
        // best effort: the cleanup happened even if logging it failed
      });
    }
    await pruneStaleJobs(this.config.projectPath, undefined, (name) =>
      removeContainer(this.config.dockerBin ?? "docker", name),
    ).catch(() => []);

    const caps = await readBudgetCaps(this.config.projectPath);
    if (!caps.ok) {
      this.config.onError?.(new Error(caps.error));
      return;
    }

    const threshold = await readCritiqueThreshold(this.config.projectPath);
    if (!threshold.ok) {
      this.config.onError?.(new Error(threshold.error));
      return;
    }

    const ablations = await readMaxAblations(this.config.projectPath);
    if (!ablations.ok) {
      this.config.onError?.(new Error(ablations.error));
      return;
    }
    this.maxAblations = ablations.max;

    const maxIdle = await readMaxIdleIterations(this.config.projectPath);
    if (!maxIdle.ok) {
      this.config.onError?.(new Error(maxIdle.error));
      return;
    }
    this.idle = new IdleStop(maxIdle.value);

    const wakeCheck = await readWakeCheckMs(this.config.projectPath);
    if (!wakeCheck.ok) {
      this.config.onError?.(new Error(wakeCheck.error));
      return;
    }
    this.wakes = new Wakes(this.config.projectPath, wakeCheck.value);

    const mode = await readSandboxMode(this.config.projectPath);
    if (!mode.ok) {
      this.config.onError?.(new Error(mode.error));
      return;
    }
    this.sandbox = this.config.sandbox ?? mode.mode;
    if (this.sandbox === "docker") {
      const docker = this.config.dockerBin ?? "docker";
      const check = await checkSandbox({
        projectPath: this.config.projectPath,
        docker,
        onStatus: (line) =>
          this.config.onOutput?.({ type: "text", content: line }),
      });
      if (!check.ok) {
        this.config.onError?.(new Error(check.error));
        return;
      }
      // A TUI that was killed outright cannot remove its container; sweep what it left
      removeStaleContainers(
        docker,
        await sandboxProjectPath(this.config.projectPath),
      );
    }

    this.running = true;
    let settle = () => {
      // replaced by the promise's resolve below
    };
    this.settled = new Promise<void>((resolve) => {
      settle = resolve;
    });
    this.currentIteration = 0;
    this.budgetStop = null;
    this.userStopped = false;
    this.reported = false;
    this.endCause = null;
    this.ablation = undefined;
    this.budgetRunId = "";
    this.pinnedHashes = null;
    this.workers = [];
    this.worktrees = [];
    this.mergedConclusions = null;
    this.holdoutScored = new Set();
    this.holdoutAccess = null;
    let baselineRecorded = false;

    try {
      await this.startBudget(caps.caps);
      const spent = exhaustedCap(this.budgetNow());
      if (spent) {
        await this.endForBudget(spent);
        return;
      }
      this.workers = [newWorker(1, this.config.projectPath, false)];

      for (let i = 1; i <= this.config.maxIterations; i++) {
        if (!this.running) break;

        if (!(await this.verifyContract())) return;

        const gate = await checkEvalGate(this.config.projectPath);
        if (!gate.ok) {
          this.endCause = "eval_gate_failed";
          this.config.onError?.(new Error(gate.error));
          return;
        }
        this.pinnedHashes ??= await readLockHashes(this.config.projectPath);
        // The workers start once the eval is locked: SETUP writes the contract in the project itself
        if (this.pinnedHashes && this.workers.length < workerCount.workers) {
          await this.startWorkers(workerCount.workers);
        }
        if (
          this.pinnedHashes &&
          !baselineRecorded &&
          workerCount.workers === 1
        ) {
          // One worker runs in the project itself: it starts from the incumbent too
          this.noteIncumbentMerge(
            await mergeIncumbent(this.config.projectPath),
          );
        }
        if (gate.migrated) {
          await this.appendLogEvent({
            type: "lock_migrated",
            files: gate.migrated,
          });
        }

        if (!baselineRecorded) {
          baselineRecorded = true;
          await this.recordRunBaseline();
        }

        // Workers whose experiments run in the background sit this round out; with none ready, nothing runs until one is
        const active = await this.readyWorkers();
        if (active.length === 0) {
          if (this.budgetStop) await this.endForBudget(this.budgetStop);
          break;
        }

        this.currentIteration = i;
        this.config.onIterationStart?.(i);

        // Emit iteration marker
        this.config.onOutput?.({
          type: "iteration_marker",
          content: `═══ Iteration ${i} ═══`,
        });

        this.holdoutNeedles = await loadHoldoutNeedles(this.config.projectPath);
        this.storeNeedles = await loadStoreNeedles();
        // Every ready worker runs its iteration; the faster one waits here for the other
        let waiting = active.length;
        const outcomes = await Promise.allSettled(
          active.map(async (w) => {
            try {
              return await this.runWorkerIteration(w);
            } finally {
              waiting--;
              if (w.tagged && waiting > 0 && this.running) {
                this.config.onOutput?.({
                  type: "text",
                  content: `Worker ${w.id} finished iteration ${i}; waiting for the other worker`,
                  worker: w.id,
                });
              }
            }
          }),
        );
        const finished: WorkerIteration[] = [];
        for (const [index, outcome] of outcomes.entries()) {
          const worker = active[index];
          if (outcome.status === "fulfilled") finished.push(outcome.value);
          else if (worker) await this.workerFailed(worker, outcome.reason);
        }

        const access = this.holdoutAccessed();
        if (access) {
          await this.endForGuardAccess(access);
          return;
        }

        if (this.budgetStop) {
          await this.endForBudget(this.budgetStop);
          return;
        }

        // Both workers are done: their conclusions are merged before anyone reads them again
        await this.syncConclusions();
        const [only] = finished;
        this.config.onIterationEnd?.(
          i,
          only && finished.length === 1 && !only.worker.tagged
            ? only.result
            : finished
                .map((f) => `[worker ${f.worker.id}]\n${f.result}`)
                .join("\n\n"),
        );

        // Candidates are judged one at a time, so the second faces the incumbent the first may have just become
        for (const f of finished) {
          if (await this.judgeIteration(f.worker, f.result, f.windowStart)) {
            await this.runAblationPhase();
            await this.endRun("completed");
            return;
          }
          // Judging spends time and verifier USD: re-check before the next judgement and prompt
          const exhausted = exhaustedCap(this.budgetNow());
          if (exhausted) {
            await this.endForBudget(exhausted);
            return;
          }
        }

        if (await this.endIfIdle(finished)) return;
        const idleNote = this.idle.note();
        for (const w of idleNote ? this.workers : [])
          w.feedback.push(idleNote as string);
      }

      if (this.running && this.currentIteration >= this.config.maxIterations) {
        await this.endRun("max_iterations");
        await clearRunId(this.config.projectPath);
      }
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.config.onError?.(err);
      throw err;
    } finally {
      // Any other way out (user quit, an error) still leaves a report; isRunning() stays true until it is written
      if (!this.reported) {
        await this.writeRunReport(
          this.endCause ?? (this.userStopped ? "user_quit" : "error"),
        );
      }
      await this.syncConclusions().catch(() => {
        // best effort: a failed sync must not keep the run from ending
      });
      // The run is over: its background tasks stop, and no RunPod pod stays up waiting for a command that will not come
      await stopBackground(this.config.projectPath).catch(() => []);
      await this.stopFreePods();
      await removeWorktrees(this.config.projectPath, this.worktrees).catch(
        () => {
          // best effort: the next start cleans stale worktrees
        },
      );
      this.worktrees = [];
      this.running = false;
      this.settled = null;
      settle();
    }
  }

  /** Replace the run's single loop in the project with one loop per worker, each in its own git worktree */
  private async startWorkers(count: number): Promise<void> {
    const projectPath = this.config.projectPath;
    const carried = this.workers.flatMap((w) => w.feedback);
    this.workers = [];
    // What an earlier run left in conclusions.md goes back to the worker it came from
    const earlier = splitConclusions(await readConclusions(projectPath));
    for (let n = 1; n <= count; n++) {
      const worktree = await createWorktree(projectPath, n, {
        runId: this.budgetRunId,
        conclusions: earlier.get(n) ?? "",
      });
      this.worktrees.push(worktree);
      this.noteIncumbentMerge(worktree.note, n);
      const worker = newWorker(n, worktree.dir, true, worktree.env);
      worker.feedback.push(...carried);
      this.workers.push(worker);
    }
    await this.syncConclusions();
  }

  /** Show why a new run could not start from the incumbent */
  private noteIncumbentMerge(
    note: string | null | undefined,
    worker?: number,
  ): void {
    if (!note) return;
    this.config.onOutput?.({
      type: "error",
      content: worker ? `Worker ${worker}: ${note}` : note,
      isError: true,
    });
  }

  /** Merge the workers' own conclusions.md files into the project's, the one every prompt inlines */
  private async syncConclusions(): Promise<void> {
    if (this.workers.length < 2) return;
    const merged = mergeConclusions(
      await Promise.all(
        this.workers.map(async (w) => ({
          worker: w.id,
          text: await readConclusions(w.dir),
        })),
      ),
    );
    this.mergedConclusions = merged;
    await Bun.write(
      join(this.config.projectPath, ".ml-ralph/conclusions.md"),
      merged,
    );
  }

  /** One worker's iteration: prompt, claude, then the budget and conclusions bookkeeping */
  private async runWorkerIteration(w: WorkerCtx): Promise<WorkerIteration> {
    const background = await this.wakes.notes(w);
    if (background) w.feedback.push(background);
    const prompt = await this.buildPrompt(w);
    const conclusionsBefore = await readConclusions(w.dir);
    const logLinesBefore = await countLogLines(this.config.projectPath);
    const startedAt = new Date().toISOString();
    const windowStart = this.wakes.windowStart(w, startedAt);
    let result: string | null = null;
    w.agent = this.agents.next().agent;
    while (result === null) {
      try {
        result = await this.runIteration(prompt, w);
      } catch (error) {
        await this.recordBudget(w);
        if (error instanceof UsageLimitError && this.running) {
          // Not a crash: the same iteration runs again, on the next agent or once the limit resets
          await this.usageLimited(w, error);
          if (this.budgetStop) result = "";
          if (this.running) continue;
        }
        await this.enforceConclusions(w, conclusionsBefore, logLinesBefore);
        throw error;
      }
    }
    await this.recordBudget(w);
    await this.enforceConclusions(w, conclusionsBefore, logLinesBefore);
    await this.wakes.settle(w, startedAt);
    return { worker: w, result, startedAt, windowStart };
  }

  /** The live workers with a reason to run now; waits while every one waits on background work. [] once the run stops */
  private readyWorkers(): Promise<WorkerCtx[]> {
    return this.wakes.ready(
      this.workers.filter((w) => w.alive),
      {
        hinted: (id) => this.hints.has(id),
        stop: async () => {
          if (!this.running) return true;
          await this.refreshGpuHours();
          const hit = exhaustedCap(this.budgetNow());
          if (hit) this.stopForBudget(hit);
          return this.budgetStop !== null;
        },
        onWait: (content) => this.config.onOutput?.({ type: "text", content }),
        pollMs: this.config.backgroundPollMs,
      },
    );
  }

  /**
   * A worker's agent is at its usage limit: hand the worker the next agent, or
   * with none left wait until the first one resets. A stop or an exhausted
   * budget cuts the wait short.
   */
  private async usageLimited(
    w: WorkerCtx,
    error: UsageLimitError,
  ): Promise<void> {
    this.agents.limit(w.agent, error.resetAt);
    const { agent, resetAt } = this.agents.next();
    w.agent = agent;
    if (resetAt === undefined) {
      this.config.onOutput?.({
        type: "text",
        content: `${error.detail} - iteration ${this.currentIteration} runs again on ${agent}`,
        ...workerTag(w),
      });
      return;
    }
    const until = new Date(resetAt).toISOString();
    this.config.onOutput?.({
      type: "text",
      content: `${error.detail} - waiting until ${until.slice(0, 16).replace("T", " ")} UTC, then iteration ${this.currentIteration} runs again`,
      ...workerTag(w),
    });
    this.config.onUsageLimit?.(resetAt);
    await waitUntil(
      resetAt,
      this.config.usageLimitPollMs ?? BUDGET_TICK_MS,
      () => {
        const hit = exhaustedCap(this.budgetNow());
        if (hit) this.stopForBudget(hit);
        return !this.running || this.budgetStop !== null;
      },
    );
    this.config.onUsageLimit?.(null);
  }

  /**
   * A worker's claude process failed. With one worker, or when the user
   * stopped the run, that ends the run as it always did. With two, the crash
   * is logged and shown, the worker is retired and the other carries on; only
   * when none is left does the run fail.
   */
  private async workerFailed(w: WorkerCtx, reason: unknown): Promise<void> {
    const error = reason instanceof Error ? reason : new Error(String(reason));
    if (!w.tagged || !this.running) throw error;
    w.alive = false;
    await this.logCompletion(
      {
        type: "worker_crashed",
        iteration: this.currentIteration,
        error: errorText(error),
      },
      w,
    );
    this.config.onOutput?.({
      type: "error",
      content: `Worker ${w.id} crashed and is retired: ${errorText(error)}`,
      isError: true,
      worker: w.id,
    });
    if (!this.workers.some((other) => other.alive)) throw error;
  }

  /**
   * Stop the running loop. The promise settles once the run has ended and
   * its report is written, so a caller about to exit can wait for it.
   */
  stop(): Promise<void> {
    const done = this.settled ?? Promise.resolve();
    if (this.running) this.userStopped = true;
    this.running = false;
    this.settleContractDecision(null);
    for (const w of this.workers) {
      if (w.process) this.killAgent(w, w.process, "SIGTERM");
      w.process = null;
    }
    // Sandbox jobs run in containers outside the TUI's process tree: stopping the run stops them
    return Promise.all([done, this.stopSandboxJobs()]).then(() => {
      // drop the results: callers only wait for both to finish
    });
  }

  /** Stop the jobs this run's agent started in containers, and remove their containers */
  private async stopSandboxJobs(): Promise<void> {
    if (this.sandbox !== "docker") return;
    const docker = this.config.dockerBin ?? "docker";
    const jobs = await readActiveJobs(this.config.projectPath).catch(() => []);
    await Promise.all(
      jobs
        .filter((job) => job.container)
        .map((job) =>
          stopJob(this.config.projectPath, job, {
            graceMs: 0,
            removeContainer: (name) => removeContainer(docker, name),
          })
            // killing the `docker run` client does not stop the container: remove it now, not after the grace period
            .then(() => removeContainer(docker, job.container as string))
            .catch(() => {
              // the container may already be gone
            }),
        ),
    );
  }

  /**
   * Score an eval's candidate on the sealed holdout, at most once per eval_id.
   * The holdout path is read from the user-level config and reaches only the
   * evaluator subprocess; it is never part of a prompt.
   */
  async scoreHoldout(
    evalId: string,
    worker?: WorkerCtx,
  ): Promise<HoldoutResult> {
    // Sandbox mode: the candidate is the agent's code, so it never runs next to the holdout on the host
    const sandboxed = this.sandbox === "docker";
    // The config lookup keeps the configured path; only the mounts use the real one
    const mountPath = sandboxed
      ? await sandboxProjectPath(this.config.projectPath)
      : undefined;
    return scoreHoldout(evalId, {
      projectPath: this.config.projectPath,
      onInvalidEvent: this.reportInvalidEvent,
      // The candidate's code is in the worker's worktree
      ...(worker?.tagged ? { workDir: worker.dir, worker: worker.id } : {}),
      ...(sandboxed
        ? {
            mountPath,
            wrap: commandWrapper(
              this.config.dockerBin ?? "docker",
              mountPath as string,
            ),
          }
        : {}),
    });
  }

  /** The run is over for a reason the TUI hears about: write the report first, then announce it */
  /** End the run after max_idle_iterations iterations in a row without an eval */
  private async endIfIdle(finished: WorkerIteration[]): Promise<boolean> {
    const idle = await this.idle.check(
      this.config.projectPath,
      finished.map((f) => f.startedAt),
      this.currentIteration,
      this.config.maxIterations,
    );
    if (!idle || !this.running) return false;
    this.config.onOutput?.({
      type: "text",
      content: `No eval in ${idle} iterations in a row: ending the run (max_idle_iterations)`,
    });
    await this.endRun("idle");
    await clearRunId(this.config.projectPath);
    return true;
  }

  private async endRun(reason: RunCompleteReason): Promise<void> {
    await this.writeRunReport(reason === "completed" ? "run_complete" : reason);
    this.config.onComplete?.(reason);
  }

  /**
   * After a completed run: revert each promoted commit one at a time and score
   * the result. Evidence only. The phase counts against max_usd and
   * max_wall_clock_minutes; a failure here never stops the run from ending.
   */
  private async runAblationPhase(): Promise<void> {
    this.ablation = await runAblationPhase({
      projectPath: this.config.projectPath,
      runId: this.budgetRunId,
      maxAblations: this.maxAblations,
      dockerBin:
        this.sandbox === "docker" ? (this.config.dockerBin ?? "docker") : null,
      stopReason: () =>
        exhaustedCap(this.budgetNow())
          ? "budget"
          : this.running
            ? null
            : "stopped",
      log: (event) => this.appendLogEvent(event),
    });
    // The phase's time is part of the run's totals
    await this.publishBudget();
  }

  /** Log the running totals and hand them to the UI */
  private async publishBudget(w?: WorkerCtx): Promise<void> {
    const status = this.budgetNow();
    await this.appendLogEvent(
      {
        type: "budget_status",
        run_id: this.budgetRunId,
        iteration: this.currentIteration,
        iterations_finished: this.iterationsFinished(),
        ...status,
      },
      w,
    );
    this.config.onBudget?.(status);
  }

  /** Stop the project's RunPod pods that run no command (a job may still be finishing on one) */
  private async stopFreePods(): Promise<void> {
    const stopped = await stopIdlePods(this.config.projectPath);
    if (stopped.length === 0) return;
    this.config.onOutput?.({
      type: "text",
      content: `Stopped RunPod pods: ${stopped.join(", ")}`,
    });
  }

  /** Write report.md; a failure is logged as report_failed and never stops the run from ending */
  private async writeRunReport(endReason: ReportEndReason): Promise<void> {
    this.reported = true;
    try {
      await writeReport({
        projectPath: this.config.projectPath,
        runId: this.budgetRunId,
        endReason,
        agents: this.agents.agents,
        ablation: endReason === "run_complete" ? this.ablation : undefined,
      });
    } catch (error) {
      await this.logCompletion({
        type: "report_failed",
        run_id: this.budgetRunId.slice(0, 100),
        reason: errorText(error),
      });
    }
  }

  /** Load the caps and the spend this run already recorded, and start its clock */
  private async startBudget(caps: BudgetCaps): Promise<void> {
    const projectPath = this.config.projectPath;
    this.budgetCaps = caps;
    this.budgetRunId = (await readRunId(projectPath)) ?? crypto.randomUUID();
    await writeRunId(projectPath, this.budgetRunId);
    const logFile = Bun.file(`${projectPath}/.ml-ralph/log.jsonl`);
    this.budgetBase = priorBudget(
      (await logFile.exists()) ? await logFile.text() : "",
      this.budgetRunId,
    );
    this.budgetStartedAt = Date.now();
    this.budgetUsd = 0;
    await this.refreshGpuHours();
    // Critiques before this start are already in the totals the log recorded
    this.critiqueLinesCounted = readCritiqueCosts(projectPath).lines;
    this.config.onBudget?.(this.budgetNow());
  }

  /** Count critique sessions `job start` ran since the last look: the agent's claude result never includes them */
  private absorbCritiqueCosts(): void {
    const seen = readCritiqueCosts(
      this.config.projectPath,
      this.critiqueLinesCounted,
    );
    this.critiqueLinesCounted = Math.max(this.critiqueLinesCounted, seen.lines);
    this.budgetUsd += seen.usd;
  }

  /**
   * Iterations of the whole run whose session has ended, including earlier
   * starts. A budget_status logged during an iteration is written after its
   * session ended, so the current one counts.
   */
  private iterationsFinished(): number {
    return this.budgetBase.iterations_finished + this.currentIteration;
  }

  /** Spend and elapsed time of the whole run, including what earlier starts recorded */
  private budgetNow(): BudgetStatus {
    return budgetStatus(
      this.budgetCaps,
      this.budgetBase.usd_spent + this.budgetUsd,
      this.budgetBase.elapsed_minutes +
        (Date.now() - this.budgetStartedAt) / 60_000,
      this.budgetGpuHours,
    );
  }

  /** Recompute GPU-hours from the job ledger (a no-op without max_gpu_hours) */
  private async refreshGpuHours(): Promise<void> {
    if (this.budgetCaps.max_gpu_hours === undefined) return;
    this.budgetGpuHours = await readGpuHours(
      this.config.projectPath,
      this.budgetRunId,
    ).catch(() => this.budgetGpuHours);
  }

  /** The GPU cap was reached: SIGTERM every job the agent started (then SIGKILL after the grace period) */
  private async stopAllJobs(): Promise<void> {
    const jobs = await readActiveJobs(this.config.projectPath).catch(() => []);
    const docker = this.config.dockerBin ?? "docker";
    await Promise.all(
      jobs.map((job) =>
        stopJob(this.config.projectPath, job, {
          removeContainer: (name) => removeContainer(docker, name),
        }).catch(() => {
          // best effort: one job that will not stop must not keep the others running
        }),
      ),
    );
  }

  /** After an iteration: log the running totals, and a warning when claude reported no cost */
  private async recordBudget(w: WorkerCtx): Promise<void> {
    const reported = w.iterationCost !== null;
    w.iterationCost = null;
    this.absorbCritiqueCosts();
    await this.refreshGpuHours();
    if (!reported) {
      await this.appendLogEvent(
        {
          type: "budget_warning",
          run_id: this.budgetRunId,
          iteration: this.currentIteration,
          reason: noCostReason(w.agent),
        },
        w,
      );
    }
    await this.publishBudget(w);
  }

  /** The verifier is a claude session the runner spawns: its cost counts against max_usd */
  private async addVerifierCost(costUsd: number, w: WorkerCtx): Promise<void> {
    this.budgetUsd += costUsd;
    await this.publishBudget(w);
  }

  /** A cap was reached: log it and end the run. The claude session, if still alive, is already killed */
  /**
   * At the first iteration: name any promotion records and verifier output
   * left in the project from before the records store (ignored, never
   * migrated: the agent could have forged them or read the checks), then
   * record the baseline commit in the store once.
   */
  private async recordRunBaseline(): Promise<void> {
    const ignored = await takeIgnoredLegacyRecords(this.config.projectPath);
    if (ignored.length > 0) {
      await this.appendLogEvent({ type: "records_ignored", files: ignored });
    }
    const verifier = await takeIgnoredLegacyVerifier(this.config.projectPath);
    if (verifier) {
      await this.appendLogEvent({
        type: "verifier_records_ignored",
        ...verifier,
      });
    }
    await recordBaselineRef(
      this.config.projectPath,
      this.config.promotionDeps?.gitHead,
    );
  }

  private async endForBudget(cap: BudgetExhaustion): Promise<void> {
    // The usage that reached the cap stays in the event; stopping jobs only ends accrual
    if (cap === "gpu_hours") await this.stopAllJobs();
    await this.appendLogEvent({
      type: "budget_exhausted",
      run_id: this.budgetRunId,
      iteration: this.currentIteration,
      cap,
      ...this.budgetNow(),
    });
    await this.endRun("budget_exhausted");
  }

  /** Stop the claude process because a cap was reached; the iteration is not judged */
  private stopForBudget(cap: BudgetExhaustion): void {
    if (this.budgetStop) return;
    this.budgetStop = cap;
    if (cap === "gpu_hours") void this.stopAllJobs();
    this.killAllAgents();
  }

  /** SIGKILL every worker's claude process group */
  private killAllAgents(): void {
    for (const w of this.workers) {
      if (w.process) this.killAgent(w, w.process, "SIGKILL");
    }
  }

  /** The tool call that named the holdout in this run, if any (a method so TS does not narrow the field across awaits) */
  private holdoutAccessed(): {
    toolName: string;
    worker: WorkerCtx;
    store?: RunnerStore;
  } | null {
    return this.holdoutAccess;
  }

  /** End the run for the guard's hit: a store names records_access, otherwise holdout_access */
  private async endForGuardAccess(access: {
    toolName: string;
    worker: WorkerCtx;
    store?: RunnerStore;
  }): Promise<void> {
    if (access.store) {
      await this.endForRecordsAccess(
        access.toolName,
        access.store,
        access.worker,
      );
    } else {
      await this.endForHoldoutAccess(access.toolName, access.worker);
    }
  }

  /**
   * The agent's tool call named the sealed holdout path and its claude process
   * was killed: record which tool did it (never the call itself, so the path
   * stays out of log.jsonl) and end the run. No candidate is judged.
   */
  private async endForHoldoutAccess(
    toolName: string,
    w: WorkerCtx,
  ): Promise<void> {
    await this.appendLogEvent(
      {
        type: "holdout_access",
        tool: toolName,
        iteration: this.currentIteration,
      },
      w,
    );
    await this.endRun("holdout_access");
  }

  /**
   * The agent's tool call named one of the runner's stores (records, locks or
   * runs) and its claude process was killed: record the tool and the store
   * (never the path or the call) and end the run. No candidate is judged.
   */
  private async endForRecordsAccess(
    toolName: string,
    store: RunnerStore,
    w: WorkerCtx,
  ): Promise<void> {
    await this.appendLogEvent(
      {
        type: "records_access",
        tool: toolName,
        store,
        iteration: this.currentIteration,
      },
      w,
    );
    await this.endRun("records_access");
  }

  /**
   * Act on the agent's output: a <candidate_complete> goes to the promotion
   * gate and its decision is queued for the next prompt. <project_complete> is
   * ignored; the agent cannot end a run. Returns true when a promotion passed
   * the completion gate and the run is over.
   */
  private async judgeIteration(
    w: WorkerCtx,
    result: string,
    iterationStartedAt: string,
  ): Promise<boolean> {
    let completed = false;
    const candidate = parseCandidateComplete(result);
    if (candidate && this.pinnedHashes) {
      const decision = await judgeCandidate(
        {
          projectPath: this.config.projectPath,
          claimedEvalId: candidate.evalId,
          iterationStartedAt,
          lockedFiles: this.pinnedHashes,
          onInvalidEvent: this.reportInvalidEvent,
          // The candidate is the commit at the worker's HEAD, and only its own evals count
          gitPath: w.dir,
          ...(w.tagged ? { worker: w.id } : {}),
        },
        { ...this.config.promotionDeps, verify: this.verify },
      );
      w.feedback.push(decision.feedback);
      if (decision.costUsd) await this.addVerifierCost(decision.costUsd, w);
      if (
        decision.promoted &&
        meetsSuccess(decision.promoted.contract, decision.promoted.searchScore)
      ) {
        completed = await this.checkCompletion(w, decision.promoted);
      }
    }
    if (candidate && !this.pinnedHashes) {
      await this.appendLogEvent(
        {
          type: "candidate_rejected",
          reason: "eval_not_locked",
          ...(candidate.evalId
            ? { eval_id: candidate.evalId.slice(0, 100) }
            : {}),
        },
        w,
      );
      w.feedback.push(
        "Runner decision on your candidate: rejected - eval_not_locked: the eval contract is not locked yet, so no eval can score a candidate. Get the contract locked, then run `ml-ralph eval` and hand the candidate in again.",
      );
    }
    if (!completed && result.includes("<project_complete>")) {
      w.feedback.push(
        'The runner ignores <project_complete>: only the runner ends a run. Hand in a candidate with <candidate_complete eval_id="..."> instead.',
      );
    }
    return completed;
  }

  /**
   * The completion gate, run after a promotion that meets the success criteria
   * on the search split: the independent verifier first, then the sealed
   * holdout, scored at most once per eval_id. The run ends only when the
   * verifier approves, the holdout meets the success criteria and the
   * search-holdout gap is within the contract threshold. A failed check is
   * logged and queued as a verdict plus one line (no scores) for the next
   * prompt; a check that could not run is only logged and shown. Never throws.
   */
  private async checkCompletion(
    w: WorkerCtx,
    p: PromotedCandidate,
  ): Promise<boolean> {
    const evalId = p.evalId;
    const blocked = async (reason: CompletionBlockedReason, error: string) => {
      await this.logCompletion(
        {
          type: "completion_blocked",
          eval_id: evalId,
          reason,
          error,
        },
        w,
      );
      this.config.onOutput?.({
        type: "text",
        content: `Completion blocked for ${evalId}: ${reason} (${error})`,
      });
      return false;
    };
    const rejected = async (
      reason: "verifier_rejected" | "holdout_failed" | "overfitting_gap",
      detail: string,
      verifierId?: string,
    ) => {
      await this.logCompletion(
        {
          type: "completion_rejected",
          eval_id: evalId,
          reason,
          detail,
          ...(verifierId ? { verifier_id: verifierId } : {}),
        },
        w,
      );
      w.feedback.push(
        `Runner completion check on ${JSON.stringify(evalId)}: rejected (${reason}) - ${detail}`,
      );
      this.config.onOutput?.({
        type: "text",
        content: `Completion rejected for ${evalId}: ${reason}`,
      });
      return false;
    };

    try {
      if (this.holdoutScored.has(evalId)) {
        return await blocked(
          "holdout_already_scored",
          "the holdout was already scored for this eval_id",
        );
      }

      // Cheapest check first: no verifier session when there is no holdout to score
      const readPath =
        this.config.completionDeps?.readHoldoutPath ?? readHoldoutPath;
      const holdoutPath = await readPath(this.config.projectPath);
      if (!holdoutPath.ok) {
        return await blocked(
          holdoutPath.notConfigured
            ? "holdout_not_configured"
            : "holdout_unavailable",
          oneLine(holdoutPath.error),
        );
      }

      let verdict: Awaited<ReturnType<typeof verifyCandidate>>;
      try {
        verdict = await this.verify({
          projectPath: this.config.projectPath,
          hypothesis: p.hypothesis,
          candidateRef: p.candidateRef,
          baselineRef: p.baselineRef,
          onInvalidEvent: this.reportInvalidEvent,
          ...(w.tagged ? { worker: w.id } : {}),
        });
      } catch (error) {
        return await blocked("verifier_error", errorText(error));
      }
      if (verdict.costUsd) await this.addVerifierCost(verdict.costUsd, w);
      if (verdict.reason === "verifier_error") {
        return await blocked(
          "verifier_error",
          oneLine(verdict.error ?? "the verifier failed"),
        );
      }
      if (verdict.verdict !== "approve") {
        return await rejected(
          "verifier_rejected",
          `the independent verifier rejected the candidate (${verdict.reason})`,
          verdict.id,
        );
      }

      this.holdoutScored.add(evalId);
      let holdout: HoldoutResult;
      try {
        holdout = await (
          this.config.completionDeps?.scoreHoldout ??
          ((id: string) => this.scoreHoldout(id, w))
        )(evalId);
      } catch (error) {
        return await blocked("holdout_error", errorText(error));
      }
      if (!holdout.ok) {
        return await blocked(
          holdout.notConfigured ? "holdout_not_configured" : "holdout_error",
          oneLine(holdout.error),
        );
      }
      if (!meetsSuccess(p.contract, holdout.holdoutScore)) {
        return await rejected(
          "holdout_failed",
          "the candidate does not meet the success criteria on the sealed holdout",
          verdict.id,
        );
      }
      if (holdout.blocked) {
        return await rejected(
          "overfitting_gap",
          "the gap between the search and holdout scores exceeds the contract threshold",
          verdict.id,
        );
      }

      await this.logCompletion(
        {
          type: "run_complete",
          eval_id: evalId,
          search_score: holdout.searchScore,
          holdout_score: holdout.holdoutScore,
          verifier_verdict: "approve",
          verifier_id: verdict.id,
        },
        w,
      );
      return true;
    } catch (error) {
      return await blocked("completion_error", errorText(error));
    }
  }

  /** The independent verifier, on the run's agents */
  private verify = (options: VerifyCandidateOptions) =>
    (this.config.promotionDeps?.verify ?? verifyCandidate)({
      ...options,
      agents: this.agents.order(),
    });

  private async logCompletion(
    event: Record<string, unknown>,
    w?: WorkerCtx,
  ): Promise<void> {
    try {
      await this.appendLogEvent(event, w);
    } catch {
      // The decision stands even if the log line could not be written
    }
  }

  /**
   * The prompt for the next iteration: instructions, the distilled
   * conclusions plus the last N log events (flat in log length), the budget
   * left, and the runner's pending feedback and hints.
   */
  async buildPrompt(
    w: WorkerCtx | undefined = this.workers[0],
  ): Promise<string> {
    return (
      BASE_PROMPT +
      this.workerPrompt(w) +
      (await buildContextPrompt(
        this.config.projectPath,
        this.mergedConclusions ?? undefined,
      )) +
      // The prompt is built as this iteration starts, so it is not finished yet
      budgetPrompt(
        this.budgetNow(),
        Math.max(0, this.iterationsFinished() - 1),
      ) +
      this.consumeFeedback(w) +
      (this.consumeHints(w) ?? "")
    );
  }

  /** With two workers: which one this is, and which conclusions are its own to edit */
  private workerPrompt(w: WorkerCtx | undefined): string {
    if (!w?.tagged) return "";
    return `

You are worker ${w.id} of ${this.workers.length}. Your working directory is your own git worktree: commit your candidates there. The other worker runs in parallel in its own worktree on the same project, and both of you share the run budget and log.jsonl.
The conclusions below merge both workers' conclusions.md, each under a [worker N] tag. Your .ml-ralph/conclusions.md holds only your own claims: edit that file (with a conclusions_changed event, within 300 words), and treat the other worker's claims as read-only.`;
  }

  /** Restore conclusions.md and tell the next prompt why when the iteration's edit broke the rules */
  private async enforceConclusions(
    w: WorkerCtx,
    before: string,
    logLinesBefore: number,
  ): Promise<void> {
    const rejection = await enforceConclusions(
      w.dir,
      before,
      logLinesBefore,
      w.tagged ? w.id : undefined,
    );
    if (!rejection) return;
    await this.appendLogEvent(
      {
        type: "conclusions_rejected",
        reason: rejection.reason,
        detail: rejection.detail,
        words: rejection.words,
      },
      w,
    );
    w.feedback.push(
      `Your last change to conclusions.md was rejected and the previous version restored: ${rejection.detail}. Edit it again only with a conclusions_changed event.`,
    );
  }

  /**
   * Stop a training job on the user's behalf: signal it, drop its entry,
   * log `job_stopped` and tell the agent's next prompt.
   */
  async stopJob(job: TrainingJob): Promise<StopJobResult> {
    const result = await stopJob(this.config.projectPath, job, {
      removeContainer: (name) =>
        removeContainer(this.config.dockerBin ?? "docker", name),
    });
    await this.appendLogEvent({
      type: "job_stopped",
      job_id: job.id,
      pid: job.pid,
      command: job.command,
      outcome: result.outcome,
      message: result.message,
    });
    this.pendingJobNotes.push(
      result.outcome === "stopped"
        ? `The user stopped training job ${job.id} (\`${job.command}\`). Do not restart it unless the plan changes.`
        : `The user tried to stop training job ${job.id} (\`${job.command}\`): ${result.message}. It is no longer tracked.`,
    );
    return result;
  }

  private consumeFeedback(w: WorkerCtx | undefined): string {
    const feedback = [...(w?.feedback ?? []), ...this.pendingJobNotes];
    if (w) w.feedback = [];
    this.pendingJobNotes = [];
    return feedback.map((line) => `\n\n${line}`).join("");
  }

  /**
   * Re-hash the locked eval files before an iteration. On a mismatch, log
   * `locked_eval_changed`, then pause until the user re-locks (then log
   * `contract_relocked` and continue) or stops the run.
   * Returns false when the run must end.
   *
   * The hashes are pinned in memory from the first lock seen in this run, so an
   * agent that edits an eval file and rewrites lock.json to match still pauses.
   */
  private async verifyContract(): Promise<boolean> {
    const projectPath = this.config.projectPath;
    let relockError: string | undefined;
    let logged = false;

    while (this.running) {
      const expected = this.pinnedHashes ?? (await readLockHashes(projectPath));
      const changes = expected
        ? await findEvalChanges(projectPath, expected)
        : [];
      if (changes.length === 0) return true;
      // Once per change, before the pause: a failed re-lock loops back here
      if (!logged) {
        logged = true;
        await this.appendLogEvent({ type: "locked_eval_changed", changes });
      }

      const onContractChanged = this.config.onContractChanged;
      if (!onContractChanged) {
        this.endCause = "contract_changed";
        this.config.onError?.(
          new Error(
            `Locked eval file changed: ${describeEvalChanges(changes)}`,
          ),
        );
        return false;
      }

      const decision = await new Promise<ContractDecision | null>((resolve) => {
        this.contractDecision = resolve;
        onContractChanged(changes, relockError);
      });
      if (decision === null) return false;
      if (decision === "stop") {
        await this.endRun("contract_changed");
        return false;
      }

      const relocked = await relockEvalContract(projectPath);
      if (!relocked.ok) {
        relockError = relocked.error;
        continue;
      }
      this.pinnedHashes = relocked.lock.files;
      await this.appendLogEvent({
        type: "contract_relocked",
        changes,
        files: relocked.lock.files,
      });
      return true;
    }
    return false;
  }

  /**
   * Answer the pause raised by onContractChanged. Returns false when the run
   * is not waiting for a decision.
   */
  resolveContractChange(decision: ContractDecision): boolean {
    return this.settleContractDecision(decision);
  }

  private settleContractDecision(decision: ContractDecision | null): boolean {
    const resolve = this.contractDecision;
    if (!resolve) return false;
    this.contractDecision = null;
    resolve(decision);
    return true;
  }

  /**
   * Check if the runner is currently running
   */
  isRunning(): boolean {
    return this.running || this.settled !== null;
  }

  /**
   * Set the max iterations for the next run
   */
  setMaxIterations(maxIterations: number): void {
    this.config.maxIterations = maxIterations;
  }

  /** Queue a hint: every worker gets it in its next prompt */
  addHint(hint: string): void {
    this.hints.add(hint);
  }

  /** Hints some live worker has yet to get */
  getPendingHintsCount(): number {
    return this.hints.pending(this.aliveIds());
  }

  private aliveIds(): number[] {
    return this.workers.filter((w) => w.alive).map((w) => w.id);
  }

  /** This worker's hints it has not had yet, formatted for its prompt */
  private consumeHints(w: WorkerCtx | undefined): string | null {
    const hints = w ? this.hints.take(w.id, this.aliveIds()) : [];
    if (hints.length > 0) this.idle.hint();
    return formatHints(hints);
  }

  /**
   * Get current iteration number
   */
  getCurrentIteration(): number {
    return this.currentIteration;
  }

  /**
   * Append a log event to .ml-ralph/log.jsonl
   */
  private async appendLogEvent(
    event: Record<string, unknown>,
    w?: WorkerCtx,
  ): Promise<void> {
    await appendValidatedEvent(
      this.config.projectPath,
      { ...workerTag(w), ...event },
      this.reportInvalidEvent,
    );
  }

  /** Show an invalid runner event as an error line in the TUI (it is already on stderr) */
  private reportInvalidEvent = (invalid: { message: string }): void => {
    process.stderr.write(`${invalid.message}\n`);
    this.config.onOutput?.({
      type: "error",
      content: invalid.message,
      isError: true,
    });
  };

  /** The single-session worker, which start() sets up before any iteration runs */
  private firstWorker(): WorkerCtx {
    const worker = this.workers[0];
    if (!worker) throw new Error("No worker: start() sets one up first");
    return worker;
  }

  /**
   * Run a single iteration
   */
  protected async runIteration(
    prompt: string,
    w: WorkerCtx = this.firstWorker(),
  ): Promise<string> {
    // Each worker has its own experiment cap: its slots are keyed by iteration and worker
    const iterationId = w.tagged
      ? `${this.currentIteration}-w${w.id}`
      : String(this.currentIteration);
    w.usageLimit = null;
    w.failure = null;
    // Inject an initial log event so the TUI shows something immediately
    await resetExperimentCount(this.config.projectPath, iterationId);
    await this.appendLogEvent(
      {
        type: "phase",
        phase: this.currentIteration === 1 ? "UNDERSTAND" : "EXECUTE",
        summary: `Iteration ${this.currentIteration} starting...`,
      },
      w,
    );

    const { cmd, stdin } = agentProcess(w.agent, prompt);

    // The agent's environment never carries the holdout path, even if the user exported it
    const { [HOLDOUT_PATH_ENV]: _holdout, ...agentEnv } = process.env;
    const iterationEnv: Record<string, string> = {
      [ITERATION_ENV]: iterationId,
      [AGENTS_ENV]: this.agents.order().join(","),
      // Tags the events the agent's `ml-ralph log`, `eval` and `job` calls write
      ...(w.tagged ? { [WORKER_ENV]: String(w.id) } : {}),
      ...w.env,
      // Pinned at start, so editing config.json mid-run cannot loosen the cap
      ...(this.budgetCaps.max_experiments_per_iteration !== undefined
        ? {
            [MAX_EXPERIMENTS_ENV]: String(
              this.budgetCaps.max_experiments_per_iteration,
            ),
          }
        : {}),
    };

    let spawnCmd = cmd;
    let spawnEnv: Record<string, string | undefined> = {
      ...agentEnv,
      ...iterationEnv,
      // `ml-ralph` in RALPH.md is this runner's own CLI
      PATH: pathWithBin(await agentBinDir(), agentEnv.PATH),
    };
    let forwarder: { stop: () => void } | null = null;
    let container: string | null = null;
    const docker = this.config.dockerBin ?? "docker";
    if (this.sandbox === "docker") {
      // Mounted at the same path inside, so cwd values in forwarded requests are host paths too
      const projectPath = await sandboxProjectPath(this.config.projectPath);
      container = containerName();
      forwarder = await startForwarder({
        projectPath,
        env: iterationEnv,
        wrap: commandWrapper(docker, projectPath),
      });
      spawnCmd = [
        docker,
        ...containerArgs(
          {
            projectPath,
            name: container,
            env: {
              ...iterationEnv,
              ...gitIdentityEnv(),
              [SANDBOX_DIR_ENV]: join(projectPath, FORWARD_DIR),
            },
            // A worker runs in its worktree, which the project mount contains
            ...(w.dir !== this.config.projectPath ? { cwd: w.dir } : {}),
            uid: process.getuid?.(),
            gid: process.getgid?.(),
          },
          cmd,
        ),
      ];
      spawnEnv = agentEnv;
      w.container = container;
    }

    // Own process group, so stop() and the holdout guard also reach what claude's tools started
    let proc: Subprocess;
    try {
      proc = Bun.spawn(spawnCmd, {
        cwd: w.dir,
        detached: true,
        stdin: stdin === null ? "ignore" : new Blob([stdin]),
        stdout: "pipe",
        stderr: "pipe",
        env: spawnEnv,
      });
    } catch (error) {
      forwarder?.stop();
      w.container = null;
      throw error;
    }
    w.process = proc;

    // claude is no longer in the TUI's process group, so a normal exit must reap it
    const killOnExit = () => this.killAgent(w, proc, "SIGKILL");
    process.on("exit", killOnExit);

    // Wall-clock is enforced by a timer so a long iteration cannot overshoot the cap
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wallClock = this.budgetCaps.max_wall_clock_minutes;
    if (wallClock !== undefined) {
      const leftMs = (wallClock - this.budgetNow().elapsed_minutes) * 60_000;
      timer = setTimeout(
        () => this.stopForBudget("wall_clock"),
        Math.min(Math.max(0, leftMs), MAX_TIMER_MS),
      );
    }
    const ticker = setInterval(async () => {
      this.absorbCritiqueCosts();
      await this.refreshGpuHours();
      const status = this.budgetNow();
      this.config.onBudget?.(status);
      const hit = exhaustedCap(status);
      if (hit === "usd" || hit === "gpu_hours") this.stopForBudget(hit);
    }, BUDGET_TICK_MS);
    try {
      return await this.readIteration(proc, w);
    } finally {
      clearTimeout(timer);
      clearInterval(ticker);
      process.off("exit", killOnExit);
      forwarder?.stop();
      // --rm removes a container that exited; this one may have been killed from outside
      if (container) removeContainer(docker, container);
      w.container = null;
      w.process = null;
    }
  }

  /** Kill claude's process group; in sandbox mode also remove the container, which outlives a killed `docker run` */
  private killAgent(
    w: WorkerCtx,
    proc: Subprocess,
    signal: "SIGTERM" | "SIGKILL",
  ): void {
    killTree(proc, signal);
    if (w.container) {
      removeContainer(this.config.dockerBin ?? "docker", w.container);
    }
  }

  /**
   * Read claude's stdout until it ends (or the holdout guard fired) and return
   * the text of its result events; a non-zero exit is an error unless the guard killed it
   */
  private async readIteration(proc: Subprocess, w: WorkerCtx): Promise<string> {
    let fullResult = "";
    const stdout = proc.stdout;
    if (!stdout || typeof stdout === "number") {
      throw new Error("Failed to capture stdout from claude process");
    }
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";

        for (const line of lines) {
          fullResult = this.processLine(line, fullResult, w);
          if (this.holdoutAccess || this.budgetStop) break;
        }
        if (this.holdoutAccess || this.budgetStop) {
          await reader.cancel().catch(() => {
            // the stream may already be closed
          });
          break;
        }
      }

      // Process remaining buffer
      if (!this.holdoutAccess && !this.budgetStop) {
        fullResult = this.processLine(buffer, fullResult, w);
      }
    } finally {
      reader.releaseLock();
    }

    const exitCode = await proc.exited;

    if (exitCode !== 0 && !this.holdoutAccess && !this.budgetStop) {
      // Read stderr for error details
      let stderrText = "";
      try {
        const stderr = proc.stderr;
        if (stderr && typeof stderr !== "number") {
          stderrText = await new Response(stderr).text();
        }
      } catch {
        // Ignore stderr read errors
      }
      throw exitError(
        {
          agent: w.agent,
          exitCode,
          stderr: stderrText,
          failure: w.failure,
          usageLimit: w.usageLimit,
        },
        this.config.usageLimitResetAt,
      );
    }

    return fullResult;
  }

  /**
   * Parse one stdout line, emit its events and return the running result text
   */
  protected processLine(
    line: string,
    fullResult: string,
    w: WorkerCtx = this.firstWorker(),
  ): string {
    const parsed = parseStreamLine(
      line,
      w.lastToolCall,
      this.holdoutNeedles,
      this.storeNeedles,
    );
    w.lastToolCall = parsed.lastToolCall;
    if (parsed.failure) w.failure = parsed.failure;
    for (const output of parsed.outputs) {
      this.config.onOutput?.(w.tagged ? { ...output, worker: w.id } : output);
      if (output.type === "text" && isUsageLimit(String(output.content))) {
        w.usageLimit = String(output.content);
      }
    }
    if (parsed.result && isUsageLimit(parsed.result)) {
      w.usageLimit = parsed.result;
    }
    // The holdout wins when one call names both
    const access = parsed.holdoutAccess ?? parsed.recordsAccess;
    if (access && !this.holdoutAccess) {
      this.holdoutAccess = { ...access, worker: w };
      // One worker named the holdout or a store: the run ends, so neither session may go on
      this.killAllAgents();
    }
    if (parsed.costUsd !== undefined) {
      // total_cost_usd is the session's running total: a session that goes on after a background task finishes reports it again
      this.budgetUsd += Math.max(0, parsed.costUsd - (w.iterationCost ?? 0));
      w.iterationCost = Math.max(parsed.costUsd, w.iterationCost ?? 0);
      const status = this.budgetNow();
      this.config.onBudget?.(status);
      const cap = exhaustedCap(status);
      if (cap === "usd") this.stopForBudget(cap);
    }
    return joinResults(fullResult, parsed.result);
  }
}

/**
 * The session's result text so far, with a new result event's text added. A
 * session whose agent left a background task running emits one result per
 * turn: a <candidate_complete> in an earlier turn must survive the later ones.
 */
function joinResults(sofar: string, next: string | undefined): string {
  if (!next) return sofar;
  return sofar ? `${sofar}\n\n${next}` : next;
}

/**
 * Create a new runner instance
 */
export function createRunner(config: RunnerConfig): RalphRunner {
  return new RalphRunner(config);
}

export const __testing = { parseStreamEvent, parseStreamLine };
