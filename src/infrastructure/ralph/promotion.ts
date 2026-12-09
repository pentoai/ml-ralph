/**
 * Promotion gate - the runner, not the agent, decides whether a candidate becomes the incumbent
 */

import { mkdir, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import {
  type EvalContract,
  validateEvalContract,
} from "../../domain/validation/index.ts";
import { checkCandidateHash } from "./candidate-hash.ts";
import { type EvalLock, sha256 } from "./eval-lock.ts";
import {
  type EvalMetrics,
  type EvalMetricsOk,
  readEvalMetrics,
  readEvalRecord,
} from "./eval-metrics.ts";
import { BEST_TAG, runGit, trackedChanges } from "./git.ts";
import {
  appendValidatedEvent,
  type InvalidRunnerEvent,
} from "./log-command.ts";
import { readLogFile } from "./log-parser.ts";
import { baselineFile, incumbentFile } from "./records.ts";
import { withSnapshot } from "./snapshot.ts";
import type { HypothesisEvent, PromotionEvent } from "./templates.ts";
import { type VerifyCandidateOptions, verifyCandidate } from "./verifier.ts";

const CONTRACT_PATH = ".ml-ralph/eval/contract.json";
const MAX_REASON_CHARS = 200;
const MAX_ID_CHARS = 100;

/** Pointer to the current best candidate; its score is read from the eval's metrics.json */
export interface Incumbent {
  eval_id: string;
  candidate: string;
  /** Git commit of the candidate, the base of the next verifier diff */
  ref: string;
  verifier_id: string;
  promoted_at: string;
}

type GitHead = { ok: true; ref: string } | { ok: false; error: string };

export interface PromotionDeps {
  verify: typeof verifyCandidate;
  /**
   * The commit the candidate is at. With `requireClean` it also fails when
   * tracked files outside .ml-ralph/ have uncommitted changes, because the
   * verifier only sees committed refs.
   */
  gitHead: (projectPath: string, requireClean: boolean) => Promise<GitHead>;
  /** Force-move the ralph/best tag to a promoted commit; an error string on failure */
  tagBest: (projectPath: string, sha: string) => Promise<string | null>;
  /** Is `sha` an ancestor of `head` (a background eval scored a commit the worker has since built on) */
  isAncestor: (
    projectPath: string,
    sha: string,
    head: string,
  ) => Promise<boolean>;
}

export interface JudgeCandidateOptions {
  projectPath: string;
  /** The eval_id from the agent's <candidate_complete> tag; null when it had none */
  claimedEvalId: string | null;
  /** ISO time the iteration started; the eval must have been logged after it */
  iterationStartedAt: string;
  /** Hashes the runner pinned for this run; what the eval files must still match */
  lockedFiles: EvalLock["files"];
  /** Called when the runner's own promotion event fails its schema and is not logged */
  onInvalidEvent?: (invalid: InvalidRunnerEvent) => void;
  /** --workers 2: the worker whose candidate this is. Only its eval and hypotheses count, and its events carry the tag */
  worker?: number;
  /** --workers 2: the worker's worktree, where HEAD is the candidate's commit (default: projectPath) */
  gitPath?: string;
}

type JudgeState = Partial<
  Pick<
    PromotionEvent,
    "incumbent_eval_id" | "verifier_id" | "candidate_mean" | "reference_mean"
  >
> & { promoted?: PromotedCandidate; verifier_cost?: number };

/** What the completion gate needs about a candidate that was just promoted */
export interface PromotedCandidate {
  evalId: string;
  /** Mean from the eval's metrics.json, never from the agent's events */
  searchScore: number;
  contract: EvalContract;
  /** Commit of the candidate */
  candidateRef: string;
  /** Commit the run started from; the completion verifier diffs against it */
  baselineRef: string;
  hypothesis: VerifyCandidateOptions["hypothesis"];
}

export interface PromotionDecision {
  verdict: PromotionEvent["verdict"];
  reason: string;
  /** Terse text for the agent's next prompt: the verdict and one line of reason */
  feedback: string;
  /** Set only when verdict is "promoted" */
  promoted?: PromotedCandidate;
  /** total_cost_usd of the verifier session, when one ran and reported it */
  costUsd?: number;
}

/**
 * Find the last `<candidate_complete eval_id="...">` in the agent's output.
 * Returns null when the tag is absent; `evalId` is null when it has no eval_id.
 */
export function parseCandidateComplete(
  text: string,
): { evalId: string | null } | null {
  const tags = [...text.matchAll(/<candidate_complete(\s[^<>]*)?>/g)];
  const last = tags.at(-1);
  if (!last) return null;
  const id = last[1]?.match(/\beval_id\s*=\s*(?:"([^"]*)"|'([^']*)')/);
  return { evalId: id?.[1] || id?.[2] || null };
}

/**
 * The scoring rule: the candidate must beat the reference by more than the
 * larger of the two seed stds, in the contract's direction.
 */
export function decideOnScore(input: {
  direction: EvalContract["direction"];
  candidateMean: number;
  candidateStd: number;
  referenceMean: number;
  /** Std of the incumbent's seeds; 0 when the reference is the baseline score */
  referenceStd: number;
}): { beats: boolean; improvement: number; margin: number } {
  const improvement =
    input.direction === "max"
      ? input.candidateMean - input.referenceMean
      : input.referenceMean - input.candidateMean;
  const margin = Math.max(input.candidateStd, input.referenceStd);
  return { beats: improvement > margin, improvement, margin };
}

/** Read incumbent.json from the records store: "none" when absent, "invalid" when it exists but is unusable */
export async function readIncumbent(
  projectPath: string,
): Promise<
  | { state: "none" }
  | { state: "invalid" }
  | { state: "ok"; incumbent: Incumbent }
> {
  const file = Bun.file(await incumbentFile(projectPath));
  if (!(await file.exists())) return { state: "none" };
  try {
    const value = (await file.json()) as Partial<Incumbent> | null;
    const ok =
      typeof value?.eval_id === "string" &&
      typeof value.candidate === "string" &&
      typeof value.ref === "string" &&
      typeof value.verifier_id === "string" &&
      typeof value.promoted_at === "string";
    return ok
      ? { state: "ok", incumbent: value as Incumbent }
      : { state: "invalid" };
  } catch {
    return { state: "invalid" };
  }
}

export const defaultGitHead: PromotionDeps["gitHead"] = async (
  projectPath,
  requireClean,
) => {
  const head = await runGit(projectPath, ["rev-parse", "--verify", "HEAD"]);
  if (head.code !== 0) {
    return {
      ok: false,
      error: `no git commit to compare (${head.err.trim().slice(-120)})`,
    };
  }
  if (requireClean) {
    const status = await trackedChanges(projectPath);
    if (status.code !== 0 || status.out.trim()) {
      return {
        ok: false,
        error:
          "tracked files have uncommitted changes; commit the candidate first",
      };
    }
  }
  return { ok: true, ref: head.out.trim() };
};

const defaultIsAncestor: PromotionDeps["isAncestor"] = async (
  projectPath,
  sha,
  head,
) =>
  (await runGit(projectPath, ["merge-base", "--is-ancestor", sha, head]))
    .code === 0;

const defaultTagBest: PromotionDeps["tagBest"] = async (projectPath, sha) => {
  const tag = await runGit(projectPath, ["tag", "-f", BEST_TAG, sha]);
  return tag.code === 0
    ? null
    : tag.err.trim() || `git tag exited with code ${tag.code}`;
};

/**
 * Remember the commit the run started from, once, so the first candidate's
 * diff is taken against the code the baseline score belongs to. Kept in the
 * records store; a .ml-ralph/baseline.json in the project is never read.
 */
export async function recordBaselineRef(
  projectPath: string,
  gitHead: PromotionDeps["gitHead"] = defaultGitHead,
): Promise<void> {
  const path = await baselineFile(projectPath);
  if (await Bun.file(path).exists()) return;
  const head = await gitHead(projectPath, false);
  if (!head.ok) return;
  await mkdir(dirname(path), { recursive: true });
  await Bun.write(
    path,
    `${JSON.stringify({ ref: head.ref, recorded_at: new Date().toISOString() }, null, 2)}\n`,
  );
}

/** The commit recordBaselineRef kept; null when none was recorded */
export async function readBaselineRef(
  projectPath: string,
): Promise<string | null> {
  try {
    const value = (await Bun.file(await baselineFile(projectPath)).json()) as {
      ref?: unknown;
    } | null;
    return typeof value?.ref === "string" && value.ref ? value.ref : null;
  } catch {
    return null;
  }
}

const oneLine = (text: string) => {
  const line = (text.split("\n").find((l) => l.trim()) ?? "").trim();
  return line.length > MAX_REASON_CHARS
    ? `${line.slice(0, MAX_REASON_CHARS - 3)}...`
    : line;
};

const fmt = (n: number) => String(Number(n.toPrecision(6)));

const withinLock = (m: EvalMetrics, files: EvalLock["files"]) =>
  m.contract_hash === files["contract.json"] &&
  m.evaluate_hash === files["evaluate.py"];

/**
 * Decide on a `<candidate_complete>` and log a `promotion` event with the
 * evidence. Promotes (and points the stored incumbent.json at the candidate)
 * only when all of these hold:
 *
 * - the runner's own record of the eval is from this iteration and its
 *   metrics.json says `status: "ok"` under the current lock;
 * - the candidate as committed still hashes to the eval's `candidate_hash`
 *   (`candidate_hash_missing` for an eval from before hashing,
 *   `candidate_hash_mismatch` for one edited since);
 * - the committed candidate, diffed against the incumbent (or the baseline
 *   commit), is approved by the independent verifier;
 * - its mean beats the incumbent's mean (or `baseline_score` with no incumbent)
 *   by more than the larger of the two seed stds, in the contract's direction.
 *
 * Scores, the eval id, the incumbent and the baseline commit come only from
 * the records store outside the project (records.ts), never from the agent's
 * experiment event, log.jsonl or files under .ml-ralph/.
 * Every failure to establish a fact rejects; nothing here throws.
 */
export async function judgeCandidate(
  options: JudgeCandidateOptions,
  deps: Partial<PromotionDeps> = {},
): Promise<PromotionDecision> {
  const { projectPath, claimedEvalId } = options;
  const state: JudgeState = {};
  const tag = options.worker ? { worker: options.worker } : {};

  const finish = async (
    verdict: PromotionEvent["verdict"],
    reason: string,
  ): Promise<PromotionDecision> => {
    const text = oneLine(reason);
    const event: Omit<PromotionEvent, "ts"> = {
      type: "promotion",
      ...tag,
      verdict,
      reason: text,
      ...(claimedEvalId
        ? { candidate_eval_id: claimedEvalId.slice(0, MAX_ID_CHARS) }
        : {}),
      ...(state.incumbent_eval_id
        ? { incumbent_eval_id: state.incumbent_eval_id }
        : {}),
      ...(state.verifier_id ? { verifier_id: state.verifier_id } : {}),
      ...(state.candidate_mean !== undefined
        ? { candidate_mean: state.candidate_mean }
        : {}),
      ...(state.reference_mean !== undefined
        ? { reference_mean: state.reference_mean }
        : {}),
    };
    try {
      await appendValidatedEvent(projectPath, event, options.onInvalidEvent);
    } catch {
      // The decision stands even if the log line could not be written
    }
    return {
      verdict,
      reason: text,
      ...(state.verifier_cost !== undefined
        ? { costUsd: state.verifier_cost }
        : {}),
      feedback: `Runner decision on ${claimedEvalId ? JSON.stringify(claimedEvalId.slice(0, MAX_ID_CHARS)) : "your candidate"}: ${verdict} - ${text}`,
      ...(verdict === "promoted" && state.promoted
        ? { promoted: state.promoted }
        : {}),
    };
  };

  try {
    return await judge(options, deps, state, finish);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return finish("rejected", `promotion check failed: ${message}`);
  }
}

async function judge(
  options: JudgeCandidateOptions,
  deps: Partial<PromotionDeps>,
  state: JudgeState,
  finish: (
    verdict: PromotionEvent["verdict"],
    reason: string,
  ) => Promise<PromotionDecision>,
): Promise<PromotionDecision> {
  const { projectPath, claimedEvalId, iterationStartedAt, lockedFiles } =
    options;
  const verify = deps.verify ?? verifyCandidate;
  const gitHead = deps.gitHead ?? defaultGitHead;
  const reject = (reason: string) => finish("rejected", reason);

  if (!claimedEvalId) {
    return reject(
      'candidate_complete needs the eval it is based on: <candidate_complete eval_id="...">',
    );
  }

  // The runner's own record of the eval, from this iteration (never an eval event in log.jsonl)
  const record = await readEvalRecord(projectPath, claimedEvalId);
  const evalEvent =
    record &&
    record.ts >= iterationStartedAt &&
    // A worker cannot hand in the other worker's eval
    (options.worker === undefined || record.worker === options.worker)
      ? record
      : null;
  if (!evalEvent) {
    return reject(
      "no eval with that eval_id was run in this iteration; run ml-ralph eval on the candidate first",
    );
  }
  const metrics = await readEvalMetrics(projectPath, claimedEvalId);
  if (!metrics) return reject("the eval has no readable metrics.json");
  if (metrics.status !== "ok" || evalEvent.status !== "ok") {
    return reject(
      metrics.status === "failed"
        ? `the eval failed: ${metrics.reason}`
        : "the eval did not finish with status ok",
    );
  }
  if (!withinLock(metrics, lockedFiles)) {
    return reject(
      "the eval was scored under a different eval lock; run it again",
    );
  }
  // An eval from before candidate hashing cannot show what it scored
  if (!metrics.candidate_hash) return reject("candidate_hash_missing");

  // contract.json decides direction and baseline; trust it only while it matches the lock
  let contract: EvalContract;
  try {
    const bytes = new Uint8Array(
      await Bun.file(`${projectPath}/${CONTRACT_PATH}`).arrayBuffer(),
    );
    if (sha256(bytes) !== lockedFiles["contract.json"]) {
      return reject("contract.json no longer matches the eval lock");
    }
    const validation = validateEvalContract(
      JSON.parse(new TextDecoder().decode(bytes)),
    );
    if (!validation.valid) return reject("contract.json is invalid");
    contract = validation.contract;
  } catch {
    return reject("contract.json could not be read");
  }

  // The incumbent, with its score from its own metrics.json
  let incumbent: Incumbent | null = null;
  let incumbentMetrics: EvalMetricsOk | null = null;
  let staleNote = "";
  const stored = await readIncumbent(projectPath);
  if (stored.state === "invalid") {
    return reject(
      "incumbent.json is unreadable, so there is nothing to compare with",
    );
  }
  if (stored.state === "ok") {
    const found = await readEvalMetrics(projectPath, stored.incumbent.eval_id);
    if (found?.status !== "ok") {
      return reject(
        `the incumbent's eval ${stored.incumbent.eval_id} has no usable metrics.json`,
      );
    }
    if (withinLock(found, lockedFiles)) {
      incumbent = stored.incumbent;
      incumbentMetrics = found;
      state.incumbent_eval_id = incumbent.eval_id;
    } else {
      staleNote = `incumbent ${stored.incumbent.eval_id} was scored under an earlier lock and is ignored; `;
    }
  }

  const referenceMean = incumbentMetrics?.mean ?? contract.baseline_score;
  const referenceName = incumbentMetrics
    ? `incumbent ${incumbentMetrics.eval_id}`
    : "baseline_score";
  state.candidate_mean = metrics.mean;
  state.reference_mean = referenceMean;

  const score = decideOnScore({
    direction: contract.direction,
    candidateMean: metrics.mean,
    candidateStd: metrics.std,
    referenceMean,
    referenceStd: incumbentMetrics?.std ?? 0,
  });
  const scoreText = `mean ${fmt(metrics.mean)} vs ${referenceName} ${fmt(referenceMean)} (${contract.direction === "max" ? "higher" : "lower"} is better): improvement ${fmt(score.improvement)}, seed noise ${fmt(score.margin)}`;
  if (!score.beats) {
    return reject(
      `${staleNote}${scoreText}; not better by more than the seed noise`,
    );
  }

  // Only a candidate that already wins on score is worth a verifier session
  const current = await gitHead(options.gitPath ?? projectPath, true);
  if (!current.ok) return reject(current.error);
  // The candidate is the commit the eval scored: HEAD, or (a background eval) a commit HEAD has since built on
  const head = { ok: true as const, ref: metrics.sha ?? current.ref };
  if (
    head.ref !== current.ref &&
    !(await (deps.isAncestor ?? defaultIsAncestor)(
      options.gitPath ?? projectPath,
      head.ref,
      current.ref,
    ))
  ) {
    return reject(
      `the eval scored commit ${head.ref.slice(0, 7)}, which is not in HEAD ${current.ref.slice(0, 7)}'s history; run ml-ralph eval again on the committed candidate`,
    );
  }
  const hashError = await committedCandidateCheck(
    projectPath,
    options.gitPath ?? projectPath,
    metrics,
    head.ref !== current.ref ? head.ref : null,
  );
  if (hashError) return reject(hashError);
  const baselineRef = await readBaselineRef(projectPath);
  const referenceRef = incumbent?.ref ?? baselineRef;
  if (!referenceRef) {
    return reject(
      "no baseline commit was recorded, so there is nothing to diff against",
    );
  }

  const hypothesis = pickHypothesis(
    await readLogFile(projectPath),
    iterationStartedAt,
    options.worker,
  );
  if (!hypothesis) {
    return reject("no hypothesis with rubrics was logged for this candidate");
  }

  const verifierOptions: VerifyCandidateOptions = {
    projectPath,
    hypothesis,
    candidateRef: head.ref,
    baselineRef: baselineRef ?? referenceRef,
    ...(incumbent ? { incumbentRef: incumbent.ref } : {}),
    ...(options.onInvalidEvent
      ? { onInvalidEvent: options.onInvalidEvent }
      : {}),
    ...(options.worker ? { worker: options.worker } : {}),
  };
  const verdict = await verify(verifierOptions);
  state.verifier_id = verdict.id;
  if (verdict.costUsd !== undefined) state.verifier_cost = verdict.costUsd;
  if (verdict.verdict !== "approve") return reject(verdict.feedback);

  const promoted: Incumbent = {
    eval_id: metrics.eval_id,
    candidate: metrics.candidate,
    ref: head.ref,
    verifier_id: verdict.id,
    promoted_at: new Date().toISOString(),
  };
  const target = await incumbentFile(projectPath);
  await mkdir(dirname(target), { recursive: true });
  await Bun.write(`${target}.tmp`, `${JSON.stringify(promoted, null, 2)}\n`);
  await rename(`${target}.tmp`, target);
  // The promotion stands even when the tag cannot be moved
  const tagError = await (deps.tagBest ?? defaultTagBest)(
    projectPath,
    head.ref,
  );
  if (tagError !== null) {
    try {
      await appendValidatedEvent(
        projectPath,
        {
          type: "tag_failed",
          ...(options.worker ? { worker: options.worker } : {}),
          tag: BEST_TAG,
          sha: head.ref,
          eval_id: metrics.eval_id,
          error: oneLine(tagError),
        },
        options.onInvalidEvent,
      );
    } catch {
      // Best effort, like the promotion event itself
    }
  }
  state.promoted = {
    evalId: metrics.eval_id,
    searchScore: metrics.mean,
    contract,
    candidateRef: head.ref,
    baselineRef: baselineRef ?? referenceRef,
    hypothesis,
  };
  return finish("promoted", `${staleNote}${scoreText}; verifier approved`);
}

/**
 * Hash the candidate as committed and compare it with the eval's
 * candidate_hash. `olderRef` is the commit the eval scored when HEAD has since
 * moved on (a background eval): the candidate is then hashed in a checkout of
 * that commit, as the eval saw it; otherwise in the clean working tree.
 */
async function committedCandidateCheck(
  projectDir: string,
  workDir: string,
  metrics: EvalMetricsOk,
  olderRef: string | null,
) {
  const check = (dir: string) =>
    checkCandidateHash(resolve(dir, metrics.candidate), metrics.candidate_hash);
  if (!olderRef) return check(workDir);
  return withSnapshot(
    { projectDir, workDir, sha: olderRef, id: `promotion-${metrics.eval_id}` },
    check,
  );
}

/**
 * The rubrics the verifier applies: those of every hypothesis logged during
 * this iteration (so citing one weak hypothesis does not drop a strict one),
 * or of the most recent hypothesis when none was logged in it.
 */
function pickHypothesis(
  events: Awaited<ReturnType<typeof readLogFile>>,
  iterationStartedAt: string,
  worker?: number,
): VerifyCandidateOptions["hypothesis"] | null {
  const hypotheses = events.filter(
    (e): e is HypothesisEvent =>
      e.type === "hypothesis" &&
      (worker === undefined || e.worker === worker) &&
      Array.isArray(e.rubrics) &&
      e.rubrics.length > 0,
  );
  const recent = hypotheses.filter((h) => h.ts >= iterationStartedAt);
  const chosen = recent.length > 0 ? recent : hypotheses.slice(-1);
  if (chosen.length === 0) return null;
  return {
    id: chosen.map((h) => h.id).join(", "),
    hypothesis: chosen
      .map((h) => `${h.id}: ${h.claim ?? h.hypothesis ?? ""}`)
      .join("\n"),
    rubrics: chosen.flatMap((h) => h.rubrics),
  };
}
