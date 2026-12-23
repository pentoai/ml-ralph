/**
 * Setup checklist - what a project still needs before a run can start,
 * each item with the one thing to do about it
 */

import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { validateEvalContract } from "../../domain/validation/eval-contract.ts";
import { DEFAULT_AGENT } from "../ralph/agent.ts";
import { readBudgetCaps } from "../ralph/budget.ts";
import {
  describeEvalChanges,
  findEvalChanges,
  readEvalLock,
} from "../ralph/eval-lock.ts";
import { runGit } from "../ralph/git.ts";
import { holdoutConfigFile, readHoldoutPath } from "../ralph/holdout-config.ts";
import { isInitialized } from "../ralph/init.ts";

interface SetupCheck {
  id:
    | "initialized"
    | "claude_cli"
    | "git"
    | "prd"
    | "eval_script"
    | "eval_contract"
    | "prd_approved"
    | "eval_lock"
    | "holdout"
    | "budget";
  /** missing blocks a start; warning does not */
  status: "ok" | "missing" | "warning";
  detail: string;
  /** What to do when the status is not ok */
  fix?: string;
}

export interface SetupReport {
  /** True when nothing blocks `ml-ralph start` */
  ready: boolean;
  checks: SetupCheck[];
  /** The first thing to do next, in one line */
  next_step: string;
}

const PRD_PATH = ".ml-ralph/prd.json";
const EVAL_SCRIPT = ".ml-ralph/eval/evaluate.py";
const CONTRACT = ".ml-ralph/eval/contract.json";

type RawPrd = Record<string, unknown>;

async function readRawPrd(projectPath: string): Promise<RawPrd | null> {
  try {
    const value: unknown = await Bun.file(`${projectPath}/${PRD_PATH}`).json();
    return typeof value === "object" && value !== null && !Array.isArray(value)
      ? (value as RawPrd)
      : null;
  } catch {
    return null;
  }
}

const filled = (value: unknown) =>
  typeof value === "string" && value.trim().length > 0;

/** What a PRD needs before it can be approved: the fields the run report and the agent read */
function prdProblems(prd: RawPrd | null): string[] {
  if (!prd) return [`${PRD_PATH} is missing or not a JSON object`];
  const problems: string[] = [];
  for (const field of ["project", "problem", "goal"]) {
    if (!filled(prd[field])) problems.push(`${field} is empty`);
  }
  if (
    !Array.isArray(prd.success_criteria) ||
    prd.success_criteria.length === 0
  ) {
    problems.push("success_criteria is empty");
  }
  return problems;
}

