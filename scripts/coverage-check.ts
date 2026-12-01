/**
 * Coverage gate: fail when line or function coverage of the gated files is below its floor.
 * `bun test --coverage` writes `coverage/lcov.info` (which files count is set by
 * `coveragePathIgnorePatterns` in bunfig.toml); this checks the total against FLOORS.
 *
 * Bun's own `coverageThreshold` applies to every file separately, so it is not used: the gate
 * is on the total, which is computed the way `bun test` prints its "All files" row (the mean
 * of the per-file percentages, a file with nothing to count being 100%).
 * `bun run metrics:ratchet` raises FLOORS to the measured totals; never lower them.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type Coverage = { lines: number; functions: number };

/** Whole percents. Target 85 for both. */
export const FLOORS: Coverage = { lines: 85, functions: 85 };

export const LCOV_FILE = join("coverage", "lcov.info");

/** One lcov record's count, e.g. `LF:12`; undefined when the record has no such line. */
function lcovCount(record: string, key: string): number | undefined {
  const value = new RegExp(`^${key}:(\\d+)$`, "m").exec(record)?.[1];
  return value === undefined ? undefined : Number(value);
}

/** Percent of `hit` over `found`, 100 when there is nothing to count. */
const percent = (hit: number, found: number) =>
  found === 0 ? 100 : (100 * hit) / found;

/** The coverage totals in `lcov`, as `bun test` totals them; throws on a malformed report. */
export function coverageTotals(lcov: string): Coverage {
  const files = lcov
    .split("end_of_record")
    .filter((record) => record.includes("SF:"))
    .map((record) => {
      const [lf, lh, fnf, fnh] = ["LF", "LH", "FNF", "FNH"].map((key) =>
        lcovCount(record, key),
      );
      if (
        lf === undefined ||
        lh === undefined ||
        fnf === undefined ||
        fnh === undefined
      ) {
        throw new Error("a record has no LF, LH, FNF or FNH line");
      }
      return { lines: percent(lh, lf), functions: percent(fnh, fnf) };
    });
  if (files.length === 0) throw new Error("it has no source file records");
  const mean = (key: keyof Coverage) =>
    files.reduce((sum, f) => sum + f[key], 0) / files.length;
  return { lines: mean("lines"), functions: mean("functions") };
}

function main(): void {
  let totals: Coverage;
  try {
    totals = coverageTotals(readFileSync(LCOV_FILE, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      `coverage: cannot read ${LCOV_FILE} (${reason}); run bun test --coverage first`,
    );
    process.exit(2);
  }
  const below = (["lines", "functions"] as const).filter(
    (key) => totals[key] < FLOORS[key],
  );
  const shown = (key: keyof Coverage) =>
    `${key} ${totals[key].toFixed(2)}% (floor ${FLOORS[key]}%)`;
  console.log(`coverage  ${shown("lines")}  ${shown("functions")}`);
  if (below.length > 0) {
    for (const key of below) {
      console.error(`coverage: ${shown(key)} is below its floor`);
    }
    process.exit(1);
  }
}

if (import.meta.main) main();
