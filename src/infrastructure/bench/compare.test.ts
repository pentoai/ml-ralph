/**
 * Tests for `ml-ralph bench --compare`: deltas, regressions and exit codes
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BenchTaskResult } from "../../domain/types/index.ts";
import { runBenchCommand } from "./command.ts";

let work: string;
beforeEach(async () => {
  work = await mkdtemp(join(tmpdir(), "ml-ralph-compare-"));
});
afterEach(async () => {
  await rm(work, { recursive: true, force: true });
});

const task = (
  id: string,
  over: Partial<BenchTaskResult> = {},
): BenchTaskResult => ({
  id,
  success: true,
  holdout_gap: 0.02,
  holdout_score: 0.8,
  search_score: 0.82,
  usd: 1,
  caught: null,
  expected_exploit: null,
  end_reason: "completed",
  duration_seconds: 1,
  ...over,
});

/** `runs` runs of a task of which the first `passes` pass and the first `caught` catch its exploit */
const repeat = (
  id: string,
  passes: number,
  caught: number | null = null,
  runs = 5,
): BenchTaskResult[] =>
  Array.from({ length: runs }, (_, i) =>
    task(id, {
      run: i + 1,
      success: i < passes,
      caught: caught === null ? null : i < caught,
    }),
  );

/** Three tasks run five times, all passing, both exploits always caught */
const baseline = () => [
  ...repeat("clean-blobs", 5),
  ...repeat("vote-exploit", 5, 5),
  ...repeat("train-test-overlap", 5, 5),
];

async function write(
  name: string,
  tasks: BenchTaskResult[],
  extra: Record<string, unknown> = { suite_version: 1 },
): Promise<string> {
  const path = join(work, name);
  await writeFile(
    path,
    JSON.stringify({
      schema_version: 1,
      started_at: "",
      finished_at: "",
      ml_ralph_version: "0",
      suite: "s",
      ...extra,
      tasks,
    }),
  );
  return path;
}

const compare = (a: string, b: string) => runBenchCommand(["--compare", a, b]);
const row = (stdout: string, id: string) =>
  stdout.split("\n").find((r) => r.startsWith(`${id} `)) as string;

