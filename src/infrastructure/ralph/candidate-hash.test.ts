/**
 * Tests for the candidate hash: an eval binds the bytes it scored, and an edit
 * after it stops promotion and holdout scoring (fake evaluate.py, real git, no claude)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateLogEvent } from "../../domain/validation/index.ts";
import { checkCandidateHash, hashCandidate } from "./candidate-hash.ts";
import { runEvalCommand } from "./eval-command.ts";
import { type EvalLock, lockEvalContract } from "./eval-lock.ts";
import { readEvalMetrics, readEvalRecord } from "./eval-metrics.ts";
import { runGit } from "./git.ts";
import { scoreHoldout } from "./holdout.ts";
import {
  judgeCandidate,
  type PromotionDeps,
  readIncumbent,
  recordBaselineRef,
} from "./promotion.ts";
import { evalsDir } from "./records.ts";

/** Search runs score 0.9; holdout runs score 0.9 too, and leave a line in calls.jsonl */
const FAKE_EVALUATE = `import argparse, json, os

ap = argparse.ArgumentParser()
ap.add_argument("--candidate")
ap.add_argument("--split")
ap.add_argument("--seed", type=int)
a = ap.parse_args()
with open(os.path.join(os.environ["ML_RALPH_EVAL_DIR"], "calls.jsonl"), "a") as f:
    f.write(json.dumps({"split": a.split}) + "\\n")
print(json.dumps({"score": 0.9}))
`;

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv_5fold",
  seeds: [0],
  protocol: "5-fold CV",
  success_threshold: 0.95,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 30,
  baseline_score: 0.5,
};
const LONG_AGO = "2000-01-01T00:00:00.000Z";

let dir: string;
let configHome: string;
let lockFiles: EvalLock["files"];
let verifierCalls: number;
const savedXdg = process.env.XDG_CONFIG_HOME;

const git = async (...args: string[]) => {
  const r = await runGit(dir, args);
  expect(r.code).toBe(0);
  return r.out.trim();
};

/** The verifier approves; the tag is not moved; git is real */
const deps = (): Partial<PromotionDeps> => ({
  tagBest: async () => null,
  verify: async () => {
    verifierCalls++;
    return {
      id: "v-1",
      verdict: "approve",
      checks: { leakage: "pass", protocol_change: "pass", rubrics: "pass" },
      reason: "looks fine",
      outputPath: ".ml-ralph/verifier/v-1.json",
      feedback: "Verifier verdict: approve - looks fine",
    };
  },
});

/**
 * A git project with a locked contract, a hypothesis and a sealed holdout.
 * The candidate is an untracked predictions file, the case a commit SHA
 * cannot pin.
 */
