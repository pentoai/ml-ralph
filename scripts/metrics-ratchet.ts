/**
 * Tighten the thresholds in `fta.json`, `cccc.toml` and the coverage FLOORS in
 * `scripts/coverage-check.ts` to what the code measures today. A threshold is only ever made stricter: a limit goes down,
 * a coverage floor goes up, and one already at or past the measured value is left alone. Run
 * it after `bun run test`, which writes `coverage/lcov.info`.
 * Nothing is written unless every report and config was read, so a failure changes no file.
 * Exit code 2 means a report or config could not be read; the message names the file.
 *
 * Adapted from the quality-gates skill's Vitest version: coverage comes from Bun's lcov
 * report, totalled by `coverageTotals` in coverage-check.ts, the same function the gate uses.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Coverage, coverageTotals, LCOV_FILE } from "./coverage-check.ts";

class RatchetError extends Error {}

type Change = { file: string; key: string; from: number; to: number };
type Edit = { file: string; text: string; changes: Change[] };

const COVERAGE_KEYS = ["lines", "functions"] as const;

function fail(file: string, message: string): never {
  throw new RatchetError(`${file}: ${message}`);
}

function read(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return fail(file, "cannot be read");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseJson(file: string, text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return fail(file, "is not valid JSON");
  }
}

/** Run a tool from node_modules/.bin and parse its stdout as JSON. */
function runJson(tool: string, args: string[]): unknown {
  const bin = join("node_modules", ".bin", tool);
  const result = spawnSync(bin, args, { encoding: "utf8" });
  if (result.error) fail(bin, "cannot be run");
  return parseJson(`${tool} report`, result.stdout ?? "");
}

function ftaMax(): number {
  const report = runJson("fta", [".", "--config-path", "fta.json", "--json"]);
  const scores = (Array.isArray(report) ? report : [])
    .map((entry) => (isRecord(entry) ? entry.fta_score : undefined))
    .filter((score): score is number => typeof score === "number");
  if (scores.length === 0) fail("fta report", "has no fta_score entries");
  // fta-cli ignores the whole fta.json when score_cap is not an integer, so round up: the
  // cap then stays at or above the worst measured score.
  return Math.ceil(Math.max(...scores));
}

function maxOf(summary: unknown, key: string): number | undefined {
  const dist = isRecord(summary) ? summary[key] : undefined;
  const max = isRecord(dist) ? dist.max : undefined;
  return typeof max === "number" ? max : undefined;
}

function ccccMax(): { cognitive: number; cyclomatic: number } {
  const report = runJson("cccc", ["."]);
  const summary = isRecord(report) ? report.summary : undefined;
  const cognitive = maxOf(summary, "cognitive");
  const cyclomatic = maxOf(summary, "cyclomatic");
  if (cognitive === undefined || cyclomatic === undefined) {
    return fail("cccc report", "has no cognitive or cyclomatic max");
  }
  return { cognitive: Math.ceil(cognitive), cyclomatic: Math.ceil(cyclomatic) };
}

/** Whole-percent coverage floors, rounded down from the measured totals. */
function coverageFloors(): Coverage {
  let totals: Coverage;
  try {
    totals = coverageTotals(read(LCOV_FILE));
  } catch (error) {
    if (error instanceof RatchetError) throw error;
    return fail(
      LCOV_FILE,
      error instanceof Error ? error.message : String(error),
    );
  }
  return {
    lines: Math.floor(totals.lines),
    functions: Math.floor(totals.functions),
  };
}

/** Rewrite `pattern`'s captured number to `current` when that is stricter; keep other bytes. */
function tighten(
  edit: Edit,
  key: string,
  pattern: RegExp,
  current: number,
  stricter: (old: number, now: number) => boolean,
): void {
  const match = pattern.exec(edit.text);
  const head = match?.[1];
  const value = match?.[2];
  if (!match || head === undefined || value === undefined) {
    console.error(`metrics:ratchet: ${edit.file}: no ${key} found; skipped`);
    return;
  }
  const old = Number(value);
  if (!Number.isFinite(old)) fail(edit.file, `${key} is not a number`);
  if (!stricter(old, current)) return;
  const start = match.index + head.length;
  edit.text = `${edit.text.slice(0, start)}${current}${edit.text.slice(start + value.length)}`;
  edit.changes.push({ file: edit.file, key, from: old, to: current });
}

const lower = (old: number, now: number) => now < old;
const higher = (old: number, now: number) => now > old;

function ratchetFta(max: number): Edit {
  const edit: Edit = { file: "fta.json", text: read("fta.json"), changes: [] };
  parseJson(edit.file, edit.text);
  const pattern = /("score_cap"\s*:\s*)(\S+?)(?=\s*[,}\n])/;
  tighten(edit, "score_cap", pattern, max, lower);
  return edit;
}

function ratchetCccc(max: { cognitive: number; cyclomatic: number }): Edit {
  const edit: Edit = {
    file: "cccc.toml",
    text: read("cccc.toml"),
    changes: [],
  };
  for (const [key, now] of [
    ["max-cognitive", max.cognitive],
    ["max-cyclomatic", max.cyclomatic],
  ] as const) {
    const pattern = new RegExp(
      `^(${key}\\s*=\\s*)([^\\s#]+)(?=\\s*(?:#.*)?$)`,
      "m",
    );
    tighten(edit, key, pattern, now, lower);
  }
  return edit;
}

/** `export const FLOORS: Coverage = { lines: 85, functions: 85 };` in coverage-check.ts */
function ratchetCoverage(floors: Coverage): Edit {
  const file = join("scripts", "coverage-check.ts");
  const edit: Edit = { file, text: read(file), changes: [] };
  const line = /^export const FLOORS\b[^\n]*$/m.exec(edit.text);
  if (!line) {
    console.error(`metrics:ratchet: ${file}: no FLOORS found; skipped`);
    return edit;
  }
  const inner: Edit = { file, text: line[0], changes: [] };
  for (const key of COVERAGE_KEYS) {
    const pattern = new RegExp(`(\\b${key}\\s*:\\s*)(\\d+)`);
    tighten(inner, key, pattern, floors[key], higher);
  }
  edit.text =
    edit.text.slice(0, line.index) +
    inner.text +
    edit.text.slice(line.index + line[0].length);
  edit.changes = inner.changes;
  return edit;
}

function main(): void {
  const fta = ftaMax();
  const cccc = ccccMax();
  const floors = coverageFloors();
  const edits = [ratchetFta(fta), ratchetCccc(cccc), ratchetCoverage(floors)];
  const changes = edits.flatMap((edit) => edit.changes);
  if (changes.length === 0) {
    console.log(
      "metrics:ratchet: nothing changed; no threshold was looser than the code.",
    );
    return;
  }
  for (const edit of edits) {
    if (edit.changes.length > 0) writeFileSync(edit.file, edit.text);
  }
  for (const { file, key, from, to } of changes) {
    console.log(`${file}: ${key} ${from} -> ${to}`);
  }
  if (changes.some((change) => change.file === "fta.json")) {
    console.error(
      "metrics:ratchet: note: fta --json omits files under exclude_under, which score_cap still covers; the new cap is the worst reported score rounded up.",
    );
  }
}

try {
  main();
} catch (error) {
  if (!(error instanceof RatchetError)) throw error;
  console.error(`metrics:ratchet: ${error.message}`);
  process.exit(2);
}
