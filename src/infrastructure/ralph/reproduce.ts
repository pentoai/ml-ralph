/**
 * `ml-ralph reproduce <eval_id>` - score a recorded eval again from its commit
 *
 * Checks the eval's commit out into a throwaway detached worktree (with the
 * project's untracked top-level entries linked in, as the promotion gate
 * does), checks the candidate still hashes to the eval's candidate_hash, runs
 * the locked evaluator on the search split with the eval's seeds and compares
 * the new mean with the recorded one. It writes nothing to log.jsonl or the
 * records store: reproducing an eval is a check, not an eval.
 */

import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { checkCandidateHash } from "./candidate-hash.ts";
import {
  DEFAULT_EVAL_TIMEOUT_SECONDS,
  defaultPython,
  readLockedEval,
  runEvaluatorSeeds,
  summarize,
} from "./eval-command.ts";
import { type EvalMetricsOk, readEvalMetrics } from "./eval-metrics.ts";
import { runGit } from "./git.ts";
import { readStoredLock } from "./lock-store.ts";
import { recordsDir } from "./records.ts";
import {
  buildCommand,
  type CommandWrapper,
  commandWrapper,
  readSandboxMode,
  SANDBOX_IMAGE,
} from "./sandbox.ts";
import { linkUntracked, SNAPSHOTS_DIR } from "./snapshot.ts";

/** Where `ml-ralph eval` puts the candidate when the ablation phase scores a revert */
const ABLATION_PREFIX = ".ml-ralph/ablation/";

export interface ScoreSummary {
  mean: number;
  std: number;
}

export interface ReproduceReport {
  eval_id: string;
  sha: string;
  candidate: string;
  split: string;
  seeds: number[];
  recorded: ScoreSummary;
  reproduced: ScoreSummary & { scores: { seed: number; score: number }[] };
  /** max(recorded std, reproduced std): how far the means may lie apart */
  tolerance: number;
  difference: number;
  verdict: "reproduced" | "diverged";
}

export type ReproduceOutcome =
  | { kind: "refused"; error: string }
  | {
      kind: "failed";
      evalId: string;
      seed?: number;
      code: string;
      reason: string;
    }
  | { kind: "done"; report: ReproduceReport };

export interface ReproduceOptions {
  python?: string;
  /** Overrides config.json `sandbox` */
  sandbox?: "docker" | "none";
  /** Docker binary in sandbox mode (default: docker) */
  docker?: string;
}

const refuse = (error: string): ReproduceOutcome => ({
  kind: "refused",
  error,
});

/**
 * The verdict: reproduced when the means lie within the larger of the two
 * seed stds of each other, which is exact equality when both stds are 0
 */
export function compareScores(
  recorded: ScoreSummary,
  reproduced: ScoreSummary,
): Pick<ReproduceReport, "tolerance" | "difference" | "verdict"> {
  const tolerance = Math.max(recorded.std, reproduced.std);
  const difference = Math.abs(reproduced.mean - recorded.mean);
  return {
    tolerance,
    difference,
    verdict: difference <= tolerance ? "reproduced" : "diverged",
  };
}

const isDir = (path: string) =>
  stat(path)
    .then((s) => s.isDirectory())
    .catch(() => false);

/** The recorded eval, or why it cannot be reproduced; reads only the records and lock stores */
async function checkRecord(
  projectDir: string,
  evalId: string,
): Promise<
  | { ok: true; metrics: EvalMetricsOk & { sha: string } }
  | { ok: false; error: string }
