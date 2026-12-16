/**
 * Ablations - after a completed run, revert each commit between the baseline
 * and ralph/best one at a time and score the result with the locked evaluator.
 * Evidence only: nothing here promotes, moves a tag or touches the project's
 * working tree (every revert happens in a throwaway git worktree).
 */

import { lstat, readdir, realpath, rm, unlink } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { readConfigCount } from "./config-count.ts";
import { readLockedEval, scoreCandidate } from "./eval-command.ts";
import { BEST_TAG, runGit } from "./git.ts";
import { readBaselineRef, readIncumbent } from "./promotion.ts";
import {
  type CommandWrapper,
  commandWrapper,
  sandboxProjectPath,
} from "./sandbox.ts";
import { linkUntracked } from "./snapshot.ts";

const DEFAULT_MAX_ABLATIONS = 5;
const ABLATION_DIR = ".ml-ralph/ablation";

type AblationSkip = "cap" | "budget" | "stopped";

/** One row of the report's Ablations table; `evalId` links failed evals too */
export interface AblationRow {
  /** The commit that was reverted */
  sha: string;
  status: "ok" | "failed" | "skipped";
  /** "cap" | "budget" | "stopped" when skipped, the cause when failed */
  reason?: string;
  evalId?: string;
  mean?: number;
  std?: number;
}

/** The `ablation` log event for one finished row */
function ablationEvent(
  runId: string,
  row: AblationRow,
): Record<string, unknown> {
  return {
    type: "ablation",
    run_id: runId.slice(0, 100),
    reverted_sha: row.sha,
    status: row.status,
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.evalId ? { eval_id: row.evalId } : {}),
    ...(row.mean !== undefined ? { mean: row.mean } : {}),
    ...(row.std !== undefined ? { std: row.std } : {}),
  };
}

export type AblationOutcome =
  | { state: "disabled" }
  | { state: "none" }
  | { state: "ran"; rows: AblationRow[] };

export type MaxAblationsResult =
  | { ok: true; max: number }
  | { ok: false; error: string };

/** `max_ablations` from config.json: a non-negative integer, default 5, 0 disables */
export async function readMaxAblations(
  projectPath: string,
): Promise<MaxAblationsResult> {
  const result = await readConfigCount(
    projectPath,
    "max_ablations",
    DEFAULT_MAX_ABLATIONS,
  );
  return result.ok ? { ok: true, max: result.value } : result;
}

/** ralph/best and the commits after the baseline that lead to it, oldest first; null when nothing was promoted */
async function deriveAblations(
  projectPath: string,
): Promise<{ best: string; commits: string[] } | null> {
  const incumbent = await readIncumbent(projectPath);
  if (incumbent.state !== "ok") return null;
  const baseline = await readBaselineRef(projectPath);
  if (!baseline) return null;
  const tag = await runGit(projectPath, [
    "rev-parse",
    "--verify",
    `refs/tags/${BEST_TAG}^{commit}`,
  ]);
  const best = tag.code === 0 ? tag.out.trim() : incumbent.incumbent.ref;
  const base = await runGit(projectPath, [
    "rev-parse",
    "--verify",
    `${baseline}^{commit}`,
  ]);
  if (base.code !== 0 || base.out.trim() === best) return null;
  const list = await runGit(projectPath, [
    "rev-list",
    "--reverse",
    "--no-merges",
    `${base.out.trim()}..${best}`,
  ]);
  if (list.code !== 0) return null;
  const commits = list.out.split("\n").filter(Boolean);
  return commits.length > 0 ? { best, commits } : null;
}

export interface AblationOptions {
  projectPath: string;
  runId: string;
  maxAblations: number;
  /** Why no more ablations may start (budget caps, a stop), or null to go on */
  stopReason: () => Exclude<AblationSkip, "cap"> | null;
  /** Called with each finished row, so the runner can log it */
  onRow: (row: AblationRow) => Promise<void>;
  python?: string;
  /** Docker mode: run the evaluator, and with it the reverted candidate code, in a container as search evals do */
  wrap?: CommandWrapper;
}

