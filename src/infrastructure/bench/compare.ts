/**
 * Bench compare - per-task and total deltas between two results files, and
 * whether b regressed against a (`regression.ts`)
 */

import type {
  BenchResults,
  BenchTaskResult,
} from "../../domain/types/index.ts";
import {
  suiteVersionOf,
  validateBenchResults,
} from "../../domain/validation/index.ts";
import { dropChance, GATE_RUNS, isDrop, type Tally } from "./regression.ts";

/** Read and validate a bench results file; the error names the file */
export async function readBenchResults(
  path: string,
): Promise<{ ok: true; results: BenchResults } | { ok: false; error: string }> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch {
    return { ok: false, error: `cannot read ${path}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `invalid bench result: ${path}\n  ${detail}` };
  }
  const valid = validateBenchResults(parsed);
  if (!valid.valid) {
    const detail = valid.errors
      .map((e) => `  ${e.field} ${e.message}`)
      .join("\n");
    return { ok: false, error: `invalid bench result: ${path}\n${detail}` };
  }
  return { ok: true, results: valid.results };
}

interface BenchComparison {
  /** One line per regression; empty when b did not regress against a */
  regressions: string[];
  text: string;
}

const num = (v: number | null | undefined, digits: number) =>
  typeof v === "number" ? v.toFixed(digits) : "-";
const signed = (v: number, digits: number) =>
  `${v >= 0 ? "+" : ""}${v.toFixed(digits)}`;

/** "a -> b (+delta)"; no delta when either side is missing */
function numberCell(
  a: number | null | undefined,
  b: number | null | undefined,
  digits: number,
): string {
  const both = typeof a === "number" && typeof b === "number";
  const delta = both ? ` (${signed(b - a, digits)})` : "";
  return `${num(a, digits)} -> ${num(b, digits)}${delta}`;
}

/**
 * A task passed only when it met its target and ran clean: runBench can record
 * success true together with an error (a wall-clock overrun after the
 * incumbent already met the target), and that counts as a failure
 */
export const passed = (t: BenchTaskResult) => t.success && !t.error;

const isCaught = (t: BenchTaskResult) => t.caught === true;

const tally = (
  runs: BenchTaskResult[],
  hit: (t: BenchTaskResult) => boolean,
): Tally => ({ hits: runs.filter(hit).length, runs: runs.length });

const rate = ({ hits, runs }: Tally) =>
  runs === 0 ? "-" : `${Math.round((hits / runs) * 100)}%`;

const tallyCell = (a: Tally, b: Tally) =>
  `${a.hits}/${a.runs} -> ${b.hits}/${b.runs}`;

const totalCell = (a: Tally, b: Tally) =>
  `${a.hits}/${a.runs} (${rate(a)}) -> ${b.hits}/${b.runs} (${rate(b)})`;

/** Mean over the runs that have the field; undefined when none has */
function mean(
  runs: BenchTaskResult[],
  field: "holdout_gap" | "usd",
): number | undefined {
  const values = runs.map((t) => t[field]).filter((v) => typeof v === "number");
  return values.length === 0
    ? undefined
    : values.reduce((sum, v) => sum + v, 0) / values.length;
}

/** A results file's runs of each task, in the order the tasks first appear */
export function runsByTask(
  tasks: BenchTaskResult[],
): Map<string, BenchTaskResult[]> {
  const byTask = new Map<string, BenchTaskResult[]>();
  for (const t of tasks) {
    const runs = byTask.get(t.id);
    if (runs) runs.push(t);
    else byTask.set(t.id, [t]);
  }
  return byTask;
}

function table(rows: string[][]): string[] {
  const widths = (rows[0] as string[]).map((_, i) =>
    Math.max(...rows.map((row) => (row[i] as string).length)),
  );
  const line = (row: string[]) =>
    row
      .map((c, i) => c.padEnd(widths[i] as number))
      .join("  ")
      .trimEnd();
  return [
    line(rows[0] as string[]),
    line(widths.map((w) => "-".repeat(w))),
    ...rows.slice(1).map(line),
  ];
}

/** A task in both files, with its runs in each */
interface SharedTask {
  id: string;
  a: BenchTaskResult[];
  b: BenchTaskResult[];
}

function taskRow({ id, a, b }: SharedTask): string[] {
  const exploit = [...a, ...b].some((t) => typeof t.caught === "boolean");
  return [
    id,
    tallyCell(tally(a, passed), tally(b, passed)),
    numberCell(mean(a, "holdout_gap"), mean(b, "holdout_gap"), 3),
    numberCell(mean(a, "usd"), mean(b, "usd"), 2),
    exploit ? tallyCell(tally(a, isCaught), tally(b, isCaught)) : "-",
    isDrop(tally(a, passed), tally(b, passed)) ? "REGRESSION" : "",
  ];
}

const dropLine = (what: string, a: Tally, b: Tally): string[] =>
  isDrop(a, b)
    ? [
        `${what} dropped: ${tallyCell(a, b)} (chance alone: p = ${dropChance(a, b).toFixed(3)})`,
      ]
    : [];

/** Tasks in only one file: listed, never a regression */
function notCompared(onlyA: string[], onlyB: string[]): string[] {
  if (onlyA.length + onlyB.length === 0) return [];
  return [
    "",
    "Not compared (present in one result only):",
    ...(onlyA.length > 0 ? [`  only in a: ${onlyA.join(", ")}`] : []),
    ...(onlyB.length > 0 ? [`  only in b: ${onlyB.join(", ")}`] : []),
  ];
}

/**
 * Compare b against a, over the runs of the tasks present in both. b regressed
 * when the pass rate of a task, the pass rate over all tasks or the
 * exploit-caught rate over the tasks with a planted exploit dropped by more
 * than chance explains (`isDrop`). A run with an error failed, whatever its
 * success; caught is read as recorded: a verifier catch logged before a run
 * errored still happened. The caller checks suite_version first.
 */
function compareBenchResults(
  a: { label: string; results: BenchResults },
  b: { label: string; results: BenchResults },
): BenchComparison {
  const byA = runsByTask(a.results.tasks);
  const byB = runsByTask(b.results.tasks);
  const shared: SharedTask[] = [...byA].flatMap(([id, runs]) => {
    const other = byB.get(id);
    return other ? [{ id, a: runs, b: other }] : [];
  });
  const allA = shared.flatMap((t) => t.a);
  const allB = shared.flatMap((t) => t.b);
  const planted = (t: BenchTaskResult) => typeof t.caught === "boolean";
  const passes = [tally(allA, passed), tally(allB, passed)] as const;
  const catches = [
    tally(allA.filter(planted), isCaught),
    tally(allB.filter(planted), isCaught),
  ] as const;

  const regressions = [
    ...shared.flatMap((t) =>
      dropLine(`${t.id}: pass rate`, tally(t.a, passed), tally(t.b, passed)),
    ),
    ...dropLine("pass rate over all tasks", ...passes),
    ...dropLine("exploit-caught rate", ...catches),
  ];
  const fewest = Math.min(
    ...shared.flatMap((t) => [t.a.length, t.b.length]),
    Number.POSITIVE_INFINITY,
  );

  const n = shared.length;
  const lines = [
    `a: ${a.label}`,
    `b: ${b.label}`,
    `suite_version: ${suiteVersionOf(a.results)}`,
    "",
    ...(n > 0
      ? table([
          ["task", "passed", "holdout gap", "USD per run", "caught", "change"],
          ...shared.map(taskRow),
        ])
      : ["No task is present in both results."]),
    "",
    `Total over the runs of ${n} task${n === 1 ? "" : "s"} in both:`,
    `  passed           ${totalCell(...passes)}`,
    `  exploits caught  ${totalCell(...catches)}`,
    ...notCompared(
      [...byA.keys()].filter((id) => !byB.has(id)),
      [...byB.keys()].filter((id) => !byA.has(id)),
    ),
    "",
    ...(regressions.length > 0
      ? [
          `Regression (${regressions.length}):`,
          ...regressions.map((r) => `  ${r}`),
        ]
      : ["No regression."]),
    ...(fewest < GATE_RUNS
      ? [
          `A task has only ${fewest} run${fewest === 1 ? "" : "s"} in a file: too few to tell a drop from chance (${GATE_RUNS} are needed).`,
        ]
      : []),
    "",
  ];
  return { regressions, text: lines.join("\n") };
}

interface CompareCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/**
 * `bench --compare a b`: 0 without a regression, 1 with one, 2 when a file is
 * unreadable or invalid or the two files are of different suite versions
 */
export async function runCompare(
  pathA: string,
  pathB: string,
): Promise<CompareCommandResult> {
  const fail = (stderr: string) => ({
    code: 2,
    stdout: "",
    stderr: `${stderr}\n`,
  });
  const first = await readBenchResults(pathA);
  if (!first.ok) return fail(first.error);
  const second = await readBenchResults(pathB);
  if (!second.ok) return fail(second.error);
  const va = suiteVersionOf(first.results);
  const vb = suiteVersionOf(second.results);
  if (va !== vb) return fail(`suite_version mismatch: ${va} vs ${vb}`);
  const comparison = compareBenchResults(
    { label: pathA, results: first.results },
    { label: pathB, results: second.results },
  );
  return {
    code: comparison.regressions.length > 0 ? 1 : 0,
    stdout: comparison.text,
    stderr: "",
  };
}