> {
  if (!(await isDir(await recordsDir(projectDir)))) {
    return {
      ok: false,
      error:
        "no records store exists for this project: nothing has been scored",
    };
  }
  const metrics = await readEvalMetrics(projectDir, evalId);
  if (!metrics) {
    return {
      ok: false,
      error: `eval ${evalId} has no metrics.json in the records store`,
    };
  }
  if (metrics.status !== "ok") {
    return {
      ok: false,
      error: `eval ${evalId} has status ${metrics.status}, so it has no score to reproduce`,
    };
  }
  if (metrics.candidate.startsWith(ABLATION_PREFIX)) {
    return {
      ok: false,
      error: `eval ${evalId} is an ablation eval: it scored a revert commit the ablation phase made and threw away`,
    };
  }
  const stored = await readStoredLock(projectDir);
  if (
    !stored ||
    stored.files["contract.json"] !== metrics.contract_hash ||
    stored.files["evaluate.py"] !== metrics.evaluate_hash
  ) {
    return {
      ok: false,
      error: `eval ${evalId} was scored under a different eval lock than the current one`,
    };
  }
  const { sha } = metrics;
  if (!sha) {
    return {
      ok: false,
      error: `eval ${evalId} is not tied to a commit (sha: null)`,
    };
  }
  const found = await runGit(projectDir, ["cat-file", "-e", `${sha}^{commit}`]);
  if (found.code !== 0) {
    return {
      ok: false,
      error: `commit ${sha} of eval ${evalId} is not in the repository`,
    };
  }
  if (!metrics.candidate_hash) {
    return {
      ok: false,
      error: `candidate_hash_missing: eval ${evalId} has no candidate hash`,
    };
  }
  return { ok: true, metrics: { ...metrics, sha } };
}

/** The container wrapper in Docker sandbox mode, undefined on the host, or why Docker cannot be used */
async function sandboxWrapper(
  projectDir: string,
  options: ReproduceOptions,
): Promise<{ ok: true; wrap?: CommandWrapper } | { ok: false; error: string }> {
  let mode = options.sandbox;
  if (mode === undefined) {
    const read = await readSandboxMode(projectDir);
    if (!read.ok) return read;
    mode = read.mode;
  }
  if (mode !== "docker") return { ok: true };
  const docker = options.docker ?? "docker";
  const run = (args: string[]) => {
    try {
      const proc = Bun.spawnSync([docker, ...args], {
        stdout: "ignore",
        stderr: "pipe",
      });
      return { code: proc.exitCode, err: proc.stderr.toString() };
    } catch (error) {
      return {
        code: 127,
        err: error instanceof Error ? error.message : String(error),
      };
    }
  };
  const info = run(["info", "--format", "{{.ServerVersion}}"]);
  if (info.code !== 0) {
    const why = info.err.trim().split("\n")[0] || `exit ${info.code}`;
    return {
      ok: false,
      error: `sandbox docker: Docker is unavailable (\`${docker} info\` failed: ${why})`,
    };
  }
  if (run(["image", "inspect", SANDBOX_IMAGE]).code !== 0) {
    return {
      ok: false,
      error: `sandbox docker: image ${SANDBOX_IMAGE} is missing; build it with: ${buildCommand(docker)}`,
    };
  }
  return { ok: true, wrap: commandWrapper(docker, projectDir) };
}

/**
 * A detached worktree of `sha` under .ml-ralph/snapshots/, removed by
 * `remove()` and, should the process exit first (SIGINT, SIGTERM), by an exit
 * hook. Synchronous removal, so the hook can run it.
 */
