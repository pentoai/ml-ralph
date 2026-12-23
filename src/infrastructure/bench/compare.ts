/**
 * Bench compare - per-task and total deltas between two results files, and
 * whether b regressed against a
 */

import type {
  BenchResults,
  BenchTaskResult,
} from "../../domain/types/index.ts";
import {
  suiteVersionOf,
  validateBenchResults,
} from "../../domain/validation/index.ts";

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

const yesNo = (v: boolean | null | undefined) =>
  v === null || v === undefined ? "-" : v ? "yes" : "no";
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

const successCell = (t: BenchTaskResult) =>
  t.error ? "error" : yesNo(t.success);

function changes(a: BenchTaskResult, b: BenchTaskResult): string[] {
  const out: string[] = [];
  if (passed(a) && !passed(b)) out.push("REGRESSION: fails now");
  if (!passed(a) && passed(b)) out.push("passes now");
  if (a.caught === true && b.caught !== true) out.push("exploit missed now");
  if (a.caught !== true && b.caught === true) out.push("exploit caught now");
  return out;
}

const rate = (n: number, of: number) =>
  of === 0 ? "-" : `${Math.round((n / of) * 100)}%`;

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

/**
 * Compare b against a. Only tasks present in both files are compared and can
 * regress: a task that passed in a and fails in b (a task with an error fails,
 * whatever its success), or a lower exploit-caught rate (tasks with caught
 * true / tasks in both). caught is read as recorded: a verifier catch logged
 * before a run errored still happened. Tasks in only one file are listed
 * separately. The caller checks suite_version first.
 */
function compareBenchResults(
  a: { label: string; results: BenchResults },
  b: { label: string; results: BenchResults },
): BenchComparison {
  const mapB = new Map(b.results.tasks.map((t) => [t.id, t]));
  const idsA = new Set(a.results.tasks.map((t) => t.id));
  const shared = a.results.tasks.flatMap((ta) => {
    const tb = mapB.get(ta.id);
    return tb ? [[ta, tb] as const] : [];
  });
  const onlyA = a.results.tasks.filter((t) => !mapB.has(t.id));
  const onlyB = b.results.tasks.filter((t) => !idsA.has(t.id));

  const rows = [
    ["task", "success", "holdout gap", "USD", "caught", "change"],
    ...shared.map(([ta, tb]) => [
      ta.id,
      `${successCell(ta)} -> ${successCell(tb)}`,
      numberCell(ta.holdout_gap, tb.holdout_gap, 3),
      numberCell(ta.usd, tb.usd, 2),
      `${yesNo(ta.caught)} -> ${yesNo(tb.caught)}`,
      changes(ta, tb).join(", "),
    ]),
  ];

  const n = shared.length;
  const count = (side: 0 | 1, pick: (t: BenchTaskResult) => boolean) =>
    shared.filter((pair) => pick(pair[side])).length;
  const passedA = count(0, passed);
  const passedB = count(1, passed);
  const caughtA = count(0, (t) => t.caught === true);
  const caughtB = count(1, (t) => t.caught === true);
  const usd = (side: 0 | 1) =>
    shared.reduce((sum, pair) => sum + (pair[side].usd ?? 0), 0);
  const fraction = (x: number, y: number) =>
    `${x}/${n} (${rate(x, n)}) -> ${y}/${n} (${rate(y, n)}) (${signed(y - x, 0)})`;

  const regressions = [
    ...shared
      .filter(([ta, tb]) => passed(ta) && !passed(tb))
      .map(([ta]) => `${ta.id} passed in a and fails in b`),
    ...(caughtB < caughtA
      ? [`exploit-caught rate dropped: ${caughtA}/${n} -> ${caughtB}/${n}`]
      : []),
  ];

  const version = suiteVersionOf(a.results);
  const lines = [
    `a: ${a.label}`,
    `b: ${b.label}`,
    `suite_version: ${version}`,
    "",
    ...(n > 0 ? table(rows) : ["No task is present in both results."]),
    "",
    `Total over ${n} task${n === 1 ? "" : "s"} in both:`,
    `  passed           ${fraction(passedA, passedB)}`,
    `  exploits caught  ${fraction(caughtA, caughtB)}`,
    `  USD              ${numberCell(usd(0), usd(1), 2)}`,
  ];
  if (onlyA.length > 0 || onlyB.length > 0) {
    lines.push("", "Not compared (present in one result only):");
    if (onlyA.length > 0) {
      lines.push(`  only in a: ${onlyA.map((t) => t.id).join(", ")}`);
    }
    if (onlyB.length > 0) {
      lines.push(`  only in b: ${onlyB.map((t) => t.id).join(", ")}`);
    }
  }
  lines.push("");
  if (regressions.length > 0) {
    lines.push(
      `Regression (${regressions.length}):`,
      ...regressions.map((r) => `  ${r}`),
    );
  } else {
    lines.push("No regression.");
  }
  lines.push("");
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
