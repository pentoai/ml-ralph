/**
 * Tests for the metrics reader: only runner files in the records store (outside the project) count
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEvalCache,
  readEvalMetrics,
  readEvalRecord,
  readEvalScoring,
  readVerifiedEvals,
  writeEvalMetrics,
  writeEvalRecord,
} from "./eval-metrics.ts";
import { evalsDir } from "./records.ts";
import type { EvalEvent } from "./templates.ts";

const hash = "a".repeat(64);
const metrics = (eval_id: string, extra: object = {}) => ({
  eval_id,
  contract_hash: hash,
  evaluate_hash: hash,
  candidate: "c.csv",
  split: "cv",
  created_at: "2026-01-01T00:00:00.000Z",
  status: "ok",
  scores: [{ seed: 0, score: 0.8 }],
  mean: 0.8,
  std: 0,
  ...extra,
});

let dir: string;
let root: string;
const writeEval = (id: string, body: unknown) =>
  Bun.write(join(root, id, "metrics.json"), JSON.stringify(body));

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-metrics-"));
  root = await evalsDir(dir);
  await mkdir(root, { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("readEvalMetrics", () => {
  test("reads a runner metrics file", async () => {
    await writeEval("eval-1", metrics("eval-1"));
    expect(await readEvalMetrics(dir, "eval-1")).toMatchObject({ mean: 0.8 });
  });

  test("ignores metric files in the project, including the old .ml-ralph/evals/", async () => {
    await Bun.write(
      join(dir, ".ml-ralph/evals/eval-old/metrics.json"),
      JSON.stringify(metrics("eval-old")),
    );
    expect(await readEvalMetrics(dir, "eval-old")).toBeNull();
    await Bun.write(join(dir, "metrics.json"), JSON.stringify(metrics("x")));
    await Bun.write(
      join(dir, ".ml-ralph/metrics.json"),
      JSON.stringify(metrics("y")),
    );
    await Bun.write(
      join(dir, "outside/metrics.json"),
      JSON.stringify(metrics("outside")),
    );
    for (const id of ["x", "y", "outside", "..", "../..", "../outside", ""]) {
      expect(await readEvalMetrics(dir, id)).toBeNull();
    }
    expect(await readVerifiedEvals(dir)).toEqual(new Map());
  });

  test("ignores an id that escapes the directory or a symlink out of it", async () => {
    await Bun.write(
      join(dir, "outside/metrics.json"),
      JSON.stringify(metrics("link")),
    );
    await symlink(join(dir, "outside"), join(root, "link"));
    expect(await readEvalMetrics(dir, "link")).toBeNull();
    expect(await readEvalMetrics(dir, "../../outside")).toBeNull();
  });

  test("rejects a file whose eval_id disagrees with its directory, or is malformed", async () => {
    await writeEval("eval-1", metrics("eval-2"));
    await writeEval("eval-3", metrics("eval-3", { mean: "high" }));
    await Bun.write(join(root, "eval-4/metrics.json"), "{nope");
    for (const id of ["eval-1", "eval-3", "eval-4", "eval-missing"]) {
      expect(await readEvalMetrics(dir, id)).toBeNull();
    }
  });

  test("no evals directory at all", async () => {
    const empty = await mkdtemp(join(tmpdir(), "ml-ralph-metrics-empty-"));
    try {
      expect(await readEvalMetrics(empty, "eval-1")).toBeNull();
      expect(await readVerifiedEvals(empty)).toEqual(new Map());
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  });
});

describe("eval records", () => {
  test("metrics and the runner's eval event round-trip through the store", async () => {
    const m = metrics("eval-9") as Parameters<typeof writeEvalMetrics>[1];
    await writeEvalMetrics(dir, m);
    const event: EvalEvent = {
      ts: "2026-01-01T00:00:00.000Z",
      type: "eval",
      eval_id: "eval-9",
      status: "ok",
      candidate: "c.csv",
      mean: 0.8,
      std: 0,
    };
    await writeEvalRecord(dir, event);
    expect(await readEvalMetrics(dir, "eval-9")).toEqual(m);
    expect(await readEvalRecord(dir, "eval-9")).toEqual(event);
    expect(await readEvalRecord(dir, "eval-missing")).toBeNull();
    expect(await readEvalRecord(dir, "../eval-9")).toBeNull();
  });

  test("an event whose eval_id disagrees with its directory is refused", async () => {
    await Bun.write(
      join(root, "eval-a", "event.json"),
      JSON.stringify({
        ts: "t",
        type: "eval",
        eval_id: "eval-b",
        status: "ok",
      }),
    );
    expect(await readEvalRecord(dir, "eval-a")).toBeNull();
  });
});

describe("verified evals", () => {
  test("only finished ok evals are verified", async () => {
    await writeEval("eval-ok", metrics("eval-ok"));
    await writeEval("eval-bad", {
      eval_id: "eval-bad",
      contract_hash: hash,
      evaluate_hash: hash,
      candidate: "c",
      split: "cv",
      created_at: "t",
      status: "failed",
      reason: "seed 0: timed out",
    });
    const evals = await readVerifiedEvals(dir);
    expect([...evals.keys()]).toEqual(["eval-ok"]);
    expect(evals.get("eval-ok")).toEqual({
      mean: 0.8,
      std: 0,
      seeds: 1,
      sha: null,
    });
  });

  test("an eval already read is not read again, and a half-written one is retried", async () => {
    const cache = createEvalCache();
    await writeEval("eval-1", metrics("eval-1"));
    expect([...(await readVerifiedEvals(dir, cache)).keys()]).toEqual([
      "eval-1",
    ]);

    // Rewriting the file in place changes nothing: finished evals are final
    await writeEval("eval-1", metrics("eval-1", { mean: 0.99 }));
    expect((await readVerifiedEvals(dir, cache)).get("eval-1")?.mean).toBe(0.8);

    // A directory without a readable metrics.json yet is looked at again
    await Bun.write(join(root, "eval-2/metrics.json.tmp"), "{");
    expect([...(await readVerifiedEvals(dir, cache)).keys()]).toEqual([
      "eval-1",
    ]);
    await writeEval("eval-2", metrics("eval-2", { mean: 0.7 }));
    expect((await readVerifiedEvals(dir, cache)).get("eval-2")?.mean).toBe(0.7);

    // A removed eval stops being verified
    await rm(join(root, "eval-1"), { recursive: true });
    expect([...(await readVerifiedEvals(dir, cache)).keys()]).toEqual([
      "eval-2",
    ]);
  });

  test("a cache never carries evals over to another project", async () => {
    const cache = createEvalCache();
    await writeEval("eval-1", metrics("eval-1"));
    expect((await readVerifiedEvals(dir, cache)).size).toBe(1);
    const other = await mkdtemp(join(tmpdir(), "ml-ralph-metrics-other-"));
    try {
      expect((await readVerifiedEvals(other, cache)).size).toBe(0);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });
});

describe("readEvalScoring", () => {
  test("reads primary_metric and direction from a valid contract only", async () => {
    expect(await readEvalScoring(dir)).toBeNull();
    await Bun.write(join(dir, ".ml-ralph/eval/contract.json"), "{}");
    expect(await readEvalScoring(dir)).toBeNull();
    await Bun.write(
      join(dir, ".ml-ralph/eval/contract.json"),
      JSON.stringify({
        primary_metric: "rmse",
        direction: "min",
        search_split: "cv",
        seeds: [0],
        protocol: "p",
        success_threshold: 1,
        holdout_gap_threshold: 0.1,
        eval_timeout_seconds: 10,
        baseline_score: 2,
      }),
    );
    expect(await readEvalScoring(dir)).toEqual({
      primaryMetric: "rmse",
      direction: "min",
    });
  });
});
