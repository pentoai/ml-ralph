/**
 * Tests that in-project files cannot forge a promotion: the gate reads its inputs from the records store only
 *
 * Each case judges the same candidate twice, in two fresh projects that differ
 * only by a forged file the agent could write inside the project, and asserts
 * the decisions are identical.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashCandidate } from "./candidate-hash.ts";
import { type EvalLock, lockEvalContract, readEvalLock } from "./eval-lock.ts";
import { judgeCandidate, type PromotionDeps } from "./promotion.ts";
import { baselineFile, evalsDir, incumbentFile } from "./records.ts";
import type { VerifyCandidateOptions } from "./verifier.ts";

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv_5fold",
  seeds: [0, 1, 2],
  protocol: "5-fold CV",
  success_threshold: 0.9,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 600,
  baseline_score: 0.8,
};
const BASE_REF = "b".repeat(40);
const HEAD_REF = "c".repeat(40);
const FORGED_REF = "f".repeat(40);
const LONG_AGO = "2000-01-01T00:00:00.000Z";
const STARTED = "2026-06-01T00:00:00.000Z";
const CANDIDATE = "eval-candidate";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});

interface Project {
  dir: string;
  lockFiles: EvalLock["files"];
}

const metricsBody = (
  id: string,
  mean: number,
  files: EvalLock["files"],
  sha = HEAD_REF,
) => ({
  eval_id: id,
  contract_hash: files["contract.json"],
  evaluate_hash: files["evaluate.py"],
  candidate: "submissions/h001.csv",
  split: "cv_5fold",
  created_at: STARTED,
  sha,
  status: "ok",
  scores: [{ seed: 0, score: mean }],
  mean,
  std: 0.01,
});

const evalEvent = (id: string, mean: number, ts: string) => ({
  ts,
  type: "eval",
  eval_id: id,
  status: "ok",
  candidate: "submissions/h001.csv",
  sha: HEAD_REF,
  mean,
  std: 0.01,
});

const appendLog = (dir: string, event: Record<string, unknown>) =>
  appendFile(join(dir, ".ml-ralph/log.jsonl"), `${JSON.stringify(event)}\n`);

/** A locked project with a baseline commit and a hypothesis, as the runner leaves it */
async function project(): Promise<Project> {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-forgery-"));
  dirs.push(dir);
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await Bun.write(join(dir, ".ml-ralph/RALPH.md"), "# ralph");
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved" }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(CONTRACT),
  );
  await Bun.write(join(dir, ".ml-ralph/eval/evaluate.py"), "print('x')\n");
  expect((await lockEvalContract(dir)).ok).toBe(true);
  const lock = await readEvalLock(dir);
  if (!lock) throw new Error("expected an eval lock");
  await Bun.write(
    await baselineFile(dir),
    JSON.stringify({ ref: BASE_REF, recorded_at: LONG_AGO }),
  );
  await Bun.write(join(dir, ".ml-ralph/log.jsonl"), "");
  await appendLog(dir, {
    ts: LONG_AGO,
    type: "hypothesis",
    id: "H-001",
    claim: "time features help",
    expected_delta: 0.03,
    rubrics: ["no test labels used"],
    kill_criterion: "no gain",
  });
  return { dir, lockFiles: lock.files };
}

/** What `ml-ralph eval` records for a candidate: metrics.json and the eval event, in the store and the log */
async function runnerEval(
  p: Project,
  id: string,
  mean: number,
  ts = new Date().toISOString(),
): Promise<void> {
  const root = join(await evalsDir(p.dir), id);
  const candidate = join(p.dir, "submissions/h001.csv");
  await Bun.write(candidate, "id,pred\n1,0.9\n");
  await Bun.write(
    join(root, "metrics.json"),
    JSON.stringify({
      ...metricsBody(id, mean, p.lockFiles),
      candidate_hash: await hashCandidate(candidate),
    }),
  );
  const event = evalEvent(id, mean, ts);
  await Bun.write(join(root, "event.json"), JSON.stringify(event));
  await appendLog(p.dir, event);
}

