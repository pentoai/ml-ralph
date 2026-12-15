/**
 * `ml-ralph continue` - start the last run again with the same settings
 *
 * A run that was stopped, crashed, went idle or ran out of budget is continued
 * with one command: the same number of workers, sandbox and agent, and the
 * iterations it had left. The new run starts from the incumbent, and hints
 * sent since the old one ended go into its first iteration, as with `start`.
 */

import { DEFAULT_AGENT } from "../ralph/agent.ts";
import { type StartOptions, startRun } from "./ops.ts";
import { isRunLive, type RunState, readRunState } from "./run-store.ts";
import type { OpResult } from "./setup.ts";

export interface ContinueOptions
  extends Omit<StartOptions, "workers" | "sandbox" | "agent"> {
  /** Overrides the iterations the last run had left */
  maxIterations?: number;
}

/**
 * Iterations the last run had left. The one it was in when it stopped counts
 * as left, unless it ended because it used them all.
 */
export const iterationsLeft = (last: RunState): number =>
  last.end_reason === "max_iterations"
    ? 0
    : Math.max(0, last.max_iterations - last.iteration + 1);

export async function continueRun(
  projectPath: string,
  options: ContinueOptions = {},
): Promise<OpResult<{ run: RunState; previous: RunState }>> {
  const env = options.env ?? process.env;
  const last = await readRunState(projectPath, env);
  if (!last) {
    return {
      ok: false,
      error: "no earlier run to continue; start one with `ml-ralph start`",
    };
  }
  // isRunLive narrows `last` to never when false, so the rest reads a copy
  const previous: RunState = { ...last };
  if (isRunLive(last)) {
    return {
      ok: false,
      error: `a run is already active (pid ${last.pid}, iteration ${last.iteration}/${last.max_iterations})`,
    };
  }
  const maxIterations = options.maxIterations ?? iterationsLeft(previous);
  if (maxIterations < 1) {
    return {
      ok: false,
      error: `the last run used all ${previous.max_iterations} iterations; continue with --max-iterations N to run N more`,
    };
  }
  const started = await startRun(projectPath, {
    ...options,
    maxIterations,
    workers: previous.workers,
    agent: previous.agent ?? DEFAULT_AGENT,
    ...(previous.sandbox !== "config" ? { sandbox: previous.sandbox } : {}),
  });
  return started.ok ? { ...started, previous } : started;
}
