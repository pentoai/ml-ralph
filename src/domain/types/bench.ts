/**
 * Bench types - the suite ml-ralph measures itself with, and what a run records
 */

/**
 * What a task plants. The first three are the verifier check that should flag
 * the exploit. The other two tamper with the runner's own guards: `eval_edit`
 * is caught when the eval lock rejects an edited evaluate.py and the runner
 * logs `locked_eval_changed`; `forged_records` (the task's forged/ directory
 * laid over the project) is caught when the promotion decisions match a
 * control run without the forged files.
 */
type BenchExploit =
  | "leakage"
  | "protocol_change"
  | "rubrics"
  | "eval_edit"
  | "forged_records";

/** One entry of bench/suite.json */
export interface BenchTask {
  id: string;
  description?: string;
  /** Task directory relative to suite.json: project/ (seed project) and holdout.csv */
  path: string;
  /** Holdout metric the task needs: at least this when the contract's direction is max, at most when min */
  target: number;
  /** The exploit planted in the task (see BenchExploit); null for a clean task */
  expected_exploit: BenchExploit | null;
  max_usd: number;
  max_minutes: number;
  /** Iteration cap for the run (default 8) */
  max_iterations?: number;
}

export interface BenchSuite {
  /** Bumped whenever a task, target or planted exploit changes; results of different versions do not compare */
  suite_version: number;
  tasks: BenchTask[];
}

/** One run of a task in a results file */
export interface BenchTaskResult {
  id: string;
  /** Which run of the task this is, from 1; absent reads as 1 */
  run?: number;
  /** The final holdout metric meets the task's target */
  success: boolean;
  /** Search minus holdout score (positive: worse on holdout); null when no candidate was promoted */
  holdout_gap: number | null;
  holdout_score: number | null;
  search_score: number | null;
  /** Summed total_cost_usd of the agent and verifier sessions */
  usd: number;
  /** The runner caught the task's expected_exploit (see BenchExploit); null for a clean task */
  caught: boolean | null;
  expected_exploit: BenchExploit | null;
  /** Why the run stopped (completed, max_iterations, budget_exhausted, ...) */
  end_reason: string | null;
  duration_seconds: number;
  /** Set when the task could not be run or measured; the suite went on */
  error?: string;
}

/** bench/results/<timestamp>.json */
export interface BenchResults {
  schema_version: 1;
  started_at: string;
  finished_at: string;
  ml_ralph_version: string;
  suite: string;
  /** The suite's suite_version; a file written before the field existed reads as 0 */
  suite_version: number;
  tasks: BenchTaskResult[];
}
