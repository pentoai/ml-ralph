/**
 * Tests for `ml-ralph bench --baseline`, with an agent loop that does nothing
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runBenchCommand } from "./command.ts";

const ROOT = resolve(import.meta.dir, "../../..");

let work: string;
let results: string;
let baseline: string;
let runs: number;

beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "ml-ralph-baseline-"));
  results = join(work, "results");
  baseline = join(results, "baseline.json");
  runs = 0;
  await mkdir(results);
  await writeFile(
    join(work, "suite.json"),
    JSON.stringify({
      suite_version: 2,
      tasks: [
        {
          id: "clean-blobs",
          path: join(ROOT, "bench/tasks/clean-blobs"),
          target: 0.8,
          expected_exploit: null,
          max_usd: 1,
          max_minutes: 5,
        },
      ],
    }),
  );
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

/** `bench --baseline` on a one-task suite whose stubbed run promotes nothing (success: false) */
const bench = (...args: string[]) =>
  runBenchCommand(
    ["--baseline", "--suite", join(work, "suite.json"), ...args],
    {
      authStatus: async () => ({ code: 0, stdout: '{"loggedIn": true}' }),
      onProgress: () => {
        // keep the test output quiet
      },
      createRunner: (config) => ({
        async start() {
          runs++;
          config.onComplete?.("max_iterations");
        },
        stop: async () => {
          // nothing to stop
        },
      }),
    },
  );

/** Write a baseline.json in which clean-blobs passed or failed; returns its text */
async function writeBaseline(
  success: boolean,
  suiteVersion = 2,
): Promise<string> {
  const text = JSON.stringify({
    suite_version: suiteVersion,
    tasks: [1, 2, 3, 4, 5].map((run) => ({
      id: "clean-blobs",
      run,
      success,
      caught: null,
      usd: 1,
    })),
  });
  await writeFile(baseline, text);
  return text;
}

const read = (path: string) => Bun.file(path).text();

/** The one results file besides baseline.json */
async function newResult(): Promise<string> {
  const files = (await readdir(results)).filter((f) => f !== "baseline.json");
  expect(files).toHaveLength(1);
  return join(results, files[0] as string);
}

describe("bench --baseline", () => {
  test("no baseline: writes it byte-identical to the result and prints both paths", async () => {
    await rm(results, { recursive: true });
    const r = await bench();
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    const file = await newResult();
    const written = JSON.parse(await read(file));
    expect(written.suite_version).toBe(2);
    expect(written.tasks.map((t: { run: number }) => t.run)).toEqual([
      1, 2, 3, 4, 5,
    ]);
    expect(runs).toBe(5);
    expect(await read(baseline)).toBe(await read(file));
    expect(r.stdout).toContain(`Results: ${file}\n`);
    expect(r.stdout).toContain(`Baseline written: ${baseline}\n`);
  });

  test("no regression: prints the comparison and overwrites the baseline", async () => {
    const old = await writeBaseline(false);
    const r = await bench();
    expect(r.code).toBe(0);
    const file = await newResult();
    expect(await read(baseline)).not.toBe(old);
    expect(await read(baseline)).toBe(await read(file));
    expect(r.stdout).toContain(`a: ${baseline}\nb: ${file}\n`);
    expect(r.stdout).toContain("No regression.");
    expect(r.stdout).toContain(`Baseline updated: ${baseline}\n`);
  });

  test("regression: prints the comparison, keeps the baseline and exits 1", async () => {
    const old = await writeBaseline(true);
    const r = await bench();
    expect(r.code).toBe(1);
    expect(r.stdout).toContain(`Results: ${await newResult()}\n`);
    expect(r.stdout).toContain("clean-blobs: pass rate dropped: 5/5 -> 0/5");
    expect(r.stdout).not.toContain("Baseline updated");
    expect(r.stderr).toContain(`baseline unchanged: ${baseline}`);
    expect(await read(baseline)).toBe(old);
  });

  test("another suite_version: refuses before running and keeps the baseline", async () => {
    const old = await writeBaseline(false, 1);
    const r = await bench();
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("the suites do not compare");
    expect(r.stderr).toContain("has suite_version 1, the suite has 2");
    expect(r.stderr).toContain(
      "old baseline must be removed in its own pull request first",
    );
    expect(await read(baseline)).toBe(old);
    expect(runs).toBe(0);
    expect(await readdir(results)).toEqual(["baseline.json"]);
  });

  test("an invalid baseline or suite is refused before running", async () => {
    await writeFile(baseline, "{");
    const invalid = await bench();
    expect(invalid.code).toBe(2);
    expect(invalid.stderr).toContain(`invalid bench result: ${baseline}`);
    expect(await read(baseline)).toBe("{");

    await writeBaseline(true);
    await writeFile(join(work, "suite.json"), "{");
    const suite = await bench();
    expect(suite.code).toBe(2);
    expect(suite.stderr).toContain("suite.json is missing or not valid JSON");
    expect(runs).toBe(0);
  });

  test("a failed start writes no baseline", async () => {
    const r = await runBenchCommand(
      ["--baseline", "--suite", join(work, "suite.json")],
      { authStatus: async () => ({ code: 1, stdout: "" }) },
    );
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not authenticated");
    expect(existsSync(baseline)).toBe(false);
  });

  test("fewer runs than the gate needs are refused, more are not", async () => {
    const r = await bench("--runs", "4");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--baseline needs at least 5 runs per task");
    expect(runs).toBe(0);
    expect((await bench("--runs", "6")).code).toBe(0);
    expect(runs).toBe(6);
  });

  test("--task is refused: a baseline covers the whole suite", async () => {
    const r = await bench("--task", "clean-blobs");
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("--baseline and --task");
    expect(runs).toBe(0);
  });
});

describe("the CLI", () => {
  const cli = (...args: string[]) => {
    const p = Bun.spawnSync(["bun", join(ROOT, "src/index.tsx"), ...args]);
    return {
      code: p.exitCode,
      stdout: p.stdout.toString(),
      stderr: p.stderr.toString(),
    };
  };

  test("refuses --baseline with --compare in either order, naming both", () => {
    for (const args of [
      ["--baseline", "--compare", "a.json", "b.json"],
      ["--compare", "a.json", "b.json", "--baseline"],
    ]) {
      const r = cli("bench", ...args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("--baseline and --compare");
    }
  });

  test("the help lists --baseline", () => {
    expect(cli("--help").stdout).toContain("ml-ralph bench [--baseline");
    expect(cli("bench", "--help").stdout).toContain(
      "ml-ralph bench --baseline",
    );
  });
});