const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];
const IDENTITY = [
  "-c",
  "user.name=ml-ralph",
  "-c",
  "user.email=ml-ralph@localhost",
];

/**
 * Run the ablation phase. Never throws and never changes ralph/best: each
 * revert is committed on a detached worktree under .ml-ralph/ablation/.
 */
export async function runAblations(
  o: AblationOptions,
): Promise<AblationOutcome> {
  const { projectPath } = o;
  if (o.maxAblations === 0) return { state: "disabled" };
  const derived = await deriveAblations(projectPath).catch(() => null);
  if (!derived) return { state: "none" };

  const rows: AblationRow[] = [];
  const push = async (row: AblationRow) => {
    rows.push(row);
    await o.onRow(row);
  };
  const { best, commits } = derived;
  const failAll = async (from: number, reason: string) => {
    for (const sha of commits.slice(from)) {
      await push({ sha, status: "failed", reason });
    }
  };

  const locked = await readLockedEval(projectPath);
  if (!locked.ok) {
    await failAll(0, oneLine(locked.error));
    return { state: "ran", rows };
  }
  const incumbent = await readIncumbent(projectPath);
  const candidate =
    incumbent.state === "ok" ? incumbent.incumbent.candidate : "";
  // The container mounts the real path, so every path handed to it must be the real one
  const projectAbs = await realpath(projectPath).catch(() =>
    resolve(projectPath),
  );
  o = { ...o, projectPath: projectAbs };
  const candidateRel = isAbsolute(candidate)
    ? relative(projectAbs, candidate)
    : candidate;
  if (!candidateRel || candidateRel.startsWith("..")) {
    await failAll(
      0,
      "the incumbent's candidate is not a path inside the project",
    );
    return { state: "ran", rows };
  }

  const dir = join(projectAbs, ABLATION_DIR, o.runId);
  await rm(dir, { recursive: true, force: true }).catch(() => {
    // A leftover from an earlier phase may not exist; worktree add reports real trouble
  });
  const added = await runGit(projectAbs, [
    "worktree",
    "add",
    "--detach",
    dir,
    best,
  ]);
  if (added.code !== 0) {
    await failAll(0, oneLine(`worktree: ${added.err}`));
    return { state: "ran", rows };
  }

  // The project's untracked top-level entries (data, a virtualenv), linked
  // exactly as the promotion gate's checkout links them. Linked once at
  // ralph/best, before any revert, so a tracked file a revert removes is never
  // linked back in from the project; each ablation's clean keeps the links.
  let linked: string[] = [];
  try {
    linked = await linkedEntries(o.projectPath, dir);
    for (const [i, sha] of commits.entries()) {
      if (i >= o.maxAblations) {
        await push({ sha, status: "skipped", reason: "cap" });
        continue;
      }
      const stop = o.stopReason();
      if (stop) {
        await push({ sha, status: "skipped", reason: stop });
        continue;
      }
      await push(
        await ablateOne(o, locked, dir, best, sha, candidateRel, linked),
      );
    }
  } finally {
    // Unlink first, so removing the worktree can never reach a link's target
    for (const name of linked) {
      await unlink(join(dir, name)).catch(() => {
        // Already gone; worktree removal below takes the rest
      });
    }
    await runGit(projectAbs, ["worktree", "remove", "--force", dir]);
    await rm(dir, { recursive: true, force: true }).catch(() => {
      // Cleanup is best effort: the next phase removes the directory before reuse
    });
    await runGit(projectAbs, ["worktree", "prune"]);
  }
  return { state: "ran", rows };
}

/** Run `linkUntracked` on the worktree and return the names it linked */
async function linkedEntries(projectPath: string, dir: string) {
  const before = new Set(await readdir(dir));
  await linkUntracked(projectPath, dir);
  const names: string[] = [];
  for (const name of await readdir(dir)) {
    if (before.has(name)) continue;
    const stat = await lstat(join(dir, name)).catch(() => null);
    if (stat?.isSymbolicLink()) names.push(name);
  }
  return names.sort();
}

