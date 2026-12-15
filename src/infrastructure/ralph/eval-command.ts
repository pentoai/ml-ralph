/**
 * `ml-ralph eval <path>` - the runner scores a candidate with the locked evaluate.py
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import {
  type EvalContract,
  validateEvalContract,
} from "../../domain/validation/index.ts";
import { BACKGROUND_RESULT_ENV } from "./background-env.ts";
import { claimExperiment, experimentCapFor, readBudgetCaps } from "./budget.ts";
import { CACHE_DIR_ENV, localCacheDir } from "./cache-dir.ts";
import { hashCandidate } from "./candidate-hash.ts";
import {
  describeEvalChanges,
  type EvalLock,
  findEvalChanges,
  readEvalLock,
  readLockHashes,
  sha256,
} from "./eval-lock.ts";
import {
  type EvalMetrics,
  type EvalSeedScore,
  writeEvalMetrics,
  writeEvalRecord,
} from "./eval-metrics.ts";
import { evalCommit } from "./git.ts";
import { readStoredLock } from "./lock-store.ts";
import {
  appendValidatedEvent,
  locateProject,
  stampEvent,
} from "./log-command.ts";
import {
  describePodUsage,
  type PodUsage,
  REMOTE_START_LINE,
  splitPodUsage,
} from "./runpod/usage.ts";
import { executorWrapper } from "./runpod/wrapper.ts";
import type { CommandWrapper } from "./sandbox.ts";
import { withSnapshot } from "./snapshot.ts";
import type { EvalEvent } from "./templates.ts";

/** Per-seed timeout when the contract does not set eval_timeout_seconds */
export const DEFAULT_EVAL_TIMEOUT_SECONDS = 3600;
const EVAL_DIR = ".ml-ralph/eval";
/** Tells evaluate.py where its original directory is, since it runs from a copy */
const EVAL_DIR_ENV = "ML_RALPH_EVAL_DIR";
/** Where the evaluator finds the sealed holdout; set for holdout runs only */
export const HOLDOUT_PATH_ENV = "ML_RALPH_HOLDOUT_PATH";
const MAX_STDERR_CHARS = 300;

export interface EvalCommandResult {
  /** Process exit code: 0 only when every seed produced a score */
  code: number;
  stdout: string;
  stderr: string;
  /** The metrics.json written, when the evaluation ran */
  metrics?: EvalMetrics;
}

export interface EvalCommandOptions {
  /** Directory to start looking for .ml-ralph/ from (default: cwd) */
  cwd?: string;
  /** Python executable (default: python, or python3 when there is no python) */
  python?: string;
  /** Environment that carries the iteration and experiment-cap variables (default: process.env) */
  env?: Record<string, string | undefined>;
  /** Sandbox mode: run evaluate.py in a container with the agent's mounts instead of on the host */
  wrap?: CommandWrapper;
  /** In the background: told when each seed starts and how it scored (default: stderr, the task's log) */
  progress?: (line: string) => void;
}

const USAGE = `Usage: ml-ralph eval [--background] <path>

Runs the locked .ml-ralph/eval/evaluate.py once per contract seed on the
search split, prints the scores and records them (with the HEAD commit) in the
runner's records outside the project, where nothing in the project can change them.
Commit your changes first: with uncommitted tracked changes it scores nothing.

--background returns at once and scores the committed candidate from a
snapshot of that commit; the runner hands you the result in your next
iteration, which starts when the eval ends.`;

const fail = (stderr: string, code = 1): EvalCommandResult => ({
  code,
  stdout: "",
  stderr: `${stderr}\n`,
});

/**
 * Why a seed failed, as a fixed code: all a failed holdout seed reports, so
 * nothing the candidate printed reaches the agent, the log or a record
 */
type SeedFailureCode =
  | "timeout"
  | "nonzero_exit"
  | "no_score_line"
  | "invalid_score";

type SeedRun =
  | { ok: true; score: number; seconds: number; pod?: PodUsage }
  | { ok: false; code: SeedFailureCode; reason: string };

/** Signal the child's whole process group (it must be spawned `detached`) so what it started dies too */
export function killTree(
  proc: { pid: number; kill: (signal: "SIGTERM" | "SIGKILL") => void },
  signal: "SIGTERM" | "SIGKILL" = "SIGKILL",
) {
  try {
    process.kill(-proc.pid, signal);
  } catch {
    proc.kill(signal);
  }
}