async function contractProblems(projectPath: string): Promise<string[]> {
  const file = Bun.file(`${projectPath}/${CONTRACT}`);
  if (!(await file.exists())) return [`${CONTRACT} does not exist`];
  let parsed: unknown;
  try {
    parsed = await file.json();
  } catch (error) {
    return [
      `${CONTRACT} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
    ];
  }
  const result = validateEvalContract(parsed);
  return result.valid
    ? []
    : result.errors.map((e) => `${CONTRACT}: ${e.field} ${e.message}`);
}

async function gitCheck(projectPath: string): Promise<SetupCheck> {
  const head = await runGit(projectPath, ["rev-parse", "--verify", "HEAD"]);
  if (head.code === 0) {
    return { id: "git", status: "ok", detail: "git repository with a commit" };
  }
  return {
    id: "git",
    status: "missing",
    detail:
      "not a git repository with a commit: every eval is tied to a commit and promotion diffs against the baseline commit",
    fix: "run `git init && git add -A && git commit -m baseline` in the project",
  };
}

export interface SetupOptions {
  env?: Record<string, string | undefined>;
  /** The agents the run will use (default claude): only claude is checked here, `start` checks the rest */
  agents?: string[];
  /** Looks up the claude executable (tests) */
  which?: (bin: string) => string | null;
}

export async function checkSetup(
  projectPath: string,
  options: SetupOptions = {},
): Promise<SetupReport> {
  const env = options.env ?? process.env;
  const which = options.which ?? ((bin: string) => Bun.which(bin));
  const checks: SetupCheck[] = [];

  const initialized = await isInitialized(projectPath);
  checks.push(
    initialized
      ? { id: "initialized", status: "ok", detail: ".ml-ralph/ exists" }
      : {
          id: "initialized",
          status: "missing",
          detail: "the project has no .ml-ralph/ directory",
          fix: "run `ml-ralph init` (MCP tool: init)",
        },
  );

  if ((options.agents ?? [DEFAULT_AGENT]).includes(DEFAULT_AGENT)) {
    checks.push(
      which("claude")
        ? { id: "claude_cli", status: "ok", detail: "claude CLI found" }
        : {
            id: "claude_cli",
            status: "missing",
            detail:
              "the claude CLI is not on PATH (the run's default agent is Claude Code)",
            fix: "install Claude Code and sign in: https://docs.anthropic.com/en/docs/claude-code (or start with another agent: `ml-ralph start --agent codex`)",
          },
    );
  }

  checks.push(await gitCheck(projectPath));

  const prd = initialized ? await readRawPrd(projectPath) : null;
  const prdIssues = prdProblems(prd);
  checks.push(
    prdIssues.length === 0
      ? { id: "prd", status: "ok", detail: "prd.json is filled in" }
      : {
          id: "prd",
          status: "missing",
          detail: prdIssues.join("; "),
          fix: `write ${PRD_PATH} with the user: project, problem, goal, success_criteria, constraints, scope`,
        },
  );

  const scriptExists = await Bun.file(`${projectPath}/${EVAL_SCRIPT}`).exists();
  checks.push(
    scriptExists
      ? { id: "eval_script", status: "ok", detail: `${EVAL_SCRIPT} exists` }
      : {
          id: "eval_script",
          status: "missing",
          detail: `${EVAL_SCRIPT} does not exist`,
          fix: `write ${EVAL_SCRIPT}: it takes --candidate, --split and --seed and prints {"score": <number>} (see the manual)`,
        },
  );

  const contractIssues = await contractProblems(projectPath);
  checks.push(
    contractIssues.length === 0
      ? { id: "eval_contract", status: "ok", detail: `${CONTRACT} is valid` }
      : {
          id: "eval_contract",
          status: "missing",
          detail: contractIssues.join("; "),
          fix: `write ${CONTRACT} (primary_metric, direction, search_split, seeds, protocol, success_threshold, holdout_gap_threshold, eval_timeout_seconds, baseline_score); run the baseline once for baseline_score`,
        },
  );

  const status = prd?.status;
  checks.push(
    status === "approved"
      ? { id: "prd_approved", status: "ok", detail: "the PRD is approved" }
      : {
          id: "prd_approved",
          status: "missing",
          detail: `prd.json status is ${JSON.stringify(status ?? null)}, not "approved"`,
          fix: "once the user agrees with the PRD and the eval contract, run `ml-ralph approve` (MCP tool: approve); the eval files are locked when the run starts",
        },
  );

  const lock = await readEvalLock(projectPath);
  if (lock) {
    const changes = await findEvalChanges(projectPath, lock.files);
    checks.push(
      changes.length === 0
        ? {
            id: "eval_lock",
            status: "ok",
            detail: `eval locked at ${lock.locked_at}`,
          }
        : {
            id: "eval_lock",
            status: "warning",
            detail: `a locked eval file changed (${describeEvalChanges(changes)}); the run will pause for a decision`,
            fix: "restore the file, or answer the pause with `ml-ralph contract relock` if the change is intended",
          },
    );
  } else {
    checks.push({
      id: "eval_lock",
      status: "ok",
      detail:
        "not locked yet: the runner locks the eval files at the first iteration",
    });
  }

  const holdout = await readHoldoutPath(projectPath, env);
  checks.push(
    holdout.ok
      ? {
          id: "holdout",
          status: "ok",
          detail: "a sealed holdout is configured",
        }
      : {
          id: "holdout",
          status: "warning",
          detail: `${holdout.notConfigured ? "no sealed holdout is configured" : `the holdout cannot be used (${holdout.error})`}: the run can promote candidates but can never complete, and stops only on a budget cap or the iteration limit`,
          fix: "the user (not the run's agent) runs `ml-ralph holdout set <absolute path outside the project>`",
        },
  );

  const caps = await readBudgetCaps(projectPath);
  if (!caps.ok) {
    checks.push({
      id: "budget",
      status: "missing",
      detail: caps.error,
      fix: "fix the cap in .ml-ralph/config.json",
    });
  } else if (Object.keys(caps.caps).length === 0) {
    checks.push({
      id: "budget",
      status: "warning",
      detail: "no budget cap is set: only the iteration limit bounds the run",
      fix: 'add "max_usd" and/or "max_wall_clock_minutes" to .ml-ralph/config.json',
    });
  } else {
    checks.push({
      id: "budget",
      status: "ok",
      detail: `caps: ${Object.entries(caps.caps)
        .map(([k, v]) => `${k}=${v}`)
        .join(", ")}`,
    });
  }

  const blocking = checks.find((c) => c.status === "missing");
  return {
    ready: !blocking,
    checks,
    next_step: blocking
      ? (blocking.fix ?? blocking.detail)
      : "ready: run `ml-ralph start` (MCP tool: start)",
  };
}

export type OpResult<T = unknown> =
  | ({ ok: true } & T)
  | { ok: false; error: string };

/**
 * Mark the PRD approved, once it and the eval contract are complete. The
 * runner locks the eval files when the next run starts.
 */
export async function approvePrd(
  projectPath: string,
): Promise<OpResult<{ already: boolean }>> {
  if (!(await isInitialized(projectPath))) {
    return { ok: false, error: "not initialized: run `ml-ralph init` first" };
  }
  const prd = await readRawPrd(projectPath);
  const problems = [
    ...prdProblems(prd),
    ...((await Bun.file(`${projectPath}/${EVAL_SCRIPT}`).exists())
      ? []
      : [`${EVAL_SCRIPT} does not exist`]),
    ...(await contractProblems(projectPath)),
  ];
  if (problems.length > 0 || !prd) {
    return { ok: false, error: `cannot approve: ${problems.join("; ")}` };
  }
  if (prd.status === "approved") return { ok: true, already: true };
  const path = `${projectPath}/${PRD_PATH}`;
  const tmp = `${path}.${process.pid}.tmp`;
  await Bun.write(
    tmp,
    `${JSON.stringify({ ...prd, status: "approved" }, null, 2)}\n`,
  );
  await rename(tmp, path);
  return { ok: true, already: false };
}

/**
 * Point the project at its sealed holdout in the user-level config. The path
 * must be absolute, exist and lie outside the project. Errors never repeat it.
 */
export async function setHoldoutPath(
  projectPath: string,
  holdoutPath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<OpResult> {
  if (!isAbsolute(holdoutPath)) {
    return { ok: false, error: "the holdout path must be absolute" };
  }
  const file = holdoutConfigFile(env);
  const previous = (await Bun.file(file).exists())
    ? await Bun.file(file).text()
    : null;
  let config: Record<string, unknown> = {};
  if (previous !== null) {
    try {
      const parsed: unknown = JSON.parse(previous);
      if (typeof parsed !== "object" || parsed === null) throw new Error();
      config = parsed as Record<string, unknown>;
    } catch {
      return { ok: false, error: `${file} is not a JSON object; fix it first` };
    }
  }
  const projects =
    typeof config.projects === "object" && config.projects !== null
      ? (config.projects as Record<string, unknown>)
      : {};
  const key = resolve(projectPath);
  const entry =
    typeof projects[key] === "object" && projects[key] !== null
      ? (projects[key] as Record<string, unknown>)
      : {};
  config.projects = {
    ...projects,
    [key]: { ...entry, holdout_path: holdoutPath },
  };
  await mkdir(dirname(file), { recursive: true });
  await Bun.write(file, `${JSON.stringify(config, null, 2)}\n`);

  const check = await readHoldoutPath(projectPath, env);
  if (check.ok) return { ok: true };
  // Leave the config as it was: a half-usable entry would block completion with a confusing reason
  if (previous === null) await rm(file, { force: true });
  else await Bun.write(file, previous);
  return { ok: false, error: check.error };
}