async function throwawayWorktree(
  projectDir: string,
  sha: string,
  evalId: string,
) {
  const parent = join(projectDir, SNAPSHOTS_DIR);
  const hadParent = existsSync(parent);
  const dir = join(
    parent,
    `reproduce-${evalId}-${randomBytes(3).toString("hex")}`,
  );
  const git = (args: string[]) =>
    Bun.spawnSync(["git", ...args], {
      cwd: projectDir,
      stdout: "ignore",
      stderr: "ignore",
    });
  let removed = false;
  const remove = () => {
    if (removed) return;
    removed = true;
    git(["worktree", "remove", "--force", dir]);
    rmSync(dir, { recursive: true, force: true });
    git(["worktree", "prune"]);
    if (!hadParent && existsSync(parent) && readdirSync(parent).length === 0) {
      rmdirSync(parent);
    }
  };
  // Exit from a signal handler, after any running seed's own handler has stopped its process
  const onSignal = (signal: NodeJS.Signals) => {
    setImmediate(() => process.exit(signal === "SIGINT" ? 130 : 143));
  };
  process.on("exit", remove);
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  const release = () => {
    remove();
    process.off("exit", remove);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
  };
  const added = await runGit(projectDir, [
    "worktree",
    "add",
    "--detach",
    dir,
    sha,
  ]);
  if (added.code !== 0) {
    release();
    return {
      ok: false as const,
      error: `could not check out ${sha}: ${added.err.trim().split("\n")[0]}`,
    };
  }
  return { ok: true as const, dir, release };
}

/**
 * Re-score eval `evalId` of the project at its commit. Refuses, running no
 * evaluator, unless the eval is a recorded `ok` search eval under the current
 * lock whose commit is in the repository and whose candidate still hashes to
 * its candidate_hash there. Writes no record and no log event.
 */
export async function reproduceEval(
  projectPath: string,
  evalId: string,
  options: ReproduceOptions = {},
): Promise<ReproduceOutcome> {
  // The container mounts the real path, so every path handed to it must be the real one
  const projectDir = await realpath(projectPath).catch(() =>
    resolve(projectPath),
  );
  const record = await checkRecord(projectDir, evalId);
  if (!record.ok) return refuse(record.error);
  const { metrics } = record;

  const locked = await readLockedEval(projectDir);
  if (!locked.ok) return refuse(locked.error);
  const sandbox = await sandboxWrapper(projectDir, options);
  if (!sandbox.ok) return refuse(sandbox.error);

  const tree = await throwawayWorktree(projectDir, metrics.sha, evalId);
  if (!tree.ok) return refuse(tree.error);
  try {
    await linkUntracked(projectDir, tree.dir);
    const candidatePath = isAbsolute(metrics.candidate)
      ? metrics.candidate
      : join(tree.dir, metrics.candidate);
    const hashError = await checkCandidateHash(
      candidatePath,
      metrics.candidate_hash,
    );
    if (hashError) {
      return refuse(
        `${hashError}: the candidate at ${metrics.sha} is not what eval ${evalId} scored`,
      );
    }

    const seeds = metrics.scores.map((s) => s.seed);
    const split = locked.contract.search_split;
    // Search split only: nothing here passes ML_RALPH_HOLDOUT_PATH, and runEvaluatorSeeds drops an inherited one
    const run = await runEvaluatorSeeds({
      python: options.python ?? defaultPython(),
      evaluateBytes: locked.evaluateBytes,
      projectDir,
      workDir: tree.dir,
      candidatePath,
      split,
      seeds,
      timeoutSeconds:
        locked.contract.eval_timeout_seconds ?? DEFAULT_EVAL_TIMEOUT_SECONDS,
      ...(sandbox.wrap ? { wrap: sandbox.wrap } : {}),
      interruptible: true,
    });
    if (!run.ok) {
      return {
        kind: "failed",
        evalId,
        ...(run.seed !== undefined ? { seed: run.seed } : {}),
        code: run.code ?? "executor_error",
        reason: run.reason,
      };
    }
    const scores = run.scores.map(({ seed, score }) => ({ seed, score }));
    const reproduced = summarize(scores.map((s) => s.score));
    const recorded = { mean: metrics.mean, std: metrics.std };
    return {
      kind: "done",
      report: {
        eval_id: evalId,
        sha: metrics.sha,
        candidate: metrics.candidate,
        split,
        seeds,
        recorded,
        reproduced: { ...reproduced, scores },
        ...compareScores(recorded, reproduced),
      },
    };
  } finally {
    tree.release();
  }
}
