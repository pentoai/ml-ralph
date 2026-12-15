/**
 * Tests for `ml-ralph reproduce` with a stub evaluator in a real git repository
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runEvalCommand } from "../ralph/eval-command.ts";
import { lockEvalContract } from "../ralph/eval-lock.ts";
import {
  type EvalMetricsOk,
  readEvalMetrics,
  writeEvalMetrics,
} from "../ralph/eval-metrics.ts";
import { runGit } from "../ralph/git.ts";
import { readStoredLock, writeStoredLock } from "../ralph/lock-store.ts";
import { recordsDir } from "../ralph/records.ts";
import { compareScores, reproduceEval } from "../ralph/reproduce.ts";
import { runReproduceCommand } from "./reproduce.ts";

/**
 * The score is 0.5 + seed/10 + the number in the untracked data/offset file.
 * data/mode (untracked too) picks a failure; every call is recorded.
 */
const STUB_EVALUATE = `import argparse, json, os, sys, time
ap = argparse.ArgumentParser()
ap.add_argument("--candidate")
ap.add_argument("--split")
ap.add_argument("--seed", type=int)
a = ap.parse_args()
ED = os.environ["ML_RALPH_EVAL_DIR"]
with open(os.path.join(ED, "calls.jsonl"), "a") as f:
    f.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "holdout": os.environ.get("ML_RALPH_HOLDOUT_PATH")}) + "\\n")
open(a.candidate).read()
mode = open("data/mode").read().strip() if os.path.exists("data/mode") else ""
if mode == "crash" and a.seed == 1:
    sys.exit(4)
if mode == "hang":
    open(os.path.join(ED, "started"), "w").write("1")
    time.sleep(60)
offset = float(open("data/offset").read()) if os.path.exists("data/offset") else 0.0
print(json.dumps({"score": 0.5 + a.seed / 10 + offset}))
`;

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv_5fold",
  seeds: [0, 1, 2],
  protocol: "5-fold CV",
  success_threshold: 0.9,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 2,
  baseline_score: 0.5,
};

let dir: string;
const git = (...args: string[]) => runGit(dir, args);
const evalFile = (name: string) => join(dir, ".ml-ralph/eval", name);

async function project() {
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await mkdir(join(dir, "data"));
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved" }),
  );
  await Bun.write(evalFile("contract.json"), JSON.stringify(CONTRACT));
  await Bun.write(evalFile("evaluate.py"), STUB_EVALUATE);
  expect((await lockEvalContract(dir)).ok).toBe(true);
  await git("init", "-q");
  await git("config", "user.email", "t@t");
  await git("config", "user.name", "t");
  await Bun.write(join(dir, ".gitignore"), ".ml-ralph/\ndata/\n");
  await Bun.write(join(dir, "cand.txt"), "model v1");
  await git("add", ".");
  await git("commit", "-qm", "candidate");
}

/** Score cand.txt for real and return its metrics */
async function recordedEval(): Promise<EvalMetricsOk> {
  const result = await runEvalCommand(["cand.txt"], { cwd: dir });
  expect(result.code).toBe(0);
  return result.metrics as EvalMetricsOk;
}

const calls = async () => {
  const file = Bun.file(evalFile("calls.jsonl"));
  if (!(await file.exists())) return [];
  return (await file.text())
    .trim()
    .split("\n")
    .map(
      (l) =>
        JSON.parse(l) as {
          argv: string[];
          cwd: string;
          holdout: string | null;
        },
    );
};

/** HEAD, branches, tags, status, worktrees and leftover snapshot dirs */
async function gitState() {
  const out = async (...args: string[]) => (await git(...args)).out;
  const snapshots = await readdir(join(dir, ".ml-ralph/snapshots")).catch(
    () => [] as string[],
  );
  return {
    head: await out("rev-parse", "HEAD"),
    refs: await out("for-each-ref"),
    status: await out("status", "--porcelain", "--untracked-files=all"),
    worktrees: await out("worktree", "list", "--porcelain"),
    snapshots,
  };
}

