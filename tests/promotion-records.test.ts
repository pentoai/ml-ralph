/**
 * Promotion records outside the project: the first run under the records store
 * ignores old in-project records (one runner-only notice), and a promotion's
 * score reaches `ml-ralph status`, the results the TUI shows, and report.md
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runControlCommand } from "../src/infrastructure/control/cli.ts";
import { getResults } from "../src/infrastructure/control/ops.ts";
import { hashCandidate } from "../src/infrastructure/ralph/candidate-hash.ts";
import {
  type EvalLock,
  lockEvalContract,
  readEvalLock,
} from "../src/infrastructure/ralph/eval-lock.ts";
import type { PromotionDeps } from "../src/infrastructure/ralph/promotion.ts";
import {
  evalsDir,
  incumbentFile,
  LEGACY_RECORDS,
  takeIgnoredLegacyRecords,
} from "../src/infrastructure/ralph/records.ts";
import { RalphRunner } from "../src/infrastructure/ralph/runner.ts";

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv_5fold",
  seeds: [0, 1, 2],
  protocol: "5-fold CV",
  success_threshold: 0.95,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 600,
  baseline_score: 0.8,
};
const HEAD_REF = "c".repeat(40);

let dir: string;
let lockFiles: EvalLock["files"];
let evalCounter = 0;

const appendLog = (event: Record<string, unknown>) =>
  appendFile(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`,
  );

const logEvents = async () =>
  (await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);

/** What `ml-ralph eval` records: metrics.json and the eval event, in the store, plus the log line */
async function runnerEval(mean: number): Promise<string> {
  const id = `eval-rec-${++evalCounter}`;
  const root = join(await evalsDir(dir), id);
  const candidate = join(dir, "submissions/h001.csv");
  await Bun.write(candidate, "id,pred\n1,0.9\n");
  await Bun.write(
    join(root, "metrics.json"),
    JSON.stringify({
      candidate_hash: await hashCandidate(candidate),
      eval_id: id,
      contract_hash: lockFiles["contract.json"],
      evaluate_hash: lockFiles["evaluate.py"],
      candidate: "submissions/h001.csv",
      split: "cv_5fold",
      created_at: new Date().toISOString(),
      sha: HEAD_REF,
      status: "ok",
      scores: [{ seed: 0, score: mean }],
      mean,
      std: 0.004,
    }),
  );
  const event = {
    ts: new Date().toISOString(),
    type: "eval",
    eval_id: id,
    status: "ok",
    candidate: "submissions/h001.csv",
    sha: HEAD_REF,
    mean,
    std: 0.004,
  };
  await Bun.write(join(root, "event.json"), JSON.stringify(event));
  await appendFile(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify(event)}\n`,
  );
  return id;
}

type Iteration = (i: number) => Promise<string>;

class FakeRunner extends RalphRunner {
  constructor(
    config: ConstructorParameters<typeof RalphRunner>[0],
    private body: Iteration,
  ) {
    super(config);
  }
  protected override async runIteration(): Promise<string> {
    return this.body(this.getCurrentIteration());
  }
}

const deps = (): Partial<PromotionDeps> => ({
  gitHead: async () => ({ ok: true, ref: HEAD_REF }),
  tagBest: async () => null,
  isAncestor: async () => true,
  verify: async () => ({
    id: "v-1",
    verdict: "approve",
    checks: { leakage: "pass", protocol_change: "pass", rubrics: "pass" },
    reason: "looks fine",
    outputPath: ".ml-ralph/verifier/v-1.json",
    feedback: "Verifier verdict: approve - looks fine",
  }),
});

async function run(maxIterations: number, body: Iteration) {
  const errors: string[] = [];
  const runner = new FakeRunner(
    {
      projectPath: dir,
      maxIterations,
      promotionDeps: deps(),
      onError: (e) => errors.push(e.message),
    },
    body,
  );
  await runner.start();
  return errors;
}

/** Old in-project records an agent could have forged: a high incumbent score and a baseline */
async function plantLegacyRecords() {
  await Bun.write(
    join(dir, ".ml-ralph/evals/eval-old/metrics.json"),
    JSON.stringify({
      eval_id: "eval-old",
      contract_hash: lockFiles["contract.json"],
      evaluate_hash: lockFiles["evaluate.py"],
      candidate: "x",
      split: "cv_5fold",
      created_at: "2026-01-01T00:00:00.000Z",
      status: "ok",
      scores: [{ seed: 0, score: 0.99 }],
      mean: 0.99,
      std: 0,
    }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/incumbent.json"),
    JSON.stringify({
      eval_id: "eval-old",
      candidate: "x",
      ref: "e".repeat(40),
      verifier_id: "v-0",
      promoted_at: "2026-01-01T00:00:00.000Z",
    }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/baseline.json"),
    JSON.stringify({ ref: "e".repeat(40), recorded_at: "2026-01-01" }),
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-records-"));
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await Bun.write(join(dir, ".ml-ralph/RALPH.md"), "# ralph");
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved", problem: "Churn" }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(CONTRACT),
  );
  await Bun.write(join(dir, ".ml-ralph/eval/evaluate.py"), "print('x')\n");
  expect((await lockEvalContract(dir)).ok).toBe(true);
  const lock = await readEvalLock(dir);
  if (!lock) throw new Error("expected an eval lock");
  lockFiles = lock.files;
  await Bun.write(join(dir, ".ml-ralph/log.jsonl"), "");
  await appendLog({
    type: "hypothesis",
    id: "H-001",
    claim: "time features help",
    expected_delta: 0.03,
    rubrics: ["no test labels used"],
    kill_criterion: "no gain",
  });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("the first run under the records store", () => {
  test("ignores in-project records, says so once, and compares with the contract baseline", async () => {
    await plantLegacyRecords();
    // 0.85 loses to the forged 0.99 incumbent but beats baseline_score 0.8
    const errors = await run(1, async () => {
      const id = await runnerEval(0.85);
      return `<iteration_complete> <candidate_complete eval_id="${id}">`;
    });
    expect(errors).toEqual([]);

    const events = await logEvents();
    const notices = events.filter((e) => e.type === "records_ignored");
    expect(notices).toHaveLength(1);
    expect(notices[0]?.files).toEqual([...LEGACY_RECORDS]);
    const [promotion] = events.filter((e) => e.type === "promotion");
    expect(promotion).toMatchObject({
      verdict: "promoted",
      reference_mean: 0.8,
    });
    expect(promotion?.incumbent_eval_id).toBeUndefined();
    expect(String(promotion?.reason)).toContain("baseline_score");

    // A second run names nothing again
    await run(1, async () => "<iteration_complete>");
    const again = (await logEvents()).filter(
      (e) => e.type === "records_ignored",
    );
    expect(again).toHaveLength(1);
  });

  test("a project without old records gets no notice", async () => {
    await run(1, async () => "<iteration_complete>");
    expect((await logEvents()).some((e) => e.type === "records_ignored")).toBe(
      false,
    );
    expect(await takeIgnoredLegacyRecords(dir)).toEqual([]);
  });
});

describe("a promoted score is shown from the records store", () => {
  test("ml-ralph status, the results the TUI shows, and report.md carry the incumbent's score", async () => {
    let promoted = "";
    const errors = await run(1, async () => {
      promoted = await runnerEval(0.8765);
      return `<iteration_complete> <candidate_complete eval_id="${promoted}">`;
    });
    expect(errors).toEqual([]);
    const stored = await Bun.file(await incumbentFile(dir)).json();
    expect(stored.eval_id).toBe(promoted);
    // Nothing of it lives in the project
    expect(await Bun.file(join(dir, ".ml-ralph/incumbent.json")).exists()).toBe(
      false,
    );

    const status = await runControlCommand("status", ["--project", dir], dir);
    expect(status.code).toBe(0);
    expect(status.stdout).toContain("0.87650");
    expect(status.stdout).toContain(promoted);
    const json = await runControlCommand(
      "status",
      ["--project", dir, "--json"],
      dir,
    );
    expect(JSON.parse(json.stdout).incumbent).toMatchObject({
      eval_id: promoted,
      mean: 0.8765,
    });

    const results = await getResults(dir);
    expect(results.incumbent).toMatchObject({
      eval_id: promoted,
      mean: 0.8765,
    });

    const reports = await readdir(join(dir, ".ml-ralph/reports"));
    expect(reports).toHaveLength(1);
    const report = await Bun.file(
      join(dir, ".ml-ralph/reports", reports[0] as string, "report.md"),
    ).text();
    expect(report).toContain("0.8765");
    expect(report).toContain(promoted);
  });
});
