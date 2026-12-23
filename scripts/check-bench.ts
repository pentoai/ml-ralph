/**
 * Bench gate for pull requests (PRD R15: prompt or loop changes merge only with a bench diff).
 *
 * CI cannot run `ml-ralph bench` (it needs an authenticated claude), so the PR author runs
 * it and commits the result; this script checks what was committed. When the PR changes a
 * watched file (the agent prompt or the loop, see WATCHED, or the bench suite outside
 * bench/results/), it requires exactly one new results file under bench/results/, a
 * bench/results/baseline.json identical to it, the base branch's baseline at the same
 * suite_version, at least GATE_RUNS runs of every baseline task in both, and
 * `bench --compare <base baseline> <new result>` exiting 0. There is no
 * override: an intended regression still fails here. The result is self-reported, not re-run.
 *
 * Usage: bun scripts/check-bench.ts --base <git ref> [--files-from <file>] [changed file]...
 * (the changed files of the PR, relative to the repository root, as arguments or one per
 * line in a file, e.g. from `git diff --name-only <base> HEAD`).
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  suiteVersionOf,
  validateBenchResults,
} from "../src/domain/validation/index.ts";
import { runCompare, runsByTask } from "../src/infrastructure/bench/compare.ts";
import { GATE_RUNS } from "../src/infrastructure/bench/regression.ts";

/** Files whose change needs a bench result: the agent prompt and the loop */
export const WATCHED = [
  "src/infrastructure/ralph/templates.ts",
  "src/infrastructure/ralph/runner.ts",
  "src/infrastructure/ralph/promotion.ts",
  "src/infrastructure/ralph/verifier.ts",
];
export const RESULTS_DIR = "bench/results/";
export const BASELINE = `${RESULTS_DIR}baseline.json`;
/** Kept so git tracks the empty directory; never a result */
const GITKEEP = `${RESULTS_DIR}.gitkeep`;

const HOW_TO = [
  "Run the bench from a repository checkout with an authenticated claude:",
  "  bun src/index.tsx bench --baseline",
  `It runs every task ${GATE_RUNS} times, writes bench/results/<timestamp>.json, compares it with ${BASELINE} and, without a regression, copies it over the baseline. Commit both files.`,
  `To run it again, first restore the base branch's ${BASELINE} and delete the earlier new result.`,
  `The first baseline goes in a pull request of its own that touches only ${RESULTS_DIR}.`,
].join("\n");

/** Reads the check needs; injected so the tests run without git */
export interface BenchCheckIO {
  /** A file of the PR's tree (the checkout); null when it does not exist there */
  readHead(path: string): Promise<string | null>;
  /** A file of the base branch's tree; null when it does not exist there */
  readBase(path: string): Promise<string | null>;
  /** `bench --compare a b` on the two files' texts; defaults to runCompare on temp copies */
  compare?(baseText: string, headText: string): Promise<CompareOutcome>;
}

interface CompareOutcome {
  code: number;
  stdout: string;
  stderr: string;
}

export interface BenchCheckResult {
  code: 0 | 1;
  message: string;
}

const isWatched = (path: string) =>
  WATCHED.includes(path) ||
  (path.startsWith("bench/") && !path.startsWith(RESULTS_DIR));

const ok = (message: string): BenchCheckResult => ({ code: 0, message });
const fail = (message: string): BenchCheckResult => ({
  code: 1,
  message: `${message}\n\n${HOW_TO}`,
});

type Parsed =
  | { ok: true; version: number; runs: Map<string, number> }
  | { ok: false; error: string };

/** Parse and validate a results file's text; the error names the file */
function parseResults(path: string, text: string): Parsed {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { ok: false, error: `${path} is malformed: ${detail}` };
  }
  const valid = validateBenchResults(json);
  if (!valid.valid) {
    const detail = valid.errors
      .map((e) => `  ${e.field} ${e.message}`)
      .join("\n");
    return { ok: false, error: `${path} is not a bench result:\n${detail}` };
  }
  const runs = [...runsByTask(valid.results.tasks)].map(
    ([id, r]) => [id, r.length] as const,
  );
  return {
    ok: true,
    version: suiteVersionOf(valid.results),
    runs: new Map(runs),
  };
}

/** The tasks a file has too few runs of, as "id (n)"; empty when it has enough of each */
const tooFew = (runs: Map<string, number>, tasks: Iterable<string>) =>
  [...tasks]
    .filter((id) => (runs.get(id) ?? 0) < GATE_RUNS)
    .map((id) => `${id} (${runs.get(id) ?? 0})`)
    .join(", ");