/** Parse the last non-empty stdout line as a JSON object whose `score` is a single finite number */
function parseScore(
  stdout: string,
):
  | { ok: true; score: number }
  | { ok: false; code: "no_score_line" | "invalid_score" } {
  const lastLine = stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .pop();
  if (!lastLine) return { ok: false, code: "no_score_line" };
  try {
    const score = (JSON.parse(lastLine) as { score?: unknown } | null)?.score;
    return typeof score === "number" && Number.isFinite(score)
      ? { ok: true, score }
      : { ok: false, code: "invalid_score" };
  } catch {
    return { ok: false, code: "invalid_score" };
  }
}

/** Replace every occurrence of each secret with `<holdout>` */
export function redactSecrets(text: string, secrets: string[]): string {
  let out = text;
  for (const secret of [...new Set(secrets)]
    .filter(Boolean)
    .sort((a, b) => b.length - a.length)) {
    out = out.split(secret).join("<holdout>");
  }
  return out;
}

/** All of a stream's text; `onStart` runs once when remote-exec says the command is starting */
async function readStderr(
  stream: unknown,
  onStart: () => void,
): Promise<string> {
  let text = "";
  let started = false;
  try {
    const decoder = new TextDecoder();
    for await (const chunk of stream as ReadableStream<Uint8Array>) {
      text += decoder.decode(chunk, { stream: true });
      if (!started && text.includes(REMOTE_START_LINE)) {
        started = true;
        onStart();
      }
    }
  } catch {
    // A stream that breaks still returns what it carried
  }
  return text;
}

/**
 * One evaluator run; `remote`: on a pod, whose start line starts the timeout.
 * `interruptible`: SIGINT stops it like SIGTERM does (exit 130). Exported for its tests
 */
