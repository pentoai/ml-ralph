/**
 * `ml-ralph bench` - run the suite, run it into a new baseline, or compare two
 * results files
 */

import { resolve, sep } from "node:path";
import { baselineBlocker, updateBaseline } from "./baseline.ts";
import { passed, runCompare } from "./compare.ts";
import {
  type BenchOptions,
  type BenchOutcome,
  caughtText,
  runBench,
} from "./run-bench.ts";

export interface BenchCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const USAGE = `Usage:
  ml-ralph bench [--suite <file>] [--task <id>]...   Run the suite; writes results/<timestamp>.json next to the suite
  ml-ralph bench --baseline [--suite <file>]         Run the whole suite, compare with baseline.json next to the results and copy the new result over it
  ml-ralph bench --compare <a.json> <b.json>         Per-task and total deltas of b against a; exit 1 on a regression

--baseline writes baseline.json when there is none. Otherwise it overwrites it only when the new result has no regression against it (exit 1 on one, baseline.json unchanged). It refuses before running anything (exit 2) when the existing baseline.json is invalid or has another suite_version than the suite: remove it in its own pull request first. It takes neither --compare nor --task.

--compare exits 0 without a regression and 1 with one: a task that passed in a and fails in b, or a lower exploit-caught rate over the tasks in both files. Tasks in only one file are listed and never regress. Exit 2: a file is unreadable or invalid, or the files' suite_version differ (a file without it is version 0).

--keep-logs <dir> (any suite run): where the logs of a run that fails, has an error or misses its planted exploit are kept, one directory per run (default: ml-ralph-bench-logs in the system temp directory). Bench prints each path and never deletes one. A directory inside the ml-ralph checkout is refused before anything runs.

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

interface RunArgs {
  suitePath: string;
  explicitSuite: boolean;
  only: string[];
  /** --keep-logs; undefined when not given */
  keepLogs?: string;
  baseline: boolean;
}

/** Parse the arguments of a suite run; null on a usage error */
function parseRunArgs(args: string[]): RunArgs | null {
  const parsed: RunArgs = {
    suitePath: DEFAULT_SUITE,
    explicitSuite: false,
    only: [],
    baseline: false,
  };
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === "--baseline") {
      parsed.baseline = true;
      continue;
    }
    const value = args[++i];
    if (!value) return null;
    if (flag === "--keep-logs") parsed.keepLogs = resolve(value);
    else if (flag === "--suite") {
      parsed.suitePath = resolve(value);
      parsed.explicitSuite = true;
    } else if (flag === "--task") parsed.only.push(value);
    else return null;
  }
  return parsed;
}

/** How many tasks succeeded, the results file, and every planted exploit caught or not */
function summary({
  results: { tasks },
  file,
}: Extract<BenchOutcome, { ok: true }>): string {
  const exploits = tasks
    .filter((t) => t.expected_exploit !== null)
    .map((t) => `  ${t.id} (${t.expected_exploit}): ${caughtText(t)}\n`)
    .join("");
  return `${tasks.filter(passed).length}/${tasks.length} tasks succeeded. Results: ${file}\n${exploits}`;
}

/** Run `ml-ralph bench` with the arguments after the command name */
export async function runBenchCommand(
  args: string[],
  overrides: Partial<BenchOptions> = {},
): Promise<BenchCommandResult> {
  if (args.includes("--help") || args.includes("-h")) {
    return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  }

  if (args.includes("--baseline") && args.includes("--compare")) {
    return fail(
      "bench: --baseline and --compare cannot be combined: --baseline already compares the new result with the existing baseline.json.",
      2,
    );
  }

  const compareAt = args.indexOf("--compare");
  if (compareAt !== -1) {
    const [a, b, ...extra] = args.slice(compareAt + 1);
    if (!a || !b || extra.length > 0 || args.length !== compareAt + 3) {
      return fail(USAGE, 2);
    }
    return runCompare(a, b);
  }

  const run = parseRunArgs(args);
  if (!run) return fail(USAGE, 2);
  if (run.baseline && run.only.length > 0) {
    return fail(
      "bench: --baseline and --task cannot be combined: a baseline must cover the whole suite.",
      2,
    );
  }

  const options: BenchOptions = {
    suitePath: run.suitePath,
    keepLogs: run.keepLogs,
    only: run.only,
    resultsDir: defaultResultsDir(run.suitePath, run.explicitSuite),
    onProgress: (line) => process.stderr.write(`${line}\n`),
    ...overrides,
  };
  if (run.baseline) {
    const blocker = await baselineBlocker(options);
    if (blocker) return fail(`bench: ${blocker}`, 2);
  }

  const outcome = await runBench(options);
  if (!outcome.ok) return fail(`bench: ${outcome.error}`);
  const stdout = summary(outcome);
  if (!run.baseline) return { code: 0, stdout, stderr: "" };
  const update = await updateBaseline(outcome.file);
  return { ...update, stdout: `${stdout}${update.stdout}` };
}
