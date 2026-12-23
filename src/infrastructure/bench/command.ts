/**
 * `ml-ralph bench` - run the suite, run it into a new baseline, or compare two
 * results files
 */

import { resolve, sep } from "node:path";
import { baselineBlocker, updateBaseline } from "./baseline.ts";
import { passed, runCompare, runsByTask } from "./compare.ts";
import { ALPHA, GATE_RUNS } from "./regression.ts";
import { type BenchOptions, type BenchOutcome, runBench } from "./run-bench.ts";

export interface BenchCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const USAGE = `Usage:
  ml-ralph bench [--suite <file>] [--task <id>]... [--runs <n>]
                                                     Run each task n times (default 1); writes results/<timestamp>.json next to the suite
  ml-ralph bench --baseline [--suite <file>] [--runs <n>]
                                                     Run the whole suite ${GATE_RUNS} times (or more), compare with baseline.json next to the results and copy the new result over it
  ml-ralph bench --compare <a.json> <b.json>         Per-task and total deltas of b against a; exit 1 on a regression

--baseline writes baseline.json when there is none. Otherwise it overwrites it only when the new result has no regression against it (exit 1 on one, baseline.json unchanged). It refuses before running anything (exit 2) when the existing baseline.json is invalid or has another suite_version than the suite: remove it in its own pull request first. It takes neither --compare nor --task, nor fewer than ${GATE_RUNS} runs.

--compare exits 0 without a regression and 1 with one: the pass rate of a task, the pass rate over all tasks or the exploit-caught rate is lower in b than chance explains (one-sided Fisher exact test, p < ${ALPHA}). With ${GATE_RUNS} runs a side, a task that always passed in a regresses when it passes at most once in b. Tasks in only one file are listed and never regress. Exit 2: a file is unreadable or invalid, or the files' suite_version differ (a file without it is version 0).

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
  baseline: boolean;
  /** --runs; undefined when not given */
  runs?: number;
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
    if (flag === "--suite") {
      parsed.suitePath = resolve(value);
      parsed.explicitSuite = true;
    } else if (flag === "--task") parsed.only.push(value);
    else if (flag === "--runs" && /^[1-9]\d*$/.test(value))
      parsed.runs = Number(value);
    else return null;
  }
  return parsed;
}

/** How many runs succeeded, the results file, and how often each task passed and its planted exploit was caught */
function summary({
  results: { tasks },
  file,
}: Extract<BenchOutcome, { ok: true }>): string {
  const lines = [...runsByTask(tasks)].map(([id, runs]) => {
    const exploit = runs[0]?.expected_exploit;
    const caught = exploit
      ? `, ${exploit} caught ${runs.filter((t) => t.caught).length}/${runs.length}`
      : "";
    return `  ${id}: passed ${runs.filter(passed).length}/${runs.length}${caught}\n`;
  });
  return `${tasks.filter(passed).length}/${tasks.length} runs succeeded. Results: ${file}\n${lines.join("")}`;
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
  const runs = run.runs ?? (run.baseline ? GATE_RUNS : 1);
  if (run.baseline && runs < GATE_RUNS) {
    return fail(
      `bench: --baseline needs at least ${GATE_RUNS} runs per task: fewer cannot tell a regression from chance.`,
      2,
    );
  }

  const options: BenchOptions = {
    suitePath: run.suitePath,
    only: run.only,
    runs,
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