export async function runSeed(
  argv: string[],
  cwd: string,
  env: Record<string, string | undefined>,
  seed: number,
  timeoutSeconds: number,
  redact: string[],
  removeContainer?: () => void,
  remote = false,
  interruptible = false,
): Promise<SeedRun> {
  let proc: ReturnType<typeof Bun.spawn>;
  let started = Date.now();
  try {
    proc = Bun.spawn(argv, {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      code: "nonzero_exit",
      reason: `seed ${seed}: could not start (${reason})`,
    };
  }

  const stdout = new Response(proc.stdout as ReadableStream)
    .text()
    .catch(() => "");

  let timer: ReturnType<typeof setTimeout> | undefined;
  let fire: (v: "timeout") => void = () => undefined;
  const timeout = new Promise<"timeout">((res) => {
    fire = res;
  });
  const arm = () => {
    started = Date.now();
    timer = setTimeout(() => fire("timeout"), timeoutSeconds * 1000);
  };
  // On a pod the clock starts when the command does, not while it waits for a pod (the pool bounds that wait)
  if (!remote) arm();
  const stderr = readStderr(proc.stderr, remote ? arm : () => undefined).then(
    (text) =>
      // A pod's usage line is not the evaluator's output: it never ends up in a failure reason
      splitPodUsage(text.split(`${REMOTE_START_LINE}\n`).join("")),
  );
  // Stopped (a background eval when its run ends): the seed's command goes too, wherever it runs
  const onStop = (signal: NodeJS.Signals) => {
    killTree(proc, "SIGTERM");
    removeContainer?.();
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGTERM", onStop);
  if (interruptible) process.once("SIGINT", onStop);
  const outcome = await Promise.race([proc.exited, timeout]);
  process.off("SIGTERM", onStop);
  process.off("SIGINT", onStop);
  clearTimeout(timer);

  if (outcome === "timeout") {
    killTree(proc);
    removeContainer?.();
    await proc.exited;
    return {
      ok: false,
      code: "timeout",
      reason: `seed ${seed}: timed out after ${timeoutSeconds}s and was killed`,
    };
  }

  if (outcome !== 0) {
    // Redact before cutting, so a cut inside a secret cannot leave half of it behind
    const tail = redactSecrets((await stderr).text.trim(), redact).slice(
      -MAX_STDERR_CHARS,
    );
    const how =
      proc.signalCode !== null
        ? `was killed by ${proc.signalCode}`
        : `exited with code ${outcome}`;
    return {
      ok: false,
      code: "nonzero_exit",
      reason: `seed ${seed}: evaluate.py ${how}${tail ? `: ${tail}` : ""}`,
    };
  }

  const parsed = parseScore(await stdout);
  if (!parsed.ok) {
    return {
      ok: false,
      code: parsed.code,
      reason:
        parsed.code === "no_score_line"
          ? `seed ${seed}: printed nothing on stdout; the last line must be a JSON object with a numeric "score"`
          : `seed ${seed}: last stdout line is not a JSON object with a finite numeric "score"`,
    };
  }
  const { score } = parsed;
  const [pod] = (await stderr).usage;
  return {
    ok: true,
    score,
    seconds: Math.round((Date.now() - started) / 1000),
    ...(pod ? { pod } : {}),
  };
}

/** One line per seed with its time, and how busy its pod was; empty when no seed was timed */
function seedTimes(scores: EvalSeedScore[]): string {
  return scores
    .filter((s) => s.seconds !== undefined)
    .map(
      (s) =>
        `seed ${s.seed} time: ${s.pod ? describePodUsage(s.pod) : `${((s.seconds ?? 0) / 60).toFixed(1)} min`}\n`,
    )
    .join("");
}

export function summarize(scores: number[]): { mean: number; std: number } {
  const mean = scores.reduce((a, b) => a + b, 0) / scores.length;
  const std =
    scores.length > 1
      ? Math.sqrt(
          scores.reduce((a, b) => a + (b - mean) ** 2, 0) / (scores.length - 1),
        )
      : 0;
  return { mean, std };
}

/** The locked evaluator, read once and checked against lock.json */
export type LockedEval =
  | {
      ok: true;
      lock: EvalLock;
      evaluateBytes: Uint8Array;
      contract: EvalContract;
    }
  | { ok: false; error: string };

/**
 * Read lock.json, then evaluate.py and contract.json once each, and check those
 * bytes against the lock hashes, so nothing can be swapped in between the check
 * and the run. The contract is parsed from the checked bytes.
 */
export async function readLockedEval(projectDir: string): Promise<LockedEval> {
  const hashes = await readLockHashes(projectDir);
  const lockedAt =
    (await readStoredLock(projectDir))?.locked_at ??
    (await readEvalLock(projectDir))?.locked_at;
  if (!hashes || !lockedAt) {
    return {
      ok: false,
      error:
        "No valid eval lock (.ml-ralph/eval/lock.json): the runner creates it when the PRD is approved.",
    };
  }
  const changes = await findEvalChanges(projectDir, hashes);
  if (changes.length > 0) {
    return {
      ok: false,
      error: `Locked eval files changed since the lock (${describeEvalChanges(changes)}).`,
    };
  }

  const readLocked = async (name: "evaluate.py" | "contract.json") => {
    try {
      const bytes = new Uint8Array(
        await Bun.file(join(projectDir, EVAL_DIR, name)).arrayBuffer(),
      );
      return sha256(bytes) === hashes[name] ? bytes : null;
    } catch {
      return null;
    }
  };
  const [evaluateBytes, contractBytes] = await Promise.all([
    readLocked("evaluate.py"),
    readLocked("contract.json"),
  ]);
  if (!evaluateBytes || !contractBytes) {
    return {
      ok: false,
      error: "Locked eval files changed while the eval was starting.",
    };
  }

  let contract: ReturnType<typeof validateEvalContract>;
  try {
    contract = validateEvalContract(
      JSON.parse(new TextDecoder().decode(contractBytes)),
    );
  } catch {
    return { ok: false, error: "contract.json could not be read." };
  }
  if (!contract.valid) {
    return { ok: false, error: "contract.json is invalid." };
  }
  const lock: EvalLock = { locked_at: lockedAt, files: hashes };
  return { ok: true, lock, evaluateBytes, contract: contract.contract };
}

export const defaultPython = () => (Bun.which("python") ? "python" : "python3");

export interface EvaluatorRunOptions {
  python: string;
  /** The lock-verified bytes of evaluate.py */
  evaluateBytes: Uint8Array;
  /** Holds .ml-ralph/eval/ */
  projectDir: string;
  /** Working directory of the evaluator (default: projectDir) */
  workDir?: string;
  candidatePath: string;
  split: string;
  seeds: number[];
  timeoutSeconds: number;
  /** Added to the evaluator's environment, and to nothing else */
  extraEnv?: Record<string, string>;
  /** Strings that must not appear in a failure reason (replaced with `<holdout>`); a holdout run's reason is only a code anyway */
  redact?: string[];
  /** Run each seed in a container */
  wrap?: CommandWrapper;
  /**
   * With `wrap`: the sealed holdout is being scored. It is mounted read-only
   * into a container that has the project read-only, no network and a
   * read-only root, so a candidate script cannot copy it anywhere.
   */
  sealedMounts?: string[];
  /** Told when each seed starts and how it scored */
  progress?: (line: string) => void;
  /** SIGINT stops the running seed (its process tree and container) and exits 130 */
  interruptible?: boolean;
}

/** Why the evaluator run stopped; `seed` and `code` are set when a seed failed */
export interface EvaluatorFailure {
  ok: false;
  reason: string;
  seed?: number;
  code?: SeedFailureCode;
}

/**
 * Run the verified evaluate.py bytes from a private copy, once per seed, and
 * stop at the first seed that fails. The environment never carries the holdout
 * path unless the caller passes it in extraEnv. When it does (a holdout run),
 * a failed seed's reason is only its SeedFailureCode: the evaluator's stderr,
 * where the candidate could print the holdout's contents, is discarded.
 */
export async function runEvaluatorSeeds(
  options: EvaluatorRunOptions,
): Promise<{ ok: true; scores: EvalSeedScore[] } | EvaluatorFailure> {
  // No sandbox: the project's executor decides where the evaluator runs (here, or on a RunPod pod)
  const executor = options.wrap
    ? { ok: true as const, wrap: options.wrap }
    : await executorWrapper(options.projectDir);
  if (!executor.ok) return { ok: false, reason: executor.error };
  const remote = !options.wrap && executor.wrap !== undefined;
  const holdoutPath = options.extraEnv?.[HOLDOUT_PATH_ENV];
  options = {
    ...options,
    wrap: executor.wrap,
    // A pod gets the sealed holdout copied for the run and deleted after it
    sealedMounts:
      options.sealedMounts ??
      (remote && holdoutPath ? [holdoutPath] : undefined),
  };
  const privateDir = await mkdtemp(join(tmpdir(), "ml-ralph-eval-"));
  try {
    const script = join(privateDir, "evaluate.py");
    await writeFile(script, options.evaluateBytes, { mode: 0o400 });
    const { [HOLDOUT_PATH_ENV]: _inherited, ...inherited } = process.env;
    const env = {
      ...inherited,
      [EVAL_DIR_ENV]: join(options.projectDir, EVAL_DIR),
      [CACHE_DIR_ENV]: await localCacheDir(options.projectDir),
      ...options.extraEnv,
    };
    const scores: EvalSeedScore[] = [];
    const redact = options.redact ?? [];
    const progress = options.progress ?? (() => undefined);
    for (const seed of options.seeds) {
      progress(`seed ${seed}: started at ${new Date().toISOString()}`);
      const argv = [
        options.python,
        script,
        "--candidate",
        options.candidatePath,
        "--split",
        options.split,
        "--seed",
        String(seed),
      ];
      // In a container only the variables named here exist; the host environment never reaches it
      const wrapped = options.wrap?.(argv, {
        kind: options.sealedMounts ? "holdout" : "eval",
        cwd: options.workDir ?? options.projectDir,
        env: {
          [EVAL_DIR_ENV]: join(options.projectDir, EVAL_DIR),
          PYTHONDONTWRITEBYTECODE: "1",
          ...options.extraEnv,
        },
        readOnlyMounts: [privateDir, ...(options.sealedMounts ?? [])],
      });
      const run = await runSeed(
        wrapped?.argv ?? argv,
        options.workDir ?? options.projectDir,
        env,
        seed,
        options.timeoutSeconds,
        redact,
        wrapped?.remove,
        remote,
        options.interruptible,
      );
      wrapped?.remove();
      if (!run.ok) {
        return {
          ok: false,
          reason: holdoutPath ? run.code : redactSecrets(run.reason, redact),
          seed,
          code: run.code,
        };
      }
      progress(
        `seed ${seed}: score ${run.score} in ${(run.seconds / 60).toFixed(1)} min`,
      );
      scores.push({
        seed,
        score: run.score,
        seconds: run.seconds,
        ...(run.pod ? { pod: run.pod } : {}),
      });
    }
    return { ok: true, scores };
  } finally {
    await rm(privateDir, { recursive: true, force: true });
  }
}

const newEvalId = () =>
  `eval-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;

/**
 * Run `ml-ralph eval <path>`. Refuses, running nothing, unless lock.json exists
 * and the locked files still match their hashes. Otherwise it runs evaluate.py
 * once per contract seed and writes metrics.json: with scores when every seed
 * produced one, with status "failed" and a reason when one timed out, exited
 * non-zero or printed no usable score.
 */
export async function runEvalCommand(
  args: string[],
  options: EvalCommandOptions = {},
): Promise<EvalCommandResult> {
  const [candidateArg, ...extra] = args;
  // Help is not a candidate: it must never claim an experiment slot or run the evaluator
  if (candidateArg === "--help" || candidateArg === "-h") {
    return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  if (!candidateArg || extra.length > 0 || candidateArg.startsWith("-")) {
    return fail(USAGE, 2);
  }

  const cwd = resolve(options.cwd ?? process.cwd());
  const located = await locateProject(cwd);
  if (!located) {
    return fail(
      "No .ml-ralph/ directory here or in any parent; run from your project directory. Nothing was run.",
    );
  }
  // In a worker's worktree the state is the real project's, the code and commit are the worktree's
  const { projectDir, workDir } = located;

  const locked = await readLockedEval(projectDir);
  if (!locked.ok) return fail(`${locked.error} Nothing was run.`);

  // A score must be reproducible from a commit; refuse before claiming a slot or running anything
  const commit = await evalCommit(workDir);
  if (commit.state === "dirty") {
    return fail("commit your changes before eval. Nothing was scored.");
  }
  const sha = commit.state === "ok" ? commit.sha : null;

  // Under the runner, the iteration's eval calls are capped by config.json
  const budget = await readBudgetCaps(projectDir);
  const limit = experimentCapFor(
    options.env ?? process.env,
    budget.ok ? budget.caps.max_experiments_per_iteration : undefined,
  );
  if (!limit.ok) return fail(`${limit.error}. Nothing was run.`);
  if (limit.cap !== undefined) {
    if (!(await claimExperiment(projectDir, limit.iterationId, limit.cap))) {
      return fail(
        `experiment cap reached for this iteration (${limit.cap}). Nothing was run.`,
      );
    }
  }

  const candidatePath = isAbsolute(candidateArg)
    ? candidateArg
    : resolve(cwd, candidateArg);
  const resultPath = (options.env ?? process.env)[BACKGROUND_RESULT_ENV];
  const score = (dir: string) =>
    scoreCandidate({
      projectDir,
      workDir: dir,
      locked,
      sha,
      candidatePath: moveInto(candidatePath, workDir, dir),
      python: options.python ?? defaultPython(),
      wrap: options.wrap,
      // A background eval's log says how far it got, so a long one is not a black box
      ...(resultPath ? { progress: options.progress ?? logProgress } : {}),
    });
  // In the background the agent keeps working in its worktree: score the commit, not the files as they change
  if (resultPath && sha) {
    const id = basename(resultPath).replace(/\.result\.json$/, "");
    return withSnapshot({ projectDir, workDir, sha, id }, score);
  }
  return score(workDir);
}

const logProgress = (line: string) => {
  process.stderr.write(`${line}\n`);
};

/** `path` under `to` when it is under `from`, else unchanged */
function moveInto(path: string, from: string, to: string): string {
  const rel = relative(from, path);
  return rel.startsWith("..") || isAbsolute(rel) ? path : join(to, rel);
}

export interface ScoreCandidateOptions {
  /** Where the run's state lives: lock, evals/ and log.jsonl */
  projectDir: string;
  /** Where the candidate's code is and the evaluator runs: a worker's worktree (default: projectDir) */
  workDir?: string;
  locked: Extract<LockedEval, { ok: true }>;
  /** HEAD commit the score is tied to; null outside git */
  sha: string | null;
  /** Absolute path of the candidate */
  candidatePath: string;
  python: string;
  /** Set by `ml-ralph tune`: recorded on the eval event */
  trial?: { trial: number; params: Record<string, number | string | boolean> };
  /** When set, nothing is scored: the eval is recorded as failed with this reason (a trial whose training failed) */
  failure?: string;
  /** Runs the evaluator inside the sandbox when set */
  wrap?: CommandWrapper;
  /** Told when each seed starts and how it scored */
  progress?: (line: string) => void;
}

/**
 * Score one candidate with the verified evaluator, write metrics.json and append
 * the eval event. The caller has already checked the lock, the commit and the
 * experiment cap.
 */
export async function scoreCandidate(
  o: ScoreCandidateOptions,
): Promise<EvalCommandResult> {
  const { projectDir, locked, sha, candidatePath } = o;
  const workDir = o.workDir ?? projectDir;
  const { lock, evaluateBytes, contract } = locked;
  const { seeds, search_split: split } = contract;
  const timeoutSeconds =
    contract.eval_timeout_seconds ?? DEFAULT_EVAL_TIMEOUT_SECONDS;

  const rel = relative(workDir, candidatePath);
  const candidate =
    rel.startsWith("..") || isAbsolute(rel) ? candidatePath : rel;

  // The bytes about to be scored; promotion and holdout scoring refuse the candidate once they change
  const candidateHash = await hashCandidate(candidatePath);
  const base = {
    eval_id: newEvalId(),
    contract_hash: lock.files["contract.json"],
    evaluate_hash: lock.files["evaluate.py"],
    candidate,
    split,
    created_at: new Date().toISOString(),
    sha,
    ...(candidateHash ? { candidate_hash: candidateHash } : {}),
  };

  const run: Awaited<ReturnType<typeof runEvaluatorSeeds>> = o.failure
    ? { ok: false, reason: o.failure }
    : await runEvaluatorSeeds({
        python: o.python,
        evaluateBytes,
        projectDir,
        workDir,
        candidatePath,
        split,
        seeds,
        timeoutSeconds,
        wrap: o.wrap,
        ...(o.progress ? { progress: o.progress } : {}),
      });
  let metrics: EvalMetrics | undefined;
  if (!run.ok) metrics = { ...base, status: "failed", reason: run.reason };
  const scores = run.ok ? run.scores : [];
  metrics ??= {
    ...base,
    status: "ok",
    scores,
    ...summarize(scores.map((s) => s.score)),
  };

  await writeEvalMetrics(projectDir, metrics);
  const event: Omit<EvalEvent, "ts"> = {
    type: "eval",
    eval_id: metrics.eval_id,
    status: metrics.status,
    candidate,
    ...(sha ? { sha } : {}),
    ...(candidateHash ? { candidate_hash: candidateHash } : {}),
    ...(metrics.status === "ok"
      ? { mean: metrics.mean, std: metrics.std }
      : { reason: metrics.reason }),
    ...(o.trial ? { trial: o.trial.trial, params: o.trial.params } : {}),
  };
  // The runner's own copy, outside the project, is what the promotion gate reads; log.jsonl is for the agent and the TUI
  const stamped = stampEvent(event);
  await writeEvalRecord(projectDir, stamped);
  await appendValidatedEvent(projectDir, stamped);

  const warning = sha
    ? ""
    : "warning: not a git repository, so this eval is not tied to a commit (sha: null)\n";
  const where = "the runner's records, outside the project";
  if (metrics.status === "failed") {
    return {
      code: 1,
      stdout: "",
      stderr: `${warning}Eval ${metrics.eval_id} failed: ${metrics.reason}\nRecorded in ${where}; it has no score.\n`,
      metrics,
    };
  }
  const perSeed = metrics.scores.map((s) => `${s.seed}=${s.score}`).join(", ");
  return {
    code: 0,
    stdout: `eval_id: ${metrics.eval_id}\nseeds: ${perSeed}\ncommit: ${sha ?? "none"}\nmean: ${metrics.mean}\nstd: ${metrics.std}\n${seedTimes(metrics.scores)}metrics: in ${where}\nLog the experiment with "eval_id":"${metrics.eval_id}" and these numbers.\n`,
    stderr: warning,
    metrics,
  };
}
