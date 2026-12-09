/**
 * `ml-ralph bench` - run the suite, or compare two results files
 */

import { resolve, sep } from "node:path";
import { passed, runCompare } from "./compare.ts";
import { type BenchOptions, caughtText, runBench } from "./run-bench.ts";

export interface BenchCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const USAGE = `Usage:
  ml-ralph bench [--suite <file>] [--task <id>]...   Run the suite; writes results/<timestamp>.json next to the suite
  ml-ralph bench --compare <a.json> <b.json>         Per-task and total deltas of b against a; exit 1 on a regression

--compare exits 0 without a regression and 1 with one: a task that passed in a and fails in b, or a lower exploit-caught rate over the tasks in both files. Tasks in only one file are listed and never regress. Exit 2: a file is unreadable or invalid, or the files' suite_version differ (a file without it is version 0).

Default suite: bench/suite.json in the ml-ralph package (results go to ./bench-results when the package is installed under node_modules). Holdout data is not published, so run from a repository checkout. Needs an authenticated claude CLI.`;

const DEFAULT_SUITE = resolve(import.meta.dir, "../../../bench/suite.json");

/** An installed package is read-only territory: put results under the caller's directory instead */
const defaultResultsDir = (suitePath: string, explicitSuite: boolean) =>
  !explicitSuite && suitePath.includes(`${sep}node_modules${sep}`)
    ? resolve(process.cwd(), "bench-results")
    : undefined;

const fail = (stderr: string, code = 1): BenchCommandResult => ({
  code,
  stdout: "",
  stderr: `${stderr}\n`,
});

/** Run `ml-ralph bench` with the arguments after the command name */
export async function runBenchCommand(
  args: string[],
  overrides: Partial<BenchOptions> = {},
): Promise<BenchCommandResult> {
  if (args.includes("--help") || args.includes("-h")) {
    return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  }

  const compareAt = args.indexOf("--compare");
  if (compareAt !== -1) {
    const [a, b, ...extra] = args.slice(compareAt + 1);
    if (!a || !b || extra.length > 0 || args.length !== compareAt + 3) {
      return fail(USAGE, 2);
    }
    return runCompare(a, b);
  }

  let suitePath = DEFAULT_SUITE;
  let explicitSuite = false;
  const only: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    const value = args[i + 1];
    if ((flag === "--suite" || flag === "--task") && value) {
      if (flag === "--suite") {
        suitePath = resolve(value);
        explicitSuite = true;
      } else only.push(value);
      i++;
    } else {
      return fail(USAGE, 2);
    }
  }

  const outcome = await runBench({
    suitePath,
    only,
    resultsDir: defaultResultsDir(suitePath, explicitSuite),
    onProgress: (line) => process.stderr.write(`${line}\n`),
    ...overrides,
  });
  if (!outcome.ok) return fail(`bench: ${outcome.error}`);

  const { tasks } = outcome.results;
  const succeeded = tasks.filter(passed).length;
  // Every task with a planted exploit, caught or not
  const exploits = tasks
    .filter((t) => t.expected_exploit !== null)
    .map((t) => `  ${t.id} (${t.expected_exploit}): ${caughtText(t)}\n`)
    .join("");
  return {
    code: 0,
    stdout: `${succeeded}/${tasks.length} tasks succeeded. Results: ${outcome.file}\n${exploits}`,
    stderr: "",
  };
}
