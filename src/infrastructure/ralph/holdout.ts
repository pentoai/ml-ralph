/**
 * Sealed holdout - the runner scores each eval on data the agent never sees, once
 */

import { createHash } from "node:crypto";
import { mkdir, open, realpath, rename } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { EvalContract } from "../../domain/validation/index.ts";
import {
  type CandidateHashReason,
  checkCandidateHash,
} from "./candidate-hash.ts";
import {
  defaultPython,
  HOLDOUT_PATH_ENV,
  readLockedEval,
  runEvaluatorSeeds,
} from "./eval-command.ts";
import { type EvalMetricsOk, readEvalMetrics } from "./eval-metrics.ts";
import { holdoutConfigFile, readHoldoutPath } from "./holdout-config.ts";
import {
  appendValidatedEvent,
  type InvalidRunnerEvent,
} from "./log-command.ts";
import type { CommandWrapper } from "./sandbox.ts";
import type { OverfittingEvent } from "./templates.ts";

const HOLDOUT_SPLIT = "holdout";

/**
 * What the runner keeps about one eval's holdout run. It lives next to the
 * user-level config, never in the project: the agent reads the project's
 * files, and a holdout score there would let it tune to the holdout.
 */
interface HoldoutRecord {
  status: "ok" | "failed";
  score?: number;
  gap?: number;
  reason?: string;
  scored_at: string;
}

/** Runner-only directory for this project's holdout claims and records */
async function holdoutStateDir(
  projectDir: string,
  env: Record<string, string | undefined>,
): Promise<string> {
  let key = resolve(projectDir);
  try {
    key = await realpath(projectDir);
  } catch {
    // Keep the resolved path
  }
  const id = createHash("sha256").update(key).digest("hex").slice(0, 16);
  return join(dirname(holdoutConfigFile(env)), "holdout", id);
}

async function readRecord(file: string): Promise<HoldoutRecord | null> {
  try {
    const value = (await Bun.file(file).json()) as Partial<HoldoutRecord>;
    return value?.status === "ok" || value?.status === "failed"
      ? (value as HoldoutRecord)
      : null;
  } catch {
    return null;
  }
}

/** The holdout score and gap the runner recorded for an eval, or null when it was never scored (or the scoring failed) */
export async function readHoldoutScore(
  projectDir: string,
  evalId: string,
  env: Record<string, string | undefined> = process.env,
): Promise<{ score: number; gap: number | null } | null> {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(evalId)) return null;
  const dir = await holdoutStateDir(projectDir, env);
  const record = await readRecord(join(dir, `${evalId}.json`));
  if (record?.status !== "ok" || !Number.isFinite(record.score)) return null;
  return {
    score: record.score as number,
    gap: Number.isFinite(record.gap) ? (record.gap as number) : null,
  };
}

export interface HoldoutOptions {
  projectPath: string;
  /** Environment to find XDG_CONFIG_HOME in (default: process.env) */
  env?: Record<string, string | undefined>;
  /** Python executable (default: python, or python3 when there is no python) */
  python?: string;
  /** Called when the runner's own overfitting event fails its schema and is not logged */
  onInvalidEvent?: (invalid: InvalidRunnerEvent) => void;
  /**
   * Sandbox mode: score in a container that has the holdout read-only and the
   * project read-only, with no network, so the agent's candidate code cannot
   * copy the holdout anywhere. The host reads only the score from stdout.
   */
  wrap?: CommandWrapper;
  /** With `wrap`: the project's real path, the one mounted into the container; `projectPath` stays the configured key for the config lookup */
  mountPath?: string;
  /** Where the candidate's code is: a worker's worktree under the project (default: the project) */
  workDir?: string;
  /** Tags the overfitting event with this worker (--workers 2) */
  worker?: number;
}

export type HoldoutResult =
  | {
      ok: true;
      evalId: string;
      searchScore: number;
      holdoutScore: number;
      holdoutGap: number;
      threshold: number;
      /** The gap is above holdout_gap_threshold: the candidate must not complete */
      blocked: boolean;
      /** This eval was already scored; nothing ran and the recorded result is returned */
      alreadyScored: boolean;
    }
  | {
      ok: false;
      error: string;
      alreadyScored?: boolean;
      /** No holdout_path is set for this project (as opposed to one that cannot be used) */
      notConfigured?: boolean;
      /** The candidate is not the one the eval scored (or the eval recorded no hash): refused, nothing ran */
      blocked?: CandidateHashReason;
    };

/** The holdout path, its real path and their parent directories (a log line may show only the directory), the filesystem root excepted */
export function redactionTargets(...paths: string[]): string[] {
  const out = new Set<string>();
  for (const path of paths) {
    out.add(path);
    const parent = dirname(path);
    if (parent !== path && parent !== dirname(parent)) out.add(parent);
  }
  return [...out];
}

/** Search score minus holdout score when higher is better, the reverse when lower is: positive means it did worse on holdout */
export function holdoutGap(
  direction: EvalContract["direction"],
  searchScore: number,
  holdoutScore: number,
): number {
  return direction === "max"
    ? searchScore - holdoutScore
    : holdoutScore - searchScore;
}

function recordedResult(
  record: HoldoutRecord | null,
  metrics: EvalMetricsOk,
  contract: EvalContract,
): HoldoutResult | null {
  if (record === null) return null;
  const { score, gap } = record;
  if (record.status === "ok") {
    if (!Number.isFinite(score) || !Number.isFinite(gap)) {
      return {
        ok: false,
        alreadyScored: true,
        error: `Eval ${metrics.eval_id} has a malformed holdout record; it is not scored again.`,
      };
    }
    return {
      ok: true,
      evalId: metrics.eval_id,
      searchScore: metrics.mean,
      holdoutScore: score as number,
      holdoutGap: gap as number,
      threshold: contract.holdout_gap_threshold,
      blocked: (gap as number) > contract.holdout_gap_threshold,
      alreadyScored: true,
    };
  }
  return {
    ok: false,
    alreadyScored: true,
    error: `The holdout run for eval ${metrics.eval_id} already failed (${record.reason ?? "no reason recorded"}); it is not scored again.`,
  };
}