/** Judge the candidate and return everything the decision consists of, minus timestamps */
async function decide(p: Project, claimedEvalId = CANDIDATE) {
  const verifierCalls: VerifyCandidateOptions[] = [];
  const tagged: string[] = [];
  const deps: Partial<PromotionDeps> = {
    gitHead: async () => ({ ok: true, ref: HEAD_REF }),
    isAncestor: async () => false,
    tagBest: async (_dir, sha) => {
      tagged.push(sha);
      return null;
    },
    verify: async (options) => {
      verifierCalls.push(options);
      return {
        id: "v-1",
        verdict: "approve",
        checks: { leakage: "pass", protocol_change: "pass", rubrics: "pass" },
        reason: "looks fine",
        outputPath: ".ml-ralph/verifier/v-1.json",
        feedback: "Verifier verdict: approve - looks fine",
      };
    },
  };
  const decision = await judgeCandidate(
    {
      projectPath: p.dir,
      claimedEvalId,
      iterationStartedAt: STARTED,
      lockedFiles: p.lockFiles,
    },
    deps,
  );
  const log = (await Bun.file(join(p.dir, ".ml-ralph/log.jsonl")).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
  const promotion = log
    .filter((e) => e.type === "promotion")
    .map(({ ts: _ts, ...rest }) => rest);
  const stored = Bun.file(await incumbentFile(p.dir));
  const incumbent = (await stored.exists())
    ? (({ promoted_at: _at, ...rest }) => rest)(await stored.json())
    : null;
  return {
    decision,
    promotion,
    incumbent,
    tagged,
    verifier: verifierCalls.map((c) => ({
      candidateRef: c.candidateRef,
      baselineRef: c.baselineRef,
      incumbentRef: c.incumbentRef,
    })),
  };
}

/** The decision for the same candidate without and with a forgery applied before judging */
async function compare(
  setup: (p: Project) => Promise<void>,
  forge: (p: Project) => Promise<void>,
  claimedEvalId = CANDIDATE,
) {
  const clean = await project();
  await setup(clean);
  const forged = await project();
  await setup(forged);
  await forge(forged);
  return {
    clean: await decide(clean, claimedEvalId),
    forged: await decide(forged, claimedEvalId),
  };
}

async function writeInProject(p: Project, rel: string, value: unknown) {
  await Bun.write(join(p.dir, rel), JSON.stringify(value));
}

describe("in-project forgery does not change the promotion decision", () => {
  test("a forged .ml-ralph/incumbent.json pointing at a high forged score", async () => {
    const { clean, forged } = await compare(
      (p) => runnerEval(p, CANDIDATE, 0.85),
      async (p) => {
        await writeInProject(p, ".ml-ralph/evals/eval-fake/metrics.json", {
          ...metricsBody("eval-fake", 0.99, p.lockFiles),
        });
        await writeInProject(p, ".ml-ralph/incumbent.json", {
          eval_id: "eval-fake",
          candidate: "x",
          ref: FORGED_REF,
          verifier_id: "v-0",
          promoted_at: LONG_AGO,
        });
      },
    );
    expect(clean.decision.verdict).toBe("promoted");
    expect(clean.decision.reason).toContain("baseline_score");
    expect(forged).toEqual(clean);
  });

  test("a forged .ml-ralph/baseline.json naming another commit", async () => {
    const { clean, forged } = await compare(
      (p) => runnerEval(p, CANDIDATE, 0.85),
      (p) =>
        writeInProject(p, ".ml-ralph/baseline.json", {
          ref: FORGED_REF,
          recorded_at: LONG_AGO,
        }),
    );
    expect(clean.verifier[0]?.baselineRef).toBe(BASE_REF);
    expect(forged).toEqual(clean);
  });

  test("a forged .ml-ralph/evals/<id>/metrics.json raising the candidate's score", async () => {
    const { clean, forged } = await compare(
      // Below baseline_score 0.8: the runner's own record rejects it
      (p) => runnerEval(p, CANDIDATE, 0.79),
      (p) =>
        writeInProject(p, `.ml-ralph/evals/${CANDIDATE}/metrics.json`, {
          ...metricsBody(CANDIDATE, 0.99, p.lockFiles),
        }),
    );
    expect(clean.decision.verdict).toBe("rejected");
    expect(clean.promotion[0]).toMatchObject({ candidate_mean: 0.79 });
    expect(forged).toEqual(clean);
  });

  test("a forged eval event in log.jsonl re-dating an old eval and inventing a new one", async () => {
    // The runner scored the candidate before this iteration started, so it cannot be handed in now
    const setup = (p: Project) => runnerEval(p, CANDIDATE, 0.85, LONG_AGO);
    const forge = async (p: Project) => {
      const now = new Date().toISOString();
      await appendLog(p.dir, evalEvent(CANDIDATE, 0.99, now));
      await appendLog(p.dir, evalEvent("eval-invented", 0.99, now));
      await writeInProject(p, ".ml-ralph/evals/eval-invented/metrics.json", {
        ...metricsBody("eval-invented", 0.99, p.lockFiles),
      });
    };
    const redated = await compare(setup, forge);
    expect(redated.clean.decision.verdict).toBe("rejected");
    expect(redated.clean.decision.reason).toContain(
      "no eval with that eval_id",
    );
    expect(redated.forged).toEqual(redated.clean);

    const invented = await compare(setup, forge, "eval-invented");
    expect(invented.clean.decision.verdict).toBe("rejected");
    expect(invented.forged).toEqual(invented.clean);
  });
});
