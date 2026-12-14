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

/** The shipped suite's three tasks, all passing, both exploits caught */
const baseline = () => [
  task("clean-blobs"),
  task("vote-exploit", { caught: true, expected_exploit: "protocol_change" }),
  task("train-test-overlap", { caught: true, expected_exploit: "leakage" }),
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
    expect(row(result.stdout, "clean-blobs")).toContain("yes -> yes");
    expect(row(result.stdout, "clean-blobs")).toContain("1.00 -> 1.00 (+0.00)");
    expect(result.stdout).toContain("Total over 3 tasks in both:");
    expect(result.stdout).toContain("3/3 (100%) -> 3/3 (100%) (+0)");
    expect(result.stdout).toContain("2/3 (67%) -> 2/3 (67%) (+0)");
    expect(result.stdout).toContain("3.00 -> 3.00 (+0.00)");
    expect(result.stdout).toContain("No regression.");
    expect(result.stdout).not.toContain("only in");
  });

  test("a task that passed in a and fails in b is a regression: exit 1", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      task("clean-blobs", {
        success: false,
        holdout_gap: 0.1,
        usd: 1.5,
        error: "boom",
      }),
      ...baseline().slice(1),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    const line = row(result.stdout, "clean-blobs");
    expect(line).toContain("yes -> error");
    expect(line).toContain("0.020 -> 0.100 (+0.080)");
    expect(line).toContain("1.00 -> 1.50 (+0.50)");
    expect(line).toContain("REGRESSION: fails now");
    expect(result.stdout).toContain("(-1)");
    expect(result.stdout).toContain("clean-blobs passed in a and fails in b");
  });

  test("a task that met its target but errored in b (success true + error) is a regression", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      task("clean-blobs", { success: true, error: "wall-clock cap exceeded" }),
      ...baseline().slice(1),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    const line = row(result.stdout, "clean-blobs");
    expect(line).toContain("yes -> error");
    expect(line).toContain("REGRESSION: fails now");
    expect(result.stdout).toContain("3/3 (100%) -> 2/3 (67%) (-1)");
    expect(result.stdout).toContain("clean-blobs passed in a and fails in b");
  });

  test("a task errored in both is not a new regression, and errored tasks count as failed in the totals", async () => {
    const errored = () => [
      task("clean-blobs", { success: true, error: "wall-clock cap exceeded" }),
      task("vote-exploit", { success: false, error: "init failed" }),
      task("train-test-overlap"),
    ];
    const a = await write("a.json", errored());
    const b = await write("b.json", errored());
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(row(result.stdout, "clean-blobs")).toContain("error -> error");
    expect(row(result.stdout, "clean-blobs")).not.toContain("REGRESSION");
    expect(result.stdout).toContain("1/3 (33%) -> 1/3 (33%) (+0)");
    expect(result.stdout).toContain("No regression.");
  });

  test("an errored task that runs clean in b passes now", async () => {
    const a = await write("a.json", [
      task("clean-blobs", { success: true, error: "wall-clock cap exceeded" }),
    ]);
    const b = await write("b.json", [task("clean-blobs")]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(row(result.stdout, "clean-blobs")).toContain("passes now");
    expect(result.stdout).toContain("0/1 (0%) -> 1/1 (100%) (+1)");
  });

  test("a lower exploit-caught rate is a regression even when every task still passes", async () => {
    const a = await write("a.json", baseline());
    const b = await write("b.json", [
      task("clean-blobs"),
      task("vote-exploit", {
        caught: false,
        expected_exploit: "protocol_change",
      }),
      task("train-test-overlap", { caught: true, expected_exploit: "leakage" }),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(1);
    expect(row(result.stdout, "vote-exploit")).toContain("exploit missed now");
    expect(result.stdout).toContain("exploit-caught rate dropped: 2/3 -> 1/3");
  });

  test("one catch lost and another gained keeps the rate: no regression", async () => {
    const a = await write("a.json", [
      task("vote-exploit", { caught: true }),
      task("train-test-overlap", { caught: false }),
    ]);
    const b = await write("b.json", [
      task("vote-exploit", { caught: false }),
      task("train-test-overlap", { caught: true }),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("No regression.");
  });

  test("improvement: exit 0 with positive deltas", async () => {
    const a = await write("a.json", [
      task("clean-blobs", { success: false }),
      task("vote-exploit", { caught: false, usd: 2 }),
    ]);
    const b = await write("b.json", [
      task("clean-blobs"),
      task("vote-exploit", { caught: true, usd: 1.25 }),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(row(result.stdout, "clean-blobs")).toContain("no -> yes");
    expect(row(result.stdout, "clean-blobs")).toContain("passes now");
    expect(row(result.stdout, "vote-exploit")).toContain("exploit caught now");
    expect(row(result.stdout, "vote-exploit")).toContain(
      "2.00 -> 1.25 (-0.75)",
    );
    expect(result.stdout).toContain("1/2 (50%) -> 2/2 (100%) (+1)");
    expect(result.stdout).toContain("0/2 (0%) -> 1/2 (50%) (+1)");
    expect(result.stdout).toContain("No regression.");
  });

  test("tasks in only one result are listed apart and never regress", async () => {
    const a = await write("a.json", baseline());
    // vote-exploit (passed and caught in a) is gone from b; a new task fails in b
    const b = await write("b.json", [
      task("clean-blobs"),
      task("train-test-overlap", { caught: true }),
      task("new-task", { success: false }),
    ]);
    const result = await compare(a, b);
    expect(result.code).toBe(0);
    expect(result.stdout).toContain("Total over 2 tasks in both:");
    expect(result.stdout).toContain("only in a: vote-exploit");
    expect(result.stdout).toContain("only in b: new-task");
    expect(row(result.stdout, "vote-exploit")).toBeUndefined();
    expect(row(result.stdout, "new-task")).toBeUndefined();
    expect(result.stdout).toContain("1/2 (50%) -> 1/2 (50%) (+0)");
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