const oneLine = (text: string) => {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 197)}...` : line;
};

async function ablateOne(
  o: AblationOptions,
  locked: Extract<Awaited<ReturnType<typeof readLockedEval>>, { ok: true }>,
  dir: string,
  best: string,
  sha: string,
  candidateRel: string,
  linked: string[],
): Promise<AblationRow> {
  try {
    await runGit(dir, ["reset", "--hard", best]);
    // -x drops ignored files too, but -e rules still apply: the links stay
    await runGit(dir, [
      "clean",
      "-fdx",
      ...linked.flatMap((name) => [
        "-e",
        `/${name.replace(/[\\*?[\]]/g, "\\$&")}`,
      ]),
    ]);
    const revert = await runGit(dir, [
      ...NO_HOOKS,
      "revert",
      "--no-commit",
      sha,
    ]);
    if (revert.code !== 0) {
      await runGit(dir, ["revert", "--abort"]);
      return {
        sha,
        status: "failed",
        reason: "revert did not apply cleanly",
      };
    }
    const commit = await runGit(dir, [
      ...NO_HOOKS,
      ...IDENTITY,
      "commit",
      "--allow-empty",
      "--no-verify",
      "-m",
      `ablation: revert ${sha}`,
    ]);
    const head = await runGit(dir, ["rev-parse", "HEAD"]);
    if (commit.code !== 0 || head.code !== 0) {
      return {
        sha,
        status: "failed",
        reason: oneLine(
          `could not commit the revert: ${commit.err || head.err}`,
        ),
      };
    }
    const result = await scoreCandidate({
      projectDir: resolve(o.projectPath),
      locked,
      sha: head.out.trim(),
      candidatePath: join(dir, candidateRel),
      wrap: o.wrap,
      python: o.python ?? (Bun.which("python") ? "python" : "python3"),
    });
    const m = result.metrics;
    if (!m) {
      return { sha, status: "failed", reason: oneLine(result.stderr) };
    }
    if (m.status === "ok") {
      return { sha, status: "ok", evalId: m.eval_id, mean: m.mean, std: m.std };
    }
    return {
      sha,
      status: "failed",
      reason: oneLine(m.reason),
      evalId: m.eval_id,
    };
  } catch (error) {
    return {
      sha,
      status: "failed",
      reason: oneLine(error instanceof Error ? error.message : String(error)),
    };
  }
}

export interface AblationPhaseOptions
  extends Omit<AblationOptions, "onRow" | "wrap"> {
  /** Docker mode's binary, or null when evals run on the host */
  dockerBin: string | null;
  /** Writes one log event: an `ablation` row, or `report_failed` when the phase broke */
  log: (event: Record<string, unknown>) => Promise<void>;
}

/**
 * The runner's ablation phase: logs every row, and on an unexpected failure
 * logs report_failed and returns undefined. Never throws.
 */
export async function runAblationPhase(
  o: AblationPhaseOptions,
): Promise<AblationOutcome | undefined> {
  try {
    // Sandbox mode: the reverted candidate is the agent's code, so it runs in a container as search evals do
    const wrap = o.dockerBin
      ? commandWrapper(o.dockerBin, await sandboxProjectPath(o.projectPath))
      : undefined;
    return await runAblations({
      ...o,
      wrap,
      onRow: (row) => o.log(ablationEvent(o.runId, row)),
    });
  } catch (error) {
    await o
      .log({
        type: "report_failed",
        run_id: o.runId.slice(0, 100),
        reason: oneLine(
          `ablations: ${error instanceof Error ? error.message : String(error)}`,
        ),
      })
      .catch(() => {
        // The run still ends with its report even if this line could not be written
      });
    return undefined;
  }
}