/**
 * Score an eval's candidate on the sealed holdout, at most once per eval_id.
 *
 * The holdout path comes from the user-level config and goes only into the
 * environment of the evaluate.py subprocess (as ML_RALPH_HOLDOUT_PATH). The
 * result is written to that eval's metrics.json as holdout_score and
 * holdout_gap. A gap above the contract's holdout_gap_threshold logs an
 * `overfitting` event and the result comes back `blocked`. A second call
 * returns the recorded result without running anything. A candidate that no
 * longer hashes to the eval's `candidate_hash` (or an eval with none) is
 * refused before the claim, with `blocked` naming the reason, and nothing runs.
 */
export async function scoreHoldout(
  evalId: string,
  options: HoldoutOptions,
): Promise<HoldoutResult> {
  const projectDir = resolve(options.projectPath);
  const env = options.env ?? process.env;

  const locked = await readLockedEval(projectDir);
  if (!locked.ok) return { ok: false, error: locked.error };
  const { lock, evaluateBytes, contract } = locked;

  const metrics = await readEvalMetrics(projectDir, evalId);
  if (!metrics) {
    return {
      ok: false,
      error: `No valid metrics.json for eval ${JSON.stringify(evalId)} in the runner's records.`,
    };
  }
  if (metrics.status !== "ok") {
    return {
      ok: false,
      error: `Eval ${evalId} failed and has no search score to compare with.`,
    };
  }

  const stateDir = await holdoutStateDir(projectDir, env);
  const recordFile = join(stateDir, `${evalId}.json`);
  const recorded = recordedResult(
    await readRecord(recordFile),
    metrics,
    contract,
  );
  if (recorded) return recorded;

  if (
    metrics.contract_hash !== lock.files["contract.json"] ||
    metrics.evaluate_hash !== lock.files["evaluate.py"]
  ) {
    return {
      ok: false,
      error: `Eval ${evalId} was scored under a different contract or evaluate.py than the current lock, so its score is not comparable with a holdout score.`,
    };
  }

  const mountDir = options.mountPath ?? projectDir;
  const codeDir = options.workDir ?? mountDir;
  const candidatePath = resolve(codeDir, metrics.candidate);
  // Score only the bytes the eval scored: an edit since then is refused before any claim or run
  const hashError = await checkCandidateHash(
    candidatePath,
    metrics.candidate_hash,
  );
  if (hashError) {
    return { ok: false, blocked: hashError, error: hashError };
  }

  const holdout = await readHoldoutPath(projectDir, env);
  if (!holdout.ok) {
    return {
      ok: false,
      error: holdout.error,
      ...(holdout.notConfigured ? { notConfigured: true } : {}),
    };
  }

  // Claim the one run before starting it; a crash mid-run still counts
  const claimFile = join(stateDir, `${evalId}.claim`);
  try {
    await mkdir(stateDir, { recursive: true });
    const claim = await open(claimFile, "wx");
    await claim.writeFile(`${new Date().toISOString()}\n`);
    await claim.close();
  } catch {
    return {
      ok: false,
      alreadyScored: true,
      error: `A holdout run for eval ${evalId} was already started and has no recorded result; it is not run again.`,
    };
  }

  const run = await runEvaluatorSeeds({
    python: options.python ?? defaultPython(),
    evaluateBytes,
    projectDir: mountDir,
    workDir: codeDir,
    candidatePath,
    split: HOLDOUT_SPLIT,
    seeds: contract.seeds,
    timeoutSeconds: contract.eval_timeout_seconds,
    extraEnv: { [HOLDOUT_PATH_ENV]: holdout.path },
    wrap: options.wrap,
    sealedMounts: options.wrap ? [holdout.path] : undefined,
    redact: redactionTargets(holdout.path, holdout.realPath),
  });

  const scoredAt = new Date().toISOString();
  const saveRecord = async (record: HoldoutRecord) => {
    const tmp = `${recordFile}.tmp`;
    await Bun.write(tmp, `${JSON.stringify(record, null, 2)}\n`);
    await rename(tmp, recordFile);
  };
  if (!run.ok) {
    const reason = run.reason;
    await saveRecord({
      status: "failed",
      reason,
      scored_at: scoredAt,
    });
    return {
      ok: false,
      error: `The holdout run for eval ${evalId} failed: ${reason}`,
    };
  }

  const holdoutScore =
    run.scores.reduce((sum, s) => sum + s.score, 0) / run.scores.length;
  const gap = holdoutGap(contract.direction, metrics.mean, holdoutScore);
  await saveRecord({
    status: "ok",
    score: holdoutScore,
    gap,
    scored_at: scoredAt,
  });

  const blocked = gap > contract.holdout_gap_threshold;
  if (blocked) {
    const event: Omit<OverfittingEvent, "ts"> = {
      type: "overfitting",
      eval_id: evalId,
      threshold: contract.holdout_gap_threshold,
    };
    await appendValidatedEvent(
      projectDir,
      options.worker ? { ...event, worker: options.worker } : event,
      options.onInvalidEvent,
    );
  }
  return {
    ok: true,
    evalId,
    searchScore: metrics.mean,
    holdoutScore,
    holdoutGap: gap,
    threshold: contract.holdout_gap_threshold,
    blocked,
    alreadyScored: false,
  };
}
