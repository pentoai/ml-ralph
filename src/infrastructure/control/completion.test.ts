import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { readEvalLock, relockEvalContract } from "../ralph/eval-lock.ts";
import { evalsDir, recordsDir } from "../ralph/records.ts";
import {
  type VerifierRecord,
  writeVerifierRecord,
} from "../ralph/verifier-records.ts";
import { getResults } from "./ops.ts";

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv",
  seeds: [0],
  protocol: "5-fold CV",
  success_threshold: 0.9,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 60,
  baseline_score: 0.5,
};
const TS = "2026-03-01T10:00:00.000Z";

let dir: string;

const writeContract = (contract: Record<string, unknown>) =>
  Bun.write(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(contract),
  );

async function lock(contract: Record<string, unknown> = CONTRACT) {
  await writeContract(contract);
  expect((await relockEvalContract(dir)).ok).toBe(true);
}

/** The runner's metrics.json for an eval, scored under the current lock */
async function storeEval(id: string, metrics: { mean?: number } = {}) {
  const files = (await readEvalLock(dir))?.files;
  if (!files) throw new Error("expected an eval lock");
  const { mean } = metrics;
  await Bun.write(
    join(await evalsDir(dir), id, "metrics.json"),
    JSON.stringify({
      eval_id: id,
      contract_hash: files["contract.json"],
      evaluate_hash: files["evaluate.py"],
      candidate: "cand.csv",
      split: "cv",
      created_at: TS,
      ...(mean === undefined
        ? { status: "failed", reason: "timeout", scores: [] }
        : { status: "ok", scores: [{ seed: 0, score: mean }], mean, std: 0 }),
    }),
  );
}

/** <config>/ml-ralph/holdout/<project key>/<id>.json, next to the records store */
async function holdoutFile(id: string) {
  const records = await recordsDir(dir);
  return join(
    dirname(dirname(records)),
    "holdout",
    basename(records),
    `${id}.json`,
  );
}

async function storeHoldout(id: string, record: Record<string, unknown>) {
  await Bun.write(
    await holdoutFile(id),
    JSON.stringify({ scored_at: TS, ...record }),
  );
}

const storeVerifier = (id: string, verdict: VerifierRecord["verdict"]) =>
  writeVerifierRecord(dir, {
    id,
    ts: TS,
    hypothesis_id: "H-1",
    model: null,
    duration_ms: 1,
    verdict,
    reason: verdict === "approve" ? "checks_passed" : "checks_failed",
    checks: { leakage: "pass", protocol_change: "pass", rubrics: "pass" },
    raw_output: null,
    raw_stderr: null,
  });

/** Everything the runner keeps about a run that completed on this eval */
async function storeCompletion(id: string, search: number, holdout: number) {
  await storeEval(id, { mean: search });
  await storeHoldout(id, { status: "ok", score: holdout, gap: 0 });
  await storeVerifier(`v-${id}`, "approve");
}

const log = (...events: Record<string, unknown>[]) =>
  appendFile(
    join(dir, ".ml-ralph/log.jsonl"),
    events.map((e) => `${JSON.stringify({ ts: TS, ...e })}\n`).join(""),
  );

/** A run_complete line with scores no record holds */
const runComplete = (id: string, extra: Record<string, unknown> = {}) => ({
  type: "run_complete",
  eval_id: id,
  search_score: 0.9999,
  holdout_score: 0.9998,
  verifier_verdict: "approve",
  verifier_id: `v-${id}`,
  ...extra,
});

const backed = (id: string, search: number, holdout: number) => ({
  type: "run_complete" as const,
  ts: TS,
  eval_id: id,
  search_score: search,
  holdout_score: holdout,
  verifier_verdict: "approve" as const,
  verifier_id: `v-${id}`,
});

const completion = async () => (await getResults(dir)).completion;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-completion-"));
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await Bun.write(join(dir, ".ml-ralph/eval/evaluate.py"), "print('x')\n");
  await lock();
});

afterEach(async () => {
  await rm(await recordsDir(dir), { recursive: true, force: true });
  await rm(dirname(await holdoutFile("x")), { recursive: true, force: true });
  await rm(dir, { recursive: true, force: true });
});

