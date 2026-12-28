/**
 * Completion - which completion event of log.jsonl `results` may show
 *
 * The agent can append to log.jsonl, so a run_complete line there is only a
 * pointer: it counts when the runner's records outside the project back it,
 * and its scores are read from those records.
 */

import { LOG_EVENT_SCHEMAS } from "../../domain/validation/log-event.ts";
import { readLockedEval } from "../ralph/eval-command.ts";
import { readEvalMetrics } from "../ralph/eval-metrics.ts";
import { holdoutGap, readHoldoutScore } from "../ralph/holdout.ts";
import { readVerifierRecord } from "../ralph/verifier-records.ts";

export type CompletionReport =
  | {
      type: "run_complete";
      ts?: string;
      eval_id: string;
      /** From the eval's metrics.json, not from the log line */
      search_score: number;
      /** From the runner's holdout record, not from the log line */
      holdout_score: number;
      verifier_verdict: "approve";
      verifier_id: string;
    }
  | {
      type: "completion_rejected" | "completion_blocked";
      ts?: string;
      eval_id?: string;
      reason?: string;
    };

type LogLine = Record<string, unknown>;

const TIMESTAMP =
  /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?(Z|[+-]\d\d:\d\d)$/;
const EVAL_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

const matching = (value: unknown, pattern: RegExp) =>
  typeof value === "string" && pattern.test(value) ? value : undefined;

const timestamp = (line: LogLine) => {
  const ts = matching(line.ts, TIMESTAMP);
  return ts ? { ts } : {};
};

/** The run_complete line as the records tell it, or null when they do not back it */
async function backedCompletion(
  projectPath: string,
  line: LogLine,
  locked: Awaited<ReturnType<typeof readLockedEval>>,
): Promise<CompletionReport | null> {
  const { eval_id: evalId, verifier_id: verifierId } = line;
  if (typeof evalId !== "string" || typeof verifierId !== "string") return null;
  if (!locked.ok) return null;
  const { contract, lock } = locked;

  const metrics = await readEvalMetrics(projectPath, evalId);
  if (
    metrics?.status !== "ok" ||
    metrics.contract_hash !== lock.files["contract.json"] ||
    metrics.evaluate_hash !== lock.files["evaluate.py"]
  ) {
    return null;
  }

  const holdout = await readHoldoutScore(projectPath, evalId);
  if (holdout === null) return null;
  const { direction, success_threshold, holdout_gap_threshold } = contract;
  const meetsTarget =
    direction === "max"
      ? holdout >= success_threshold
      : holdout <= success_threshold;
  if (
    !meetsTarget ||
    holdoutGap(direction, metrics.mean, holdout) > holdout_gap_threshold
  ) {
    return null;
  }

  // The record does not name the eval it judged, so only its verdict is checked.
  // Its file name is a cleaned-up id: the id inside must be the one asked for.
  const verifier = await readVerifierRecord(projectPath, verifierId);
  if (verifier?.id !== verifierId || verifier.verdict !== "approve") {
    return null;
  }

  return {
    type: "run_complete",
    ...timestamp(line),
    eval_id: evalId,
    search_score: metrics.mean,
    holdout_score: holdout,
    verifier_verdict: "approve",
    verifier_id: verifierId,
  };
}

/** A rejected or blocked line without anything that could carry a score or free text */
function codedCompletion(
  type: "completion_rejected" | "completion_blocked",
  line: LogLine,
): CompletionReport {
  const evalId = matching(line.eval_id, EVAL_ID);
  const codes = LOG_EVENT_SCHEMAS[type]?.fields.reason?.spec;
  const reason =
    codes?.kind === "enum" && codes.values.find((v) => v === line.reason);
  return {
    type,
    ...timestamp(line),
    ...(evalId ? { eval_id: evalId } : {}),
    ...(reason ? { reason } : {}),
  };
}

/**
 * The newest completion event that may be shown, or null. `events` is the
 * whole log, oldest first. A run_complete line the records do not back is
 * skipped; rejected and blocked lines have no record to check against, so they
 * are shown as logged, reduced to their codes.
 */
export async function readCompletion(
  projectPath: string,
  events: LogLine[],
): Promise<CompletionReport | null> {
  let locked: Awaited<ReturnType<typeof readLockedEval>> | undefined;
  for (const line of events.toReversed()) {
    if (
      line.type === "completion_rejected" ||
      line.type === "completion_blocked"
    ) {
      return codedCompletion(line.type, line);
    }
    if (line.type !== "run_complete") continue;
    locked ??= await readLockedEval(projectPath);
    const completion = await backedCompletion(projectPath, line, locked);
    if (completion) return completion;
  }
  return null;
}
