/**
 * Runner-written eval metrics - the only metric files anything downstream trusts
 */

import { mkdir, readdir, realpath, rename } from "node:fs/promises";
import { join } from "node:path";
import {
  type EvalDirection,
  validateEvalContract,
} from "../../domain/validation/index.ts";
import { evalsDir } from "./records.ts";
import type { PodUsage } from "./runpod/usage.ts";
import type { EvalEvent } from "./templates.ts";

const EVAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export interface EvalSeedScore {
  seed: number;
  score: number;
  /** Wall-clock seconds the seed's evaluate.py run took */
  seconds?: number;
  /** How busy the RunPod pod was during the seed (RunPod executor only) */
  pod?: PodUsage;
}

interface EvalMetricsBase {
  eval_id: string;
  /** SHA-256 of contract.json from lock.json */
  contract_hash: string;
  /** SHA-256 of evaluate.py from lock.json */
  evaluate_hash: string;
  candidate: string;
  split: string;
  created_at: string;
  /** HEAD commit the candidate was scored at; null outside a git repository */
  sha: string | null;
  /** sha256 of the candidate's bytes when it was scored (candidate-hash.ts); absent on older evals or a missing path */
  candidate_hash?: string;
}

export interface EvalMetricsOk extends EvalMetricsBase {
  status: "ok";
  scores: EvalSeedScore[];
  mean: number;
  /** Sample standard deviation (n - 1) of the per-seed scores; 0 for one seed */
  std: number;
}

export interface EvalMetricsFailed extends EvalMetricsBase {
  status: "failed";
  reason: string;
}

export type EvalMetrics = EvalMetricsOk | EvalMetricsFailed;

const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

function isEvalMetrics(value: unknown, evalId: string): value is EvalMetrics {
  const m = value as Record<string, unknown> | null;
  if (typeof m !== "object" || m === null || m.eval_id !== evalId) return false;
  if (m.status === "failed") return typeof m.reason === "string";
  return (
    m.status === "ok" &&
    isNumber(m.mean) &&
    isNumber(m.std) &&
    Array.isArray(m.scores) &&
    m.scores.every(
      (s: unknown) =>
        isNumber((s as EvalSeedScore | null)?.seed) &&
        isNumber((s as EvalSeedScore | null)?.score),
    )
  );
}

/** Read one file of an eval's record directory, refusing a symlink out of the records store */
async function readEvalFile(
  projectPath: string,
  evalId: string,
  name: string,
): Promise<unknown> {
  if (!EVAL_ID.test(evalId)) return null;
  try {
    const evalsRoot = await realpath(await evalsDir(projectPath));
    const file = await realpath(join(evalsRoot, evalId, name));
    if (!file.startsWith(`${evalsRoot}/`)) return null;
    return await Bun.file(file).json();
  } catch {
    return null;
  }
}

/** Write one file of an eval's record directory by rename, so a reader never sees half of it */
async function writeEvalFile(
  projectPath: string,
  evalId: string,
  name: string,
  value: unknown,
): Promise<void> {
  const dir = join(await evalsDir(projectPath), evalId);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `${name}.tmp`);
  await Bun.write(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, join(dir, name));
}

/**
 * Read an eval's metrics.json from the runner's records store, outside the
 * project. Null when the id is not a plain name, the file is missing or
 * malformed, its eval_id disagrees with the directory, or it resolves (via a
 * symlink) outside the store. Metric files anywhere else, including the
 * project's old .ml-ralph/evals/, are never read.
 */
export async function readEvalMetrics(
  projectPath: string,
  evalId: string,
): Promise<EvalMetrics | null> {
  const parsed = await readEvalFile(projectPath, evalId, "metrics.json");
  return isEvalMetrics(parsed, evalId) ? parsed : null;
}

/** Record an eval's metrics.json in the records store */
export function writeEvalMetrics(
  projectPath: string,
  metrics: EvalMetrics,
): Promise<void> {
  return writeEvalFile(projectPath, metrics.eval_id, "metrics.json", metrics);
}

/**
 * The runner's own copy of an eval's `eval` event (with ts and worker), from
 * the records store. The promotion gate reads this, never log.jsonl.
 */
export async function readEvalRecord(
  projectPath: string,
  evalId: string,
): Promise<EvalEvent | null> {
  const e = (await readEvalFile(
    projectPath,
    evalId,
    "event.json",
  )) as Partial<EvalEvent> | null;
  return e?.type === "eval" &&
    e.eval_id === evalId &&
    typeof e.ts === "string" &&
    (e.status === "ok" || e.status === "failed")
    ? (e as EvalEvent)
    : null;
}

/** Record the runner's `eval` event in the records store */
export function writeEvalRecord(
  projectPath: string,
  event: EvalEvent,
): Promise<void> {
  return writeEvalFile(projectPath, event.eval_id, "event.json", event);
}

/** What the TUI shows for a finished eval; read from the runner's metrics.json only */
export interface EvalSummary {
  mean: number;
  std: number;
  seeds: number;
  /** Commit the eval scored; null when none was recorded */
  sha: string | null;
}

/** eval_id -> summary, for the evals that finished with status ok */
export type VerifiedEvals = ReadonlyMap<string, EvalSummary>;

/**
 * Remembers evals already read, so a poll only opens directories it has not
 * seen. metrics.json is written once, by rename, so a finished eval (ok or
 * failed) never needs a second read; a directory with no readable
 * metrics.json yet is retried on the next poll.
 */
export interface EvalCache {
  /** Project the entries belong to; a different project starts over */
  projectPath?: string;
  ok: Map<string, EvalSummary>;
  failed: Set<string>;
}

export const createEvalCache = (): EvalCache => ({
  ok: new Map(),
  failed: new Set(),
});

/** The evals in the records store that finished with status ok */
export async function readVerifiedEvals(
  projectPath: string,
  cache: EvalCache = createEvalCache(),
): Promise<VerifiedEvals> {
  if (cache.projectPath !== projectPath) {
    cache.projectPath = projectPath;
    cache.ok.clear();
    cache.failed.clear();
  }
  let names: string[];
  try {
    names = await readdir(await evalsDir(projectPath));
  } catch {
    cache.ok.clear();
    cache.failed.clear();
    return new Map();
  }
  const present = new Set(names);
  for (const id of [...cache.ok.keys()])
    if (!present.has(id)) cache.ok.delete(id);
  for (const id of [...cache.failed])
    if (!present.has(id)) cache.failed.delete(id);

  for (const name of names) {
    if (cache.ok.has(name) || cache.failed.has(name)) continue;
    const metrics = await readEvalMetrics(projectPath, name);
    if (metrics?.status === "ok") {
      cache.ok.set(name, {
        mean: metrics.mean,
        std: metrics.std,
        seeds: metrics.scores.length,
        sha: metrics.sha ?? null,
      });
    } else if (metrics?.status === "failed") {
      cache.failed.add(name);
    }
  }
  return new Map(cache.ok);
}

/** The contract fields the TUI needs to read an eval mean */
export interface EvalScoring {
  primaryMetric: string;
  direction: EvalDirection;
}

/** primary_metric and direction from .ml-ralph/eval/contract.json, null if unusable */
export async function readEvalScoring(
  projectPath: string,
): Promise<EvalScoring | null> {
  try {
    const result = validateEvalContract(
      await Bun.file(join(projectPath, ".ml-ralph/eval/contract.json")).json(),
    );
    return result.valid
      ? {
          primaryMetric: result.contract.primary_metric,
          direction: result.contract.direction,
        }
      : null;
  } catch {
    return null;
  }
}
