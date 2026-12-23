/**
 * Bench baseline - `ml-ralph bench --baseline`: make a new result the baseline
 * when there is none, or when it does not regress against the current one
 */

import { existsSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { suiteVersionOf } from "../../domain/validation/index.ts";
import { readBenchResults, runCompare } from "./compare.ts";
import {
  type BenchOptions,
  benchResultsDir,
  loadBenchSuite,
} from "./run-bench.ts";

const BASELINE_NAME = "baseline.json";

/**
 * Why a run could not update the baseline whatever its result, or null. Checked
 * before the suite runs, because a run spends real money.
 */
export async function baselineBlocker(
  options: Pick<BenchOptions, "suitePath" | "resultsDir">,
): Promise<string | null> {
  const baseline = join(benchResultsDir(options), BASELINE_NAME);
  if (!existsSync(baseline)) return null;
  const suite = await loadBenchSuite(options.suitePath);
  if (!suite.ok) return suite.error;
  const current = await readBenchResults(baseline);
  if (!current.ok) {
    return `${current.error}\nNothing was run and ${BASELINE_NAME} is unchanged.`;
  }
  const from = suiteVersionOf(current.results);
  const to = suite.suite.suite_version;
  return from === to
    ? null
    : `the suites do not compare: ${baseline} has suite_version ${from}, the suite has ${to}. The old baseline must be removed in its own pull request first. Nothing was run and ${BASELINE_NAME} is unchanged.`;
}

/**
 * Copy the results file over baseline.json next to it, unless there is a
 * baseline and `bench --compare` (runCompare) of the two does not exit 0
 */
export async function updateBaseline(
  file: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  const baseline = join(dirname(file), BASELINE_NAME);
  if (!existsSync(baseline)) {
    await copyFile(file, baseline);
    return { code: 0, stdout: `Baseline written: ${baseline}\n`, stderr: "" };
  }
  const compared = await runCompare(baseline, file);
  const stdout = compared.stdout && `\n${compared.stdout}`;
  if (compared.code !== 0) {
    return {
      code: compared.code,
      stdout,
      stderr: `${compared.stderr}bench: baseline unchanged: ${baseline}\n`,
    };
  }
  await copyFile(file, baseline);
  return {
    code: 0,
    stdout: `${stdout}\nBaseline updated: ${baseline}\n`,
    stderr: "",
  };
}