/** Every file of the records store with its content, and log.jsonl */
async function written() {
  const root = await recordsDir(dir);
  const files: Record<string, string> = {};
  for (const name of await readdir(root, { recursive: true })) {
    const file = Bun.file(join(root, name));
    if (await file.exists()) files[name] = await file.text();
  }
  const log = Bun.file(join(dir, ".ml-ralph/log.jsonl"));
  return { files, log: (await log.exists()) ? await log.text() : "" };
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-reproduce-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("compareScores", () => {
  test("within the larger std reproduces, outside diverges", () => {
    const rec = { mean: 0.8, std: 0.01 };
    expect(compareScores(rec, { mean: 0.82, std: 0.03 }).verdict).toBe(
      "reproduced",
    );
    expect(compareScores(rec, { mean: 0.82, std: 0.005 }).verdict).toBe(
      "diverged",
    );
    expect(compareScores(rec, { mean: 0.81, std: 0 }).tolerance).toBe(0.01);
  });

  test("both stds 0: only the exact mean reproduces", () => {
    const rec = { mean: 0.8, std: 0 };
    expect(compareScores(rec, { mean: 0.8, std: 0 }).verdict).toBe(
      "reproduced",
    );
    expect(compareScores(rec, { mean: 0.8000001, std: 0 }).verdict).toBe(
      "diverged",
    );
  });
});

describe("reproduce", () => {
  test("re-scores at the eval's commit on the search split, prints both scores and changes nothing", async () => {
    await project();
    await Bun.write(join(dir, "data/offset"), "0.01");
    const metrics = await recordedEval();
    // HEAD moves on, and the working tree changes the candidate: the eval's commit is what counts
    await Bun.write(join(dir, "cand.txt"), "model v2");
    await git("commit", "-qam", "next");
    await Bun.write(join(dir, "cand.txt"), "dirty");
    const before = await gitState();
    const records = await written();
    const callsBefore = (await calls()).length;
    const inherited = process.env.ML_RALPH_HOLDOUT_PATH;
    process.env.ML_RALPH_HOLDOUT_PATH = "/sealed/holdout.csv";
    let result: Awaited<ReturnType<typeof runReproduceCommand>>;
    try {
      result = await runReproduceCommand(dir, new Map(), [metrics.eval_id]);
    } finally {
      if (inherited === undefined) delete process.env.ML_RALPH_HOLDOUT_PATH;
      else process.env.ML_RALPH_HOLDOUT_PATH = inherited;
    }

    expect(result.code).toBe(0);
    expect(result.stdout).toContain(
      `recorded: mean=${metrics.mean} std=${metrics.std}`,
    );
    expect(result.stdout).toMatch(/^reproduced: mean=[\d.]+ std=[\d.]+$/m);
    expect(result.stdout).toContain("verdict: reproduced");
    const fresh = (await calls()).slice(callsBefore);
    expect(fresh.map((c) => c.argv[c.argv.indexOf("--seed") + 1])).toEqual([
      "0",
      "1",
      "2",
    ]);
    for (const call of fresh) {
      // Search split only; the holdout path never reaches the evaluator
      expect(call.argv[call.argv.indexOf("--split") + 1]).toBe("cv_5fold");
      expect(call.holdout).toBeNull();
      expect(call.cwd).toContain(
        `.ml-ralph/snapshots/reproduce-${metrics.eval_id}-`,
      );
    }
    expect(await gitState()).toEqual(before);
    expect(await written()).toEqual(records);
  });

  test("--json prints the same fields; a moved score diverges with exit 1", async () => {
    await project();
    const metrics = await recordedEval();
    // The untracked data the eval read has changed since
    await Bun.write(join(dir, "data/offset"), "0.2");
    const result = await runReproduceCommand(dir, new Map([["--json", true]]), [
      metrics.eval_id,
    ]);
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.recorded).toEqual({ mean: metrics.mean, std: metrics.std });
    expect(report.reproduced.mean).toBeCloseTo(metrics.mean + 0.2, 9);
    expect(report.reproduced.std).toBeCloseTo(metrics.std, 9);
    expect(report.verdict).toBe("diverged");
    expect(report.sha).toBe(metrics.sha);
  });

  test("a crashing seed exits 3 with its code, prints no verdict and leaves nothing behind", async () => {
    await project();
    const metrics = await recordedEval();
    await Bun.write(join(dir, "data/mode"), "crash");
    const before = await gitState();
    const result = await runReproduceCommand(dir, new Map(), [metrics.eval_id]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("on seed 1 (nonzero_exit)");
    expect(result.stdout).not.toContain("verdict");
    expect(await gitState()).toEqual(before);
  });

  test("a timed-out seed exits 3 with code timeout", async () => {
    await project();
    const metrics = await recordedEval();
    await Bun.write(join(dir, "data/mode"), "hang");
    const before = await gitState();
    const result = await runReproduceCommand(dir, new Map(), [metrics.eval_id]);
    expect(result.code).toBe(3);
    expect(result.stderr).toContain("on seed 0 (timeout)");
    expect(result.stdout).toBe("");
    expect(await gitState()).toEqual(before);
  }, 15_000);
});

describe("refusals run no evaluator and exit 2", () => {
  const refused = async (evalId: string, env = {}) => {
    const before = (await calls()).length;
    const result = await runReproduceCommand(dir, new Map(), [evalId], {
      env,
    });
    expect(result.code).toBe(2);
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
    expect((await calls()).length).toBe(before);
    expect((await gitState()).worktrees.match(/^worktree /gm)).toHaveLength(1);
    return result.stderr;
  };
  const rewrite = async (id: string, patch: Partial<EvalMetricsOk>) => {
    const m = (await readEvalMetrics(dir, id)) as EvalMetricsOk;
    await writeEvalMetrics(dir, { ...m, ...patch });
  };

  test("no records store for the project", async () => {
    await project();
    expect(await refused("eval-x")).toContain("no records store");
  });

  test("an eval id without metrics.json", async () => {
    await project();
    await recordedEval();
    expect(await refused("eval-missing")).toContain("has no metrics.json");
  });

  test("an eval whose status is not ok", async () => {
    await project();
    await Bun.write(join(dir, "data/mode"), "crash");
    const result = await runEvalCommand(["cand.txt"], { cwd: dir });
    expect(result.metrics?.status).toBe("failed");
    expect(await refused(result.metrics?.eval_id as string)).toContain(
      "has status failed",
    );
  });

  test("lock hashes that differ from the lock store entry", async () => {
    await project();
    const { eval_id } = await recordedEval();
    const stored = await readStoredLock(dir);
    await writeStoredLock(dir, {
      locked_at: stored?.locked_at as string,
      files: {
        "contract.json": stored?.files["contract.json"] as string,
        "evaluate.py": "0".repeat(64),
      },
    });
    expect(await refused(eval_id)).toContain("different eval lock");
  });

  test("a SHA that is not in the repository", async () => {
    await project();
    const { eval_id } = await recordedEval();
    await rewrite(eval_id, { sha: "1".repeat(40) });
    expect(await refused(eval_id)).toContain("is not in the repository");
  });

  test("a candidate hash that differs at that SHA", async () => {
    await project();
    const { eval_id } = await recordedEval();
    await rewrite(eval_id, { candidate_hash: "f".repeat(64) });
    expect(await refused(eval_id)).toContain("candidate_hash_mismatch");
    expect((await gitState()).snapshots).toEqual([]);
  });

  test("an ablation eval", async () => {
    await project();
    const { eval_id } = await recordedEval();
    await rewrite(eval_id, { candidate: ".ml-ralph/ablation/run-1/cand.txt" });
    expect(await refused(eval_id)).toContain("ablation eval");
  });

  test("inside the research agent's session", async () => {
    await project();
    const { eval_id } = await recordedEval();
    expect(await refused(eval_id, { ML_RALPH_ITERATION: "3" })).toContain(
      "agent session of a run",
    );
  });
});

describe("Docker sandbox", () => {
  /** A docker stub: `run` executes the command after the image in the -w directory */
  const STUB = `#!/bin/sh
echo "$@" >> "$(dirname "$0")/docker.log"
case "$1" in
  info) echo 27.0.0 ;;
  image|rm) ;;
  run)
    shift
    while [ $# -gt 0 ]; do
      case "$1" in
        -w) wd="$2"; shift 2 ;;
        ml-ralph-sandbox:*) shift; break ;;
        *) shift ;;
      esac
    done
    cd "$wd" && exec "$@" ;;
esac
`;
  const stub = async (body: string) => {
    const bin = join(dir, "..", `${dir.split("/").pop()}-bin`);
    await mkdir(bin, { recursive: true });
    await Bun.write(join(bin, "docker"), body);
    await chmod(join(bin, "docker"), 0o755);
    return bin;
  };
  afterEach(async () => {
    await rm(`${dir}-bin`, { recursive: true, force: true });
  });

  test("runs the evaluator in an eval container at the worktree", async () => {
    await project();
    const metrics = await recordedEval();
    await Bun.write(
      join(dir, ".ml-ralph/config.json"),
      JSON.stringify({ sandbox: "docker" }),
    );
    const bin = await stub(STUB);
    const before = (await calls()).length;
    const outcome = await reproduceEval(dir, metrics.eval_id, {
      docker: join(bin, "docker"),
    });
    expect(outcome.kind).toBe("done");
    const log = await Bun.file(join(bin, "docker.log")).text();
    const runs = log.split("\n").filter((l) => l.startsWith("run "));
    expect(runs).toHaveLength(3);
    expect(runs[0]).toContain("ml-ralph.sandbox=eval");
    expect(runs[0]).toContain(`-w ${dir}/.ml-ralph/snapshots/reproduce-`);
    expect(runs[0]).not.toContain("ML_RALPH_HOLDOUT_PATH");
    expect((await calls()).length).toBe(before + 3);
  });

  test("a missing docker daemon refuses with one line", async () => {
    await project();
    const metrics = await recordedEval();
    const bin = await stub(
      '#!/bin/sh\necho "Cannot connect to the Docker daemon" >&2\nexit 1\n',
    );
    const result = await runReproduceCommand(
      dir,
      new Map([["--sandbox", "docker"]]),
      [metrics.eval_id],
      { docker: join(bin, "docker") },
    );
    expect(result.code).toBe(2);
    expect(result.stderr).toContain("Docker is unavailable");
    expect(result.stderr).toContain("Cannot connect to the Docker daemon");
    expect(result.stderr.trim().split("\n")).toHaveLength(1);
  });
});

describe("SIGINT", () => {
  test("stops the evaluator and removes the worktree", async () => {
    await project();
    const metrics = await recordedEval();
    await Bun.write(join(dir, "data/mode"), "hang");
    // Long enough that the seed is still running when the signal comes
    const before = await gitState();
    const proc = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, "../../index.tsx"),
        "reproduce",
        metrics.eval_id,
        "--project",
        dir,
      ],
      { stdout: "pipe", stderr: "pipe", env: process.env },
    );
    const started = Bun.file(evalFile("started"));
    for (let i = 0; i < 100 && !(await started.exists()); i++) {
      await Bun.sleep(50);
    }
    expect(await started.exists()).toBe(true);
    proc.kill("SIGINT");
    expect(await proc.exited).toBe(130);
    expect(await new Response(proc.stdout).text()).not.toContain("verdict");
    expect(await gitState()).toEqual(before);
  }, 20_000);
});
