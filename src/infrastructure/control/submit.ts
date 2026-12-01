/**
 * `ml-ralph submit` - send the incumbent to Kaggle and record its scores
 *
 * The operator's command, refused inside a research session. It checks out
 * the incumbent's commit in a temporary git worktree, runs the project's
 * build command there (it writes the file named by $ML_RALPH_SUBMISSION),
 * sends that file with the Kaggle CLI and waits a while for the scores. The
 * record goes to the run store, outside the project, so the research agent
 * never sees a leaderboard score. File-upload competitions only: a code
 * competition is submitted from its notebook.
 */

import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { readVerifiedEvals } from "../ralph/eval-metrics.ts";
import { runGit } from "../ralph/git.ts";
import { readIncumbent } from "../ralph/promotion.ts";
import { INSIDE_RUN, insideRunSession } from "./ops.ts";
import { runDir } from "./run-store.ts";
import type { OpResult } from "./setup.ts";
import {
  readSubmissions,
  readSubmitConfig,
  type Submission,
  type SubmitConfig,
  writeSubmissions,
  writeSubmitConfig,
} from "./submissions.ts";

type Env = Record<string, string | undefined>;

export interface SubmitOptions {
  competition?: string;
  build?: string;
  /** Appended to the submission's description */
  message?: string;
  /** Build the file but send nothing */
  dryRun?: boolean;
  env?: Env;
  kaggleBin?: string;
  /** How long to wait for Kaggle to score the submission (default 3 minutes) */
  waitMs?: number;
  pollMs?: number;
  buildTimeoutMs?: number;
}

interface Exec {
  code: number;
  out: string;
  err: string;
}

async function exec(
  argv: string[],
  options: { cwd?: string; env?: Env; timeoutMs?: number } = {},
): Promise<Exec> {
  try {
    const proc = Bun.spawn(argv, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      env: (options.env ?? process.env) as Record<string, string>,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...(options.timeoutMs ? { timeout: options.timeoutMs } : {}),
    });
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, out, err };
  } catch (error) {
    return {
      code: 127,
      out: "",
      err: error instanceof Error ? error.message : String(error),
    };
  }
}

/** RFC 4180 rows: quoted fields may hold commas, quotes ("") and newlines */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i] as string;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        field += '"';
        i++;
      } else if (c === '"') quoted = false;
      else field += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(field);
      field = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(field);
      if (row.some((f) => f !== "")) rows.push(row);
      row = [];
      field = "";
    } else field += c;
  }
  row.push(field);
  if (row.some((f) => f !== "")) rows.push(row);
  return rows;
}

export interface KaggleSubmission {
  ref: string | null;
  description: string;
  status: Submission["status"];
  public_score: number | null;
  private_score: number | null;
}