async function setup() {
  await git("init", "-q");
  await git("config", "user.email", "t@example.com");
  await git("config", "user.name", "t");
  await Bun.write(join(dir, ".gitignore"), ".ml-ralph/\npreds/\n");
  await Bun.write(join(dir, "train.py"), "print('train')\n");
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved" }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(CONTRACT),
  );
  await Bun.write(join(dir, ".ml-ralph/eval/evaluate.py"), FAKE_EVALUATE);
  await git("add", "-A");
  await git("commit", "-qm", "init");
  const lock = await lockEvalContract(dir);
  if (!lock.ok) throw new Error("lock failed");
  lockFiles = lock.lock.files;
  await recordBaselineRef(dir);
  await Bun.write(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify({
      ts: new Date().toISOString(),
      type: "hypothesis",
      id: "H-001",
      claim: "a better model",
      expected_delta: 0.3,
      rubrics: ["no test labels used"],
      kill_criterion: "no gain",
    })}\n`,
  );
  const holdout = join(configHome, "sealed.txt");
  await Bun.write(holdout, "0.9");
  await mkdir(join(configHome, "ml-ralph"), { recursive: true });
  await Bun.write(
    join(configHome, "ml-ralph", "config.json"),
    JSON.stringify({ projects: { [dir]: { holdout_path: holdout } } }),
  );
}

/** Write the candidate and score it with the real `ml-ralph eval` */
async function evalCandidate(body = "id,pred\n1,0.9\n"): Promise<string> {
  await Bun.write(join(dir, "preds/h001.csv"), body);
  const result = await runEvalCommand(["preds"], { cwd: dir });
  expect(result.code).toBe(0);
  return result.metrics?.eval_id as string;
}

const judge = (evalId: string) =>
  judgeCandidate(
    {
      projectPath: dir,
      claimedEvalId: evalId,
      iterationStartedAt: LONG_AGO,
      lockedFiles: lockFiles,
    },
    deps(),
  );

const logEvents = async () =>
  (await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);

const holdoutRuns = async () => {
  const file = Bun.file(join(dir, ".ml-ralph/eval/calls.jsonl"));
  if (!(await file.exists())) return 0;
  return (await file.text()).split("\n").filter((l) => l.includes("holdout"))
    .length;
};

/** Drop candidate_hash from an eval's records, as an eval from before hashing has none */
async function stripHash(evalId: string) {
  const root = join(await evalsDir(dir), evalId);
  for (const name of ["metrics.json", "event.json"]) {
    const { candidate_hash: _gone, ...rest } = (await Bun.file(
      join(root, name),
    ).json()) as Record<string, unknown>;
    await Bun.write(join(root, name), JSON.stringify(rest));
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-cand-"));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-cand-config-"));
  process.env.XDG_CONFIG_HOME = configHome;
  verifierCalls = 0;
});

afterEach(async () => {
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME;
  else process.env.XDG_CONFIG_HOME = savedXdg;
  await rm(dir, { recursive: true, force: true });
  await rm(configHome, { recursive: true, force: true });
});

describe("hashCandidate", () => {
  test("a file hashes its bytes", async () => {
    await Bun.write(join(dir, "a.csv"), "abc");
    expect(await hashCandidate(join(dir, "a.csv"))).toBe(
      new Bun.CryptoHasher("sha256").update("abc").digest("hex"),
    );
  });

  test("a directory hashes its relative paths and bytes, wherever it lives", async () => {
    for (const root of ["one", "two"]) {
      await Bun.write(join(dir, root, "b.txt"), "b");
      await Bun.write(join(dir, root, "sub/a.txt"), "a");
    }
    const one = await hashCandidate(join(dir, "one"));
    expect(one).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashCandidate(join(dir, "two"))).toBe(one);

    await Bun.write(join(dir, "two/sub/a.txt"), "A");
    expect(await hashCandidate(join(dir, "two"))).not.toBe(one);
    // Same bytes under another name is another candidate
    await rm(join(dir, "two"), { recursive: true });
    await Bun.write(join(dir, "two/b.txt"), "b");
    await Bun.write(join(dir, "two/sub/c.txt"), "a");
    expect(await hashCandidate(join(dir, "two"))).not.toBe(one);
  });

  test("git data, runner state and bytecode caches are not part of a candidate", async () => {
    await Bun.write(join(dir, "c/model.py"), "x = 1\n");
    const before = await hashCandidate(join(dir, "c"));
    await Bun.write(join(dir, "c/.git/HEAD"), "ref");
    await Bun.write(join(dir, "c/.ml-ralph/log.jsonl"), "{}\n");
    await Bun.write(join(dir, "c/__pycache__/model.pyc"), "bytes");
    expect(await hashCandidate(join(dir, "c"))).toBe(before);
  });

  test("a missing path has no hash, and a missing record is its own reason", async () => {
    expect(await hashCandidate(join(dir, "nope"))).toBeNull();
    await Bun.write(join(dir, "a.csv"), "abc");
    expect(await checkCandidateHash(join(dir, "a.csv"), undefined)).toBe(
      "candidate_hash_missing",
    );
    const hash = (await hashCandidate(join(dir, "a.csv"))) as string;
    expect(await checkCandidateHash(join(dir, "a.csv"), hash)).toBeNull();
    expect(await checkCandidateHash(join(dir, "nope"), hash)).toBe(
      "candidate_hash_mismatch",
    );
  });
});

describe("ml-ralph eval binds the candidate it scored", () => {
  test("records candidate_hash in metrics.json and the eval event", async () => {
    await setup();
    const id = await evalCandidate();
    const hash = await hashCandidate(join(dir, "preds"));
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect((await readEvalMetrics(dir, id))?.candidate_hash).toBe(
      hash as string,
    );
    expect((await readEvalRecord(dir, id))?.candidate_hash).toBe(
      hash as string,
    );
    const logged = (await logEvents()).find((e) => e.eval_id === id);
    expect(logged?.candidate_hash).toBe(hash);
    const { ts: _ts, type: _type, ...body } = logged ?? {};
    expect(validateLogEvent("eval", body).valid).toBe(true);
  });
});

describe("judgeCandidate checks the candidate hash", () => {
  test("an unchanged candidate is promoted", async () => {
    await setup();
    const id = await evalCandidate();
    const decision = await judge(id);
    expect(decision.verdict).toBe("promoted");
    expect(verifierCalls).toBe(1);
    expect((await readIncumbent(dir)).state).toBe("ok");
  });

  test("a candidate edited after its eval is rejected with candidate_hash_mismatch, before the verifier", async () => {
    await setup();
    const id = await evalCandidate();
    await Bun.write(join(dir, "preds/h001.csv"), "id,pred\n1,0.1\n");

    const decision = await judge(id);
    expect(decision.verdict).toBe("rejected");
    expect(decision.reason).toBe("candidate_hash_mismatch");
    expect(decision.feedback).toBe(
      `Runner decision on ${JSON.stringify(id)}: rejected - candidate_hash_mismatch`,
    );
    expect(verifierCalls).toBe(0);
    expect((await readIncumbent(dir)).state).toBe("none");
    const promotion = (await logEvents()).find((e) => e.type === "promotion");
    expect(promotion).toMatchObject({
      verdict: "rejected",
      reason: "candidate_hash_mismatch",
      candidate_eval_id: id,
    });
  });

  test("a file added under the candidate directory after the eval is an edit too", async () => {
    await setup();
    const id = await evalCandidate();
    await Bun.write(join(dir, "preds/extra.csv"), "1\n");
    expect((await judge(id)).reason).toBe("candidate_hash_mismatch");
  });

  test("an eval recorded before candidate hashing is rejected with candidate_hash_missing", async () => {
    await setup();
    const id = await evalCandidate();
    await stripHash(id);
    const decision = await judge(id);
    expect(decision.verdict).toBe("rejected");
    expect(decision.reason).toBe("candidate_hash_missing");
    expect(verifierCalls).toBe(0);
  });

  test("a background eval's commit is hashed as committed, though HEAD has moved on", async () => {
    await setup();
    await Bun.write(join(dir, "model.txt"), "v1\n");
    await git("add", "model.txt");
    await git("commit", "-qm", "v1");
    const result = await runEvalCommand(["model.txt"], { cwd: dir });
    const id = result.metrics?.eval_id as string;
    // The agent keeps working: a later commit changes the file the eval scored
    await Bun.write(join(dir, "model.txt"), "v2\n");
    await git("commit", "-qam", "v2");
    expect((await judge(id)).verdict).toBe("promoted");
    // No snapshot is left behind
    expect(await readdir(join(dir, ".ml-ralph/snapshots"))).toEqual([]);
  });
});

describe("scoreHoldout checks the candidate hash", () => {
  test("an unchanged candidate is scored", async () => {
    await setup();
    const id = await evalCandidate();
    const result = await scoreHoldout(id, { projectPath: dir });
    expect(result).toMatchObject({ ok: true, holdoutScore: 0.9 });
    expect(await holdoutRuns()).toBe(1);
  });

  test("a candidate edited after its eval is blocked with candidate_hash_mismatch and nothing runs", async () => {
    await setup();
    const id = await evalCandidate();
    await Bun.write(join(dir, "preds/h001.csv"), "id,pred\n1,0.1\n");

    const result = await scoreHoldout(id, { projectPath: dir });
    expect(result).toMatchObject({
      ok: false,
      blocked: "candidate_hash_mismatch",
    });
    expect(await holdoutRuns()).toBe(0);
    // No claim was taken: the one holdout run is not spent on a refused candidate
    expect(
      await readdir(join(configHome, "ml-ralph")).then((names) =>
        names.includes("holdout"),
      ),
    ).toBe(false);
  });

  test("an eval recorded before candidate hashing is blocked with candidate_hash_missing", async () => {
    await setup();
    const id = await evalCandidate();
    await stripHash(id);
    const result = await scoreHoldout(id, { projectPath: dir });
    expect(result).toMatchObject({
      ok: false,
      blocked: "candidate_hash_missing",
    });
    expect(await holdoutRuns()).toBe(0);
  });
});
