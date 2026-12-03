/**
 * Idle iterations - a run ends when its agents stop experimenting
 *
 * An iteration is idle when no worker ran `ml-ralph eval` (or `tune`, which
 * logs an eval per trial) and no training job is still running. Agents that
 * decide the results have plateaued otherwise spend the remaining iterations
 * ending each one in seconds; after `max_idle_iterations` idle iterations in a
 * row the runner ends the run instead. A hint resets the count: the operator
 * has just given the agents something new to try.
 */

import { readConfigCount } from "./config-count.ts";
import { readActiveJobs } from "./jobs.ts";
import { readLogFile } from "./log-parser.ts";

export const DEFAULT_MAX_IDLE_ITERATIONS = 3;

/** `max_idle_iterations` from config.json: default 3, 0 disables */
export const readMaxIdleIterations = (projectPath: string) =>
  readConfigCount(
    projectPath,
    "max_idle_iterations",
    DEFAULT_MAX_IDLE_ITERATIONS,
  );

/** No eval logged since the iteration started, and no training job still running */
export async function iterationWasIdle(
  projectPath: string,
  startedAt: string,
): Promise<boolean> {
  const events = await readLogFile(projectPath);
  const evaluated = events.some(
    (e) => e.type === "eval" && typeof e.ts === "string" && e.ts >= startedAt,
  );
  if (evaluated) return false;
  const jobs = await readActiveJobs(projectPath).catch(() => []);
  return jobs.length === 0;
}

/** Counts idle iterations in a row and says when the run should end */
export class IdleStop {
  private count = 0;
  private hinted = false;

  constructor(private readonly limit: number) {}

  /** A hint went into this iteration's prompt: the iteration does not count as idle */
  hint(): void {
    this.hinted = true;
  }

  /**
   * After an iteration (its workers' start times): the number of idle
   * iterations in a row when the run should end now, else null. Never on the
   * last iteration, which ends the run as max_iterations anyway.
   */
  async check(
    projectPath: string,
    startedAts: string[],
    iteration: number,
    maxIterations: number,
  ): Promise<number | null> {
    const hinted = this.hinted;
    this.hinted = false;
    const [startedAt] = [...startedAts].sort();
    if (!startedAt) return null;
    const idle = await iterationWasIdle(projectPath, startedAt);
    this.count = idle && !hinted ? this.count + 1 : 0;
    const end =
      this.limit > 0 && this.count >= this.limit && iteration < maxIterations;
    return end ? this.count : null;
  }
}

/** The operator's hints as the prompt shows them (null: none) */
export function formatHints(hints: string[]): string | null {
  if (hints.length === 0) return null;
  if (hints.length === 1)
    return `\n\nUser hint for this iteration:\n${hints[0]}`;
  const list = hints.map((h, i) => `${i + 1}. ${h}`).join("\n");
  return `\n\nUser hints for this iteration:\n${list}`;
}