/** `bench --compare` (runCompare) on temp copies of the base baseline and the PR's result */
async function compareTexts(
  baseText: string,
  headText: string,
): Promise<CompareOutcome> {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-check-bench-"));
  try {
    const basePath = join(dir, "base-baseline.json");
    const headPath = join(dir, "new-result.json");
    await writeFile(basePath, baseText);
    await writeFile(headPath, headText);
    return await runCompare(basePath, headPath);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** The gate: exit code 0 to pass, 1 to fail, and a message for the CI log */
export async function checkBench(
  changed: string[],
  io: BenchCheckIO,
): Promise<BenchCheckResult> {
  const watched = changed.filter(isWatched);
  if (watched.length === 0) {
    return ok(
      "No prompt, loop or bench suite file changed: no bench result needed.",
    );
  }
  const changedList = `Changed: ${watched.join(", ")}`;

  // New results: added by the PR (present in its tree, absent from the base's)
  const candidates = changed.filter(
    (p) => p.startsWith(RESULTS_DIR) && p !== BASELINE && p !== GITKEEP,
  );
  const added: { path: string; text: string }[] = [];
  for (const path of candidates) {
    const text = await io.readHead(path);
    if (text !== null && (await io.readBase(path)) === null) {
      added.push({ path, text });
    }
  }
  if (added.length === 0) {
    return fail(
      `${changedList}\nThis change needs a bench result: no new file under ${RESULTS_DIR} (${BASELINE} does not count).`,
    );
  }
  if (added.length > 1) {
    return fail(
      `${changedList}\nExpected exactly one new bench result under ${RESULTS_DIR}, found ${added.length}: ${added.map((a) => a.path).join(", ")}`,
    );
  }
  const result = added[0] as { path: string; text: string };

  const parsed = parseResults(result.path, result.text);
  if (!parsed.ok) return fail(parsed.error);

  const baseText = await io.readBase(BASELINE);
  if (baseText === null) {
    return fail(
      `The base branch has no ${BASELINE} to compare against. Commit a baseline in a pull request of its own first (one that touches only ${RESULTS_DIR}).`,
    );
  }
  const base = parseResults(`base branch's ${BASELINE}`, baseText);
  if (!base.ok) return fail(base.error);
  if (base.version !== parsed.version) {
    return fail(
      `${result.path} has suite_version ${parsed.version}, the base branch's ${BASELINE} has ${base.version}: results of different suites do not compare.`,
    );
  }

  for (const [path, file] of [
    [`base branch's ${BASELINE}`, base],
    [result.path, parsed],
  ] as const) {
    const missing = tooFew(file.runs, base.runs.keys());
    if (missing) {
      return fail(
        `${path} needs at least ${GATE_RUNS} runs of every task in the baseline; too few of: ${missing}.`,
      );
    }
  }

  const headBaseline = await io.readHead(BASELINE);
  if (headBaseline !== result.text) {
    return fail(
      `${BASELINE} must be identical to the new result ${result.path} (copy it over the baseline).`,
    );
  }

  const outcome = await (io.compare ?? compareTexts)(baseText, result.text);
  const output = `${outcome.stdout}${outcome.stderr}`.trimEnd();
  if (outcome.code !== 0) {
    return fail(
      `bench --compare <base branch's ${BASELINE}> ${result.path} exited ${outcome.code}:\n${output}\nThere is no override for an intended regression.`,
    );
  }
  return ok(
    `${changedList}\nbench --compare <base branch's ${BASELINE}> ${result.path}: no regression.\n${output}`,
  );
}

/** Read a file of the given git ref; null when it is not in that tree */
function gitShow(ref: string, path: string): string | null {
  const out = spawnSync("git", ["show", `${ref}:${path}`], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.status === 0 ? out.stdout : null;
}

async function readWorkingTree(path: string): Promise<string | null> {
  const file = Bun.file(path);
  return (await file.exists()) ? file.text() : null;
}

/** Parse `--base <ref> [--files-from <file>] [changed file]...`; null on a usage error */
export async function parseArgs(
  argv: string[],
): Promise<{ ref: string; changed: string[] } | null> {
  let ref: string | undefined;
  const changed: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    const value = argv[i + 1];
    if (arg === "--base" || arg === "--files-from") {
      if (!value) return null;
      if (arg === "--base") ref = value;
      else {
        const text = await Bun.file(value).text();
        changed.push(...text.split(/[\n\0]/).filter((p) => p.trim()));
      }
      i++;
    } else changed.push(arg);
  }
  return ref ? { ref, changed } : null;
}

async function main(argv: string[]): Promise<number> {
  const args = await parseArgs(argv);
  if (!args) {
    console.error(
      "Usage: bun scripts/check-bench.ts --base <git ref> [--files-from <file, one path per line>] [changed file]...",
    );
    return 2;
  }
  const { ref, changed } = args;
  const result = await checkBench(changed, {
    readHead: readWorkingTree,
    readBase: async (path) => gitShow(ref, path),
  });
  (result.code === 0 ? console.log : console.error)(result.message);
  return result.code;
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