describe("a run_complete line the records back", () => {
  test("is shown with the scores of the records, not of the line", async () => {
    await storeCompletion("e1", 0.93, 0.92);
    await log(runComplete("e1", { note: "free text" }));
    expect(await completion()).toEqual(backed("e1", 0.93, 0.92));
  });

  test("is judged in the contract's direction when lower is better", async () => {
    await lock({ ...CONTRACT, direction: "min", success_threshold: 0.2 });
    await storeCompletion("good", 0.15, 0.16);
    await log(runComplete("good"));
    expect(await completion()).toEqual(backed("good", 0.15, 0.16));

    // Above the threshold, then below it with a gap of 0.09
    await storeCompletion("high", 0.2, 0.21);
    await storeCompletion("gap", 0.1, 0.19);
    await log(runComplete("high"), runComplete("gap"));
    expect(await completion()).toEqual(backed("good", 0.15, 0.16));
  });

  test("is found behind more other events than any results limit", async () => {
    await storeCompletion("e1", 0.93, 0.92);
    await log(runComplete("e1"));
    await log(
      ...Array.from({ length: 300 }, (_, i) =>
        i % 2 ? { type: "thinking", subject: `${i}` } : runComplete(`no-${i}`),
      ),
    );
    expect((await getResults(dir, 1)).completion).toEqual(
      backed("e1", 0.93, 0.92),
    );
  });
});

describe("a run_complete line the records do not back", () => {
  const cases: Array<[string, () => Promise<unknown>]> = [
    [
      "no eval record",
      async () => rm(join(await evalsDir(dir), "bad"), { recursive: true }),
    ],
    ["a failed eval", () => storeEval("bad")],
    ["no holdout record", async () => rm(await holdoutFile("bad"))],
    [
      "a failed holdout run",
      () => storeHoldout("bad", { status: "failed", reason: "timeout" }),
    ],
    [
      "a holdout score below success_threshold",
      () => storeCompletion("bad", 0.9, 0.89),
    ],
    [
      "a gap above holdout_gap_threshold",
      () => storeCompletion("bad", 0.95, 0.91),
    ],
    [
      "no verifier record",
      async () => rm(join(await recordsDir(dir), "verifier/v-bad.json")),
    ],
    ["a verifier that rejected", () => storeVerifier("v-bad", "reject")],
  ];

  test.each(cases)(
    "%s: skipped for the earlier completion, null without one",
    async (_name, spoil) => {
      await storeCompletion("bad", 0.93, 0.92);
      await log(runComplete("bad"));
      // The records back it until the one under test is spoiled
      expect(await completion()).toEqual(backed("bad", 0.93, 0.92));
      await spoil();
      expect(await completion()).toBeNull();

      await storeCompletion("old", 0.94, 0.93);
      await Bun.write(join(dir, ".ml-ralph/log.jsonl"), "");
      await log(runComplete("old"), runComplete("bad"));
      expect(await completion()).toEqual(backed("old", 0.94, 0.93));
    },
  );

  test("ids that are missing, not strings or not the record's own are skipped", async () => {
    await storeCompletion("e1", 0.93, 0.92);
    await storeVerifier("v_1", "approve");
    await log(
      runComplete("e1", { eval_id: undefined }),
      runComplete("e1", { eval_id: "../e1" }),
      runComplete("e1", { verifier_id: 1 }),
      // Cleans up to the file name of v_1
      runComplete("e1", { verifier_id: "v/1" }),
    );
    expect(await completion()).toBeNull();
  });

  test("edited eval files, or an eval from an older lock: skipped", async () => {
    await storeCompletion("e1", 0.93, 0.92);
    await log(runComplete("e1"));

    const easier = { ...CONTRACT, success_threshold: 0.6 };
    await writeContract(easier);
    expect(await completion()).toBeNull();
    await writeContract(CONTRACT);
    expect(await completion()).toEqual(backed("e1", 0.93, 0.92));
    const evaluate = join(dir, ".ml-ralph/eval/evaluate.py");
    await Bun.write(evaluate, "print('easier')\n");
    expect(await completion()).toBeNull();
    await Bun.write(evaluate, "print('x')\n");

    await lock(easier);
    expect(await completion()).toBeNull();
  });
});

describe("rejected and blocked lines", () => {
  test("keep only type, ts, eval_id and the reason code", async () => {
    await storeCompletion("e1", 0.93, 0.92);
    await log(runComplete("e1"), {
      type: "completion_rejected",
      eval_id: "e2",
      reason: "holdout_failed",
      detail: "holdout was 0.87",
      holdout_score: 0.87,
      search_score: 0.95,
      verifier_id: "v-e2",
    });
    expect(await completion()).toEqual({
      type: "completion_rejected",
      ts: TS,
      eval_id: "e2",
      reason: "holdout_failed",
    });

    await log({
      type: "completion_blocked",
      eval_id: "e3",
      reason: "holdout_error",
      error: "score 0.87",
      holdout_score: 0.87,
    });
    expect(await completion()).toEqual({
      type: "completion_blocked",
      ts: TS,
      eval_id: "e3",
      reason: "holdout_error",
    });
  });

  test("free text in ts, eval_id or reason is dropped too", async () => {
    await log({
      type: "completion_rejected",
      ts: "holdout 0.87",
      eval_id: "scored 0.87 on the holdout",
      // A code, but of completion_blocked
      reason: "holdout_error",
    });
    expect(await completion()).toEqual({ type: "completion_rejected" });
  });
});