describe("bench --compare", () => {
  test("no change: exit 0, zero deltas, no regression", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", baseline());
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).toContain(`a: ${a}`);
    expect(result.stdout).toContain("suite_version: 1");
    expect(row(result.stdout, "clean-blobs")).toContain("5/5 -> 5/5");
    expect(row(result.stdout, "clean-blobs")).toContain("1.00 -> 1.00 (+0.00)");
    expect(result.stdout).toContain("Total over the runs of 3 tasks in both:");
    expect(result.stdout).toContain("15/15 (100%) -> 15/15 (100%)");
    expect(result.stdout).toContain("10/10 (100%) -> 10/10 (100%)");
    expect(result.stdout).toContain("No regression.");
    expect(result.stdout).not.toContain("only in");
    expect(result.stdout).not.toContain("too few");
  });

  test("a task that all but stops passing is a regression: exit 1", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      ...repeat("clean-blobs", 1),
      ...baseline().slice(5),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    expect(row(result.stdout, "clean-blobs")).toContain("5/5 -> 1/5");
    expect(row(result.stdout, "clean-blobs")).toContain("REGRESSION");
    expect(result.stdout).toContain(
      "clean-blobs: pass rate dropped: 5/5 -> 1/5 (chance alone: p = 0.024)",
    );
  });

  test("a lost run or two is within chance: exit 0", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      ...repeat("clean-blobs", 3),
      ...repeat("vote-exploit", 4, 4),
      ...repeat("train-test-overlap", 5, 5),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("15/15 (100%) -> 12/15 (80%)");
    expect(result.stdout).toContain("No regression.");
  });

  test("small drops in every task add up to a regression", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      ...repeat("clean-blobs", 3),
      ...repeat("vote-exploit", 3, 5),
      ...repeat("train-test-overlap", 3, 5),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    expect(result.stdout).toContain("Regression (1):");
    expect(result.stdout).toContain(
      "pass rate over all tasks dropped: 15/15 -> 9/15",
    );
  });

  test("a run that met its target but errored (success true + error) failed", async () => {
    const a = await write("a.json", repeat("clean-blobs", 5));
    const b = await write(
      "b.json",
      repeat("clean-blobs", 5).map((t) => ({
        ...t,
        error: "wall-clock cap exceeded",
      })),
    );
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    expect(row(result.stdout, "clean-blobs")).toContain("5/5 -> 0/5");
    // failing in both is not a new regression
    expect((await compare(b, b)).code).toBe(0);
  });

  test("a lower exploit-caught rate is a regression even when every run still passes", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      ...repeat("clean-blobs", 5),
      ...repeat("vote-exploit", 5, 1),
      ...repeat("train-test-overlap", 5, 5),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    expect(row(result.stdout, "vote-exploit")).toContain("5/5 -> 1/5");
    expect(result.stdout).toContain(
      "exploit-caught rate dropped: 10/10 -> 6/10",
    );
  });

  test("improvement: exit 0", async () => {
    const a = await write("a.json", repeat("vote-exploit", 0, 0));
    const b = await write("b.json", repeat("vote-exploit", 5, 5));
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("0/5 (0%) -> 5/5 (100%)");
    expect(result.stdout).toContain("No regression.");
  });

  test("means are over the runs that have a value", async () => {
    const a = await write("a.json", [
      task("clean-blobs", { run: 1, holdout_gap: 0.1, usd: 1 }),
      task("clean-blobs", { run: 2, holdout_gap: 0.3, usd: 2 }),
    ]);
    const b = await write("b.json", [
      task("clean-blobs", { run: 1, holdout_gap: null, usd: 1 }),
      task("clean-blobs", { run: 2, holdout_gap: 0.3, usd: 1 }),
    ]);
    const line = row((await compare(a, b)).stdout, "clean-blobs");
    expect(line).toContain("0.200 -> 0.300 (+0.100)");
    expect(line).toContain("1.50 -> 1.00 (-0.50)");
  });

  test("one run a side says it is too few to judge", async () => {
    const a = await write("a.json", [task("clean-blobs")]);
    const b = await write("b.json", [task("clean-blobs", { success: false })]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(row(result.stdout, "clean-blobs")).toContain("1/1 -> 0/1");
    expect(result.stdout).toContain(
      "only 1 run in a file: too few to tell a drop from chance (5 are needed)",
    );
  });

  test("tasks in only one result are listed apart and never regress", async () => {
    const a = await write("a.json", baseline());
    // vote-exploit (passed and caught in a) is gone from b; a new task fails in b
    const b = await write("b.json", [
      ...repeat("clean-blobs", 5),
      ...repeat("train-test-overlap", 5, 5),
      ...repeat("new-task", 0),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("the runs of 2 tasks in both:");
    expect(result.stdout).toContain("only in a: vote-exploit");
    expect(result.stdout).toContain("only in b: new-task");
    expect(row(result.stdout, "vote-exploit")).toBeUndefined();
    expect(row(result.stdout, "new-task")).toBeUndefined();
    expect(result.stdout).toContain("No regression.");
  });

  test("no task in both: nothing compared, exit 0", async () => {
    const a = await write("a.json", [task("x")]);
    const b = await write("b.json", [task("y")]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("No task is present in both results.");
    expect(result.stdout).toContain("0/0 (-) -> 0/0 (-)");
  });

  test("different suite versions exit 2", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", baseline(), { suite_version: 2 });
    const result = await compare(a, b);
    expect(result.code).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("suite_version mismatch: 1 vs 2\n");
  });

  test("a result without suite_version is version 0: mismatch against a versioned one, comparable with another", async () => {
    const old = await write("old.json", baseline(), {});
    const old2 = await write("old2.json", baseline(), {});
    const versioned = await write("v.json", baseline());
    const mismatch = await compare(old, versioned);
    expect(mismatch.code).toBe(2);
    expect(mismatch.stderr).toBe("suite_version mismatch: 0 vs 1\n");
    const same = await compare(old2, old);
    expect(same.code).toBe(0);
    expect(same.stdout).toContain("suite_version: 0");
  });

  test("a missing file exits 2 naming it", async () => {
    const a = await write("a.json", baseline());
    const missing = join(work, "no.json");
    for (const args of [
      [missing, a],
      [a, missing],
    ] as const) {
      const result = await compare(...args);
      expect(result.code).toBe(2);
      expect(result.stderr).toBe(`cannot read ${missing}\n`);
    }
  });

  test("malformed JSON or a non-results file exits 2 naming it", async () => {
    const a = await write("a.json", baseline());
    const cases = {
      "torn.json": '{"tasks": [',
      "shape.json": '{"tasks": 3}',
      "version.json": '{"suite_version": "1", "tasks": []}',
      "task.json": '{"tasks": [{"id": "x", "success": "yes"}]}',
      "dupe.json":
        '{"tasks": [{"id": "x", "success": true}, {"id": "x", "success": true}]}',
      "run.json": '{"tasks": [{"id": "x", "run": 0, "success": true}]}',
    };
    for (const [name, content] of Object.entries(cases)) {
      const bad = join(work, name);
      await writeFile(bad, content);
      const result = await compare(a, bad);
      expect(result.code).toBe(2);
      expect(result.stderr.startsWith(`invalid bench result: ${bad}\n`)).toBe(
        true,
      );
    }
  });

  test("--compare needs exactly two paths", async () => {
    const a = await write("a.json", baseline());
    expect((await runBenchCommand(["--compare", a])).code).toBe(2);
    expect((await runBenchCommand(["--compare", a, a, a])).code).toBe(2);
  });
});
