/**
 * When a drop between two bench results is a regression. The agent is a model:
 * the same code passes a task in one run and fails it in the next, so a drop
 * only counts when chance is an unlikely explanation for it.
 */

/** Runs per task a baseline and a pull request's result need */
export const GATE_RUNS = 5;

/** A drop at least this unlikely under equal pass rates is a regression */
export const ALPHA = 0.05;

/** `hits` of `runs` runs */
export interface Tally {
  hits: number;
  runs: number;
}

function choose(n: number, k: number): number {
  let out = 1;
  for (let i = 1; i <= k; i++) out = (out * (n - k + i)) / i;
  return out;
}

/**
 * One-sided Fisher exact test: the chance of b having this few hits or fewer
 * when a and b share one hit rate, given the hits of both together
 */
export function dropChance(a: Tally, b: Tally): number {
  const hits = a.hits + b.hits;
  let ways = 0;
  for (let x = Math.max(0, hits - a.runs); x <= b.hits; x++) {
    ways += choose(b.runs, x) * choose(a.runs, hits - x);
  }
  return ways / choose(a.runs + b.runs, hits);
}

export const isDrop = (a: Tally, b: Tally): boolean => dropChance(a, b) < ALPHA;
