/**
 * `ml-ralph reproduce <eval_id>` for the CLI and the MCP tool: refused in the
 * research agent's session, like the other control commands
 */

import {
  type ReproduceOptions,
  type ReproduceOutcome,
  reproduceEval,
} from "../ralph/reproduce.ts";
import { type CliResult, fail, json, ok } from "./cli-result.ts";
import { INSIDE_RUN, insideRunSession } from "./ops.ts";

type Env = Record<string, string | undefined>;

export const REPRODUCE_HELP = `Usage: ml-ralph reproduce <eval_id> [--json] [--sandbox docker|none] [--project <path>]

Scores a recorded eval again: checks out its commit in a throwaway worktree,
checks the candidate hash, runs the locked evaluate.py on the search split with
the eval's seeds and compares the means. Writes no record and no log event.
Verdict "reproduced" when |new mean - recorded mean| <= max(recorded std, new std).
Exit 0 reproduced, 1 diverged, 2 refused (nothing run), 3 the evaluator failed.`;

/** Exit codes: a refusal ran nothing, a failure ran the evaluator and got no score */
const REFUSED = 2;
const FAILED = 3;

export async function reproduce(
  projectPath: string,
  evalId: string,
  options: ReproduceOptions & { env?: Env } = {},
): Promise<ReproduceOutcome> {
  if (insideRunSession(options.env)) {
    return { kind: "refused", error: INSIDE_RUN.error };
  }
  return reproduceEval(projectPath, evalId, options);
}

const pair = (s: { mean: number; std: number }) =>
  `mean=${s.mean} std=${s.std}`;

export async function runReproduceCommand(
  project: string,
  flags: Map<string, string | true>,
  rest: string[],
  options: ReproduceOptions & { env?: Env } = {},
): Promise<CliResult> {
  const [evalId, ...extra] = rest;
  const sandbox = flags.get("--sandbox");
  if (!evalId || extra.length > 0) return fail(REPRODUCE_HELP, REFUSED);
  if (sandbox !== undefined && sandbox !== "docker" && sandbox !== "none") {
    return fail('refused: --sandbox must be "docker" or "none"', REFUSED);
  }
  const outcome = await reproduce(project, evalId, {
    ...options,
    ...(sandbox ? { sandbox } : {}),
  });
  if (outcome.kind === "refused") {
    return fail(`refused: ${outcome.error}. Nothing was run.`, REFUSED);
  }
  if (outcome.kind === "failed") {
    const where = outcome.seed !== undefined ? ` on seed ${outcome.seed}` : "";
    return fail(
      `failed: the evaluator stopped${where} (${outcome.code}): ${outcome.reason}`,
      FAILED,
    );
  }
  const r = outcome.report;
  const code = r.verdict === "reproduced" ? 0 : 1;
  if (flags.has("--json")) return { ...json(r), code };
  return {
    ...ok(
      [
        `eval_id: ${r.eval_id}`,
        `commit: ${r.sha}`,
        `seeds: ${r.seeds.join(", ")}`,
        `recorded: ${pair(r.recorded)}`,
        `reproduced: ${pair(r.reproduced)}`,
        `tolerance: ${r.tolerance} (difference ${r.difference})`,
        `verdict: ${r.verdict}`,
      ].join("\n"),
    ),
    code,
  };
}