const score = (value: string | undefined): number | null => {
  if (value === undefined || value.trim() === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

/** COMPLETE, SubmissionStatus.COMPLETE, complete ... */
function normalizeStatus(value: string | undefined): Submission["status"] {
  const s = (value ?? "").toLowerCase();
  if (s.includes("complete")) return "complete";
  if (s.includes("error")) return "error";
  return "pending";
}

/** `kaggle competitions submissions <c> -v`: a header row, then one row per submission */
export function parseSubmissionList(csv: string): KaggleSubmission[] {
  const [header, ...rows] = parseCsv(csv);
  if (!header) return [];
  const col = (name: string) =>
    header.findIndex((h) => h.trim().toLowerCase() === name.toLowerCase());
  const at = { ref: col("ref"), description: col("description") };
  const status = col("status");
  const pub = col("publicScore");
  const priv = col("privateScore");
  if (at.description < 0) return [];
  return rows.map((r) => ({
    ref: at.ref >= 0 ? (r[at.ref] ?? null) || null : null,
    description: r[at.description] ?? "",
    status: normalizeStatus(r[status]),
    public_score: score(r[pub]),
    private_score: score(r[priv]),
  }));
}

async function listKaggle(
  competition: string,
  kaggleBin: string,
  env: Env,
): Promise<OpResult<{ submissions: KaggleSubmission[] }>> {
  const result = await exec(
    [kaggleBin, "competitions", "submissions", competition, "-v"],
    { env },
  );
  if (result.code !== 0) {
    return {
      ok: false,
      error: `kaggle could not list the submissions: ${(result.err || result.out).trim()}`,
    };
  }
  return { ok: true, submissions: parseSubmissionList(result.out) };
}

/** Fill in Kaggle's scores for a record, matched by the token in its description */
function applyKaggle(
  record: Submission,
  listed: KaggleSubmission[],
): Submission {
  const token = /\[mlr:[^\]]+\]/.exec(record.description)?.[0];
  const match = token
    ? listed.find((k) => k.description.includes(token))
    : undefined;
  if (!match) return record;
  return {
    ...record,
    status: match.status,
    public_score: match.public_score,
    private_score: match.private_score,
    kaggle_ref: match.ref ?? record.kaggle_ref,
  };
}

/** The flags given now, else the ones the last successful submit stored */
async function resolveConfig(
  projectPath: string,
  options: SubmitOptions,
  env: Env,
): Promise<OpResult<{ config: SubmitConfig; changed: boolean }>> {
  const stored = await readSubmitConfig(projectPath, env);
  const competition = options.competition ?? stored.competition;
  const build = options.build ?? stored.build;
  if (!competition || !build) {
    return {
      ok: false,
      error:
        "the first submit of a project needs --competition <slug> and --build '<command that writes $ML_RALPH_SUBMISSION>'; later ones reuse them",
    };
  }
  return {
    ok: true,
    config: { competition, build },
    changed: competition !== stored.competition || build !== stored.build,
  };
}

/** Run the build command at `sha` in a throwaway worktree; the file it writes is kept */
async function buildAt(
  projectPath: string,
  sha: string,
  build: string,
  file: string,
  options: { env: Env; evalId: string; timeoutMs: number },
): Promise<OpResult> {
  const worktree = `${file}.worktree`;
  const added = await runGit(projectPath, [
    "worktree",
    "add",
    "--detach",
    worktree,
    sha,
  ]);
  if (added.code !== 0) {
    return {
      ok: false,
      error: `could not check out ${sha.slice(0, 7)}: ${added.err.trim()}`,
    };
  }
  try {
    const result = await exec(["sh", "-c", build], {
      cwd: worktree,
      timeoutMs: options.timeoutMs,
      env: {
        ...options.env,
        ML_RALPH_SUBMISSION: file,
        ML_RALPH_PROJECT_DIR: projectPath,
        ML_RALPH_EVAL_ID: options.evalId,
        ML_RALPH_COMMIT: sha,
      },
    });
    await Bun.write(`${file}.build.log`, `${result.out}${result.err}`);
    if (result.code !== 0) {
      return {
        ok: false,
        error: `the build command failed (exit ${result.code}); its output is in ${file}.build.log`,
      };
    }
    const out = Bun.file(file);
    if (!(await out.exists()) || out.size === 0) {
      return {
        ok: false,
        error: `the build command did not write $ML_RALPH_SUBMISSION (${file})`,
      };
    }
    return { ok: true };
  } finally {
    await runGit(projectPath, ["worktree", "remove", "--force", worktree]);
    await rm(worktree, { recursive: true, force: true });
    await runGit(projectPath, ["worktree", "prune"]);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitForScore(
  record: Submission,
  kaggleBin: string,
  env: Env,
  waitMs: number,
  pollMs: number,
): Promise<Submission> {
  const deadline = Date.now() + waitMs;
  let current = record;
  do {
    const listed = await listKaggle(record.competition, kaggleBin, env);
    if (listed.ok) current = applyKaggle(current, listed.submissions);
    if (current.status !== "pending" || Date.now() >= deadline) break;
    await sleep(pollMs);
  } while (Date.now() < deadline);
  return current;
}

export async function submitIncumbent(
  projectPath: string,
  options: SubmitOptions = {},
): Promise<OpResult<{ submission: Submission | null; file: string }>> {
  const env = options.env ?? process.env;
  if (insideRunSession(env)) return INSIDE_RUN;
  const resolved = await resolveConfig(projectPath, options, env);
  if (!resolved.ok) return resolved;
  const { competition, build } = resolved.config;

  const incumbent = await readIncumbent(projectPath);
  if (incumbent.state !== "ok") {
    return {
      ok: false,
      error: "no incumbent: the runner has not promoted a candidate yet",
    };
  }
  const { eval_id: evalId, ref: sha } = incumbent.incumbent;
  const evals = await readVerifiedEvals(projectPath);

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dir = join(await runDir(projectPath, env), "submissions");
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${stamp}-${evalId}.csv`);
  const built = await buildAt(projectPath, sha, build, file, {
    env,
    evalId,
    timeoutMs: options.buildTimeoutMs ?? 2 * 3_600_000,
  });
  if (!built.ok) return built;
  // Remembered once they have worked, so a mistyped command is not reused
  if (resolved.changed)
    await writeSubmitConfig(projectPath, resolved.config, env);
  if (options.dryRun) return { ok: true, submission: null, file };

  const description = `ml-ralph ${evalId} ${sha.slice(0, 7)} [mlr:${stamp}]${options.message ? ` ${options.message}` : ""}`;
  const kaggleBin = options.kaggleBin ?? "kaggle";
  const sent = await exec(
    [
      kaggleBin,
      "competitions",
      "submit",
      competition,
      "-f",
      file,
      "-m",
      description,
    ],
    { env },
  );
  if (sent.code !== 0) {
    return {
      ok: false,
      error: `kaggle refused the submission: ${(sent.err || sent.out).trim()}`,
    };
  }

  const record = await waitForScore(
    {
      ts: new Date().toISOString(),
      competition,
      eval_id: evalId,
      sha,
      search_score: evals.get(evalId)?.mean ?? null,
      public_score: null,
      private_score: null,
      kaggle_ref: null,
      status: "pending",
      description,
    },
    kaggleBin,
    env,
    options.waitMs ?? 180_000,
    options.pollMs ?? 10_000,
  );
  await writeSubmissions(
    projectPath,
    [...(await readSubmissions(projectPath, env)), record],
    env,
  );
  return { ok: true, submission: record, file };
}

/** Ask Kaggle again for the scores of every submission still pending */
export async function refreshSubmissions(
  projectPath: string,
  options: { env?: Env; kaggleBin?: string } = {},
): Promise<OpResult<{ submissions: Submission[]; updated: number }>> {
  const env = options.env ?? process.env;
  if (insideRunSession(env)) return INSIDE_RUN;
  const records = await readSubmissions(projectPath, env);
  const pending = new Set(
    records.filter((r) => r.status === "pending").map((r) => r.competition),
  );
  let updated = 0;
  let next = records;
  for (const competition of pending) {
    const listed = await listKaggle(
      competition,
      options.kaggleBin ?? "kaggle",
      env,
    );
    if (!listed.ok) return listed;
    next = next.map((r) => {
      if (r.competition !== competition || r.status !== "pending") return r;
      const applied = applyKaggle(r, listed.submissions);
      if (applied.status !== "pending") updated++;
      return applied;
    });
  }
  if (updated > 0) await writeSubmissions(projectPath, next, env);
  return { ok: true, submissions: next, updated };
}
