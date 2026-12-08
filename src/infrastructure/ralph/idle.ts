/**
 * Idle iterations - a run ends when its agents stop experimenting
 *
 * An iteration is idle when no worker ran `ml-ralph eval` (or `tune`, which
 * logs an eval per trial), no training job is still running and no
 * background task (`--background`) was started or still runs. Agents that
 * decide the results have plateaued otherwise spend the remaining iterations
 * ending each one in seconds; after `max_idle_iterations` idle iterations in a
 * row the runner ends the run instead. A hint resets the count: the operator
 * has just given the agents something new to try.
 */

import { readBackground } from "./background.ts";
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

/** No eval logged since the iteration started, no training job still running, no background task started or running */
export async function iterationWasIdle(
  projectPath: string,
  startedAt: string,
): Promise<boolean> {
  const events = await readLogFile(projectPath);
  const evaluated = events.some(
    (e) => e.type === "eval" && typeof e.ts === "string" && e.ts >= startedAt,
  );
  if (evaluated) return false;
  const tasks = await readBackground(projectPath);
  if (tasks.some((t) => t.state === "running" || t.started_at >= startedAt)) {
    return false;
  }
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

  /**
   * What every worker's next prompt says while the run idles: idle
   * iterations run back to back in seconds, so without it agents that call a
   * plateau the end use up the limit in a minute and end the run
   */
  note(): string | null {
    if (this.count === 0 || this.limit === 0) return null;
    const left = this.limit - this.count;
    return `WARNING: ${this.count} iteration${this.count === 1 ? "" : "s"} in a row ran no experiment (no eval, no background task, no job). After ${left} more the run ends with nothing gained. A plateau on your current approach is a finding about that approach, not a reason to stop. In THIS iteration start at least one experiment that tests a different hypothesis: a model that trails a known reference implementation is a bug to hunt, and a new feature view, model family or check of an assumption all count. If you believe nothing is worth testing, write down the three best untested ideas in your summary and start the cheapest.`;
  }
}
