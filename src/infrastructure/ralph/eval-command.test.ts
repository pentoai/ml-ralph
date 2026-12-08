/**
 * Tests for `ml-ralph eval` with a fake evaluate.py (no real training, no claude)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_RESULT_ENV } from "./background-env.ts";
import { runEvalCommand, runSeed } from "./eval-command.ts";
import { lockEvalContract } from "./eval-lock.ts";
import {
  type EvalMetricsFailed,
  type EvalMetricsOk,
  readEvalMetrics,
  readEvalRecord,
} from "./eval-metrics.ts";
import { runGit } from "./git.ts";
import { clearStoredLock } from "./lock-store.ts";
import { evalsDir } from "./records.ts";
import { REMOTE_START_LINE } from "./runpod/usage.ts";
import type { EvalEvent } from "./templates.ts";

/** The candidate file's content picks the behaviour; every call is recorded in calls.jsonl */
const FAKE_EVALUATE = `import argparse, json, os, subprocess, sys, time

ap = argparse.ArgumentParser()
ap.add_argument("--candidate")
ap.add_argument("--split")
ap.add_argument("--seed", type=int)
a = ap.parse_args()
ED = os.environ["ML_RALPH_EVAL_DIR"]
with open(os.path.join(ED, "calls.jsonl"), "a") as f:
    f.write(json.dumps({"argv": sys.argv[1:], "cwd": os.getcwd(), "script": os.path.abspath(__file__), "cache": os.environ.get("ML_RALPH_CACHE_DIR")}) + "\\n")
mode = open(a.candidate).read().strip()
if mode == "ok":
    print("training noise")
    print(json.dumps({"score": 0.5 + a.seed / 10}))
elif mode == "crash":
    sys.stderr.write("boom: bad shape\\n")
    sys.stderr.write('[pod-usage] {"wall_s":1,"gpu_util_mean":0,"gpu_util_max":0,"gpu_mem_peak_mib":0,"gpu_mem_total_mib":0,"cpu_load_mean":0,"vcpus":1}\\n')
    sys.exit(3)
elif mode == "pod":
    sys.stderr.write('[pod-usage] {"wall_s":120,"gpu_util_mean":12.0,"gpu_util_max":40,"gpu_mem_peak_mib":2048,"gpu_mem_total_mib":49152,"cpu_load_mean":3.5,"vcpus":8}\\n')
    print(json.dumps({"score": 0.8}))
elif mode == "queued":
    # Waits for a pod longer than the timeout, then runs well within it
    time.sleep(1.5)
    sys.stderr.write("[runpod] the command is starting\\n")
    sys.stderr.flush()
    time.sleep(0.4)
    print(json.dumps({"score": 0.6}))
elif mode == "garbage":
    print("not json")
elif mode == "no-score":
    print(json.dumps({"auc": 0.9}))
elif mode == "string-score":
    print(json.dumps({"score": "0.9"}))
elif mode == "fail-second-seed":
    if a.seed == 1:
        sys.exit(1)
    print(json.dumps({"score": 0.7}))
elif mode == "swap":
    with open(os.path.join(ED, "evaluate.py"), "w") as f:
        f.write("print('{\\"score\\": 999}')\\n")
    print(json.dumps({"score": 0.5}))
elif mode == "hang":
    child = subprocess.Popen(["sleep", "60"])
    with open(os.path.join(ED, "child.pid"), "w") as f:
        f.write(str(child.pid))
    time.sleep(60)
`;

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv_5fold",
  seeds: [0, 1, 2],
  protocol: "5-fold CV",
  success_threshold: 0.9,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 30,
  baseline_score: 0.5,
};

let dir: string;
const evalFile = (name: string) => join(dir, ".ml-ralph/eval", name);

async function setup(contract: object = CONTRACT, lock = true) {
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved" }),
  );
  await Bun.write(evalFile("contract.json"), JSON.stringify(contract));
  await Bun.write(evalFile("evaluate.py"), FAKE_EVALUATE);
  if (lock) expect((await lockEvalContract(dir)).ok).toBe(true);
}

/** Write a candidate whose content selects the fake evaluator's behaviour */
async function candidate(mode: string, name = "cand.txt") {
  await Bun.write(join(dir, name), mode);
  return name;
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
          script: string;
          cache: string | null;
        },
    );
};

const logEvents = async () => {
  const file = Bun.file(join(dir, ".ml-ralph/log.jsonl"));
  if (!(await file.exists())) return [];
  return (await file.text())
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l) as Record<string, unknown>);
};

const evalDirs = () =>
  evalsDir(dir)
    .then((d) => readdir(d))
    .catch(() => [] as string[]);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-eval-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("success", () => {
  test("in the background, scores the committed candidate from a snapshot of its commit", async () => {
    await setup();
    const git = (...args: string[]) => runGit(dir, args);
    await git("init", "-q");
    await git("config", "user.email", "t@t");
    await git("config", "user.name", "t");
    await Bun.write(join(dir, ".gitignore"), ".ml-ralph/\n");
    await candidate("ok");
    await git("add", ".");
    await git("commit", "-qm", "candidate");
    const progress: string[] = [];
    const result = await runEvalCommand(["cand.txt"], {
      cwd: dir,
      env: { [BACKGROUND_RESULT_ENV]: join(dir, "bg-9.result.json") },
      progress: (line) => progress.push(line),
    });
    expect(result.code).toBe(0);
    // Its log says how far it got: each seed's start, then its score
    expect(progress[0]).toMatch(/^seed \d+: started at /);
    expect(progress[1]).toMatch(/^seed \d+: score [\d.]+ in [\d.]+ min$/);
    const [first] = await calls();
    expect(first?.cwd).toEndWith(".ml-ralph/snapshots/bg-9");
    // The cache outlives the snapshot: it is the project's
    expect(first?.cache).toBe(join(dir, ".ml-ralph/cache"));
    expect(first?.argv).toContain(join(first?.cwd ?? "", "cand.txt"));
    // Recorded as the candidate's own path, and the snapshot is gone
    expect(result.metrics?.candidate).toBe("cand.txt");
    expect(await Bun.file(join(first?.cwd ?? "", "cand.txt")).exists()).toBe(
      false,
    );
  });

  test("runs evaluate.py once per seed and writes metrics.json", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });

    expect(result.code).toBe(0);
    const metrics = result.metrics as EvalMetricsOk;
    expect(metrics.status).toBe("ok");
    expect(result.stdout).toContain(metrics.eval_id);

    expect((await calls()).map(({ argv, cwd }) => ({ argv, cwd }))).toEqual([
      ...[0, 1, 2].map((seed) => ({
        argv: [
          "--candidate",
          join(dir, "cand.txt"),
          "--split",
          "cv_5fold",
          "--seed",
          String(seed),
        ],
        cwd: dir,
      })),
    ]);

    const onDisk = (await Bun.file(
      join(await evalsDir(dir), metrics.eval_id, "metrics.json"),
    ).json()) as EvalMetricsOk;
    const lock = (await Bun.file(evalFile("lock.json")).json()) as {
      files: Record<string, string>;
    };
    expect(onDisk.eval_id).toBe(metrics.eval_id);
    expect(onDisk.contract_hash).toBe(lock.files["contract.json"] as string);
    expect(onDisk.evaluate_hash).toBe(lock.files["evaluate.py"] as string);
    expect(onDisk.candidate).toBe("cand.txt");
    expect(onDisk.split).toBe("cv_5fold");
    expect(onDisk.status).toBe("ok");
    expect(onDisk.scores).toEqual([
      { seed: 0, score: 0.5, seconds: expect.any(Number) },
      { seed: 1, score: 0.6, seconds: expect.any(Number) },
      { seed: 2, score: 0.7, seconds: expect.any(Number) },
    ]);
    expect(onDisk.mean).toBeCloseTo(0.6, 10);
    expect(onDisk.std).toBeCloseTo(0.1, 10);
    expect(await readEvalMetrics(dir, metrics.eval_id)).toEqual(onDisk);
  });

  test("a seed run on a pod records how busy the pod was, and says it", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("pod")], { cwd: dir });
    const metrics = result.metrics as EvalMetricsOk;
    expect(metrics.scores[0]?.pod).toEqual({
      wall_s: 120,
      gpu_util_mean: 12,
      gpu_util_max: 40,
      gpu_mem_peak_mib: 2048,
      gpu_mem_total_mib: 49152,
      cpu_load_mean: 3.5,
      vcpus: 8,
    });
    expect(result.stdout).toContain(
      "seed 0 time: 2.0 min on the pod; GPU busy 12% on average (max 40%), GPU memory peak 2.0 of 48.0 GB; CPUs busy 3.5 of 8",
    );
    const local = await runEvalCommand([await candidate("ok")], { cwd: dir });
    expect(local.stdout).toMatch(/seed 2 time: \d+\.\d min\n/);
  });

  test("logs an eval event carrying the eval_id", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });
    const metrics = result.metrics as EvalMetricsOk;

    expect(await logEvents()).toEqual([
      expect.objectContaining({
        type: "eval",
        eval_id: metrics.eval_id,
        status: "ok",
        candidate: "cand.txt",
        mean: metrics.mean,
        std: metrics.std,
      }),
    ]);

    // The same event is the runner's record outside the project; nothing is written to .ml-ralph/evals
    expect(await readEvalRecord(dir, metrics.eval_id)).toEqual(
      (await logEvents())[0] as unknown as EvalEvent,
    );
    expect(await readdir(join(dir, ".ml-ralph"))).not.toContain("evals");
  });

  test("works from a subdirectory with a relative candidate", async () => {
    await setup();
    await mkdir(join(dir, "sub"));
    await candidate("ok", "sub/c.txt");
    const result = await runEvalCommand(["c.txt"], { cwd: join(dir, "sub") });

    expect(result.code).toBe(0);
    expect((result.metrics as EvalMetricsOk).candidate).toBe("sub/c.txt");
    expect((await calls())[0]?.cwd).toBe(dir);
  });

  test("runs a private copy of the verified bytes, not the file in the project", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });
    expect(result.code).toBe(0);

    const scripts = (await calls()).map((c) => c.script);
    expect(scripts).toHaveLength(3);
    for (const script of scripts) {
      expect(script).not.toBe(evalFile("evaluate.py"));
      expect(script.startsWith(dir)).toBe(false);
      expect(await Bun.file(script).exists()).toBe(false);
    }
  });

  test("swapping evaluate.py on disk mid-eval does not change what runs", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("swap")], {
      cwd: dir,
    });

    const metrics = result.metrics as EvalMetricsOk;
    expect(metrics.scores.map((s) => s.score)).toEqual([0.5, 0.5, 0.5]);
    expect(metrics.evaluate_hash).toBe(
      (
        (await Bun.file(evalFile("lock.json")).json()) as {
          files: Record<string, string>;
        }
      ).files["evaluate.py"] as string,
    );
    expect(await Bun.file(evalFile("evaluate.py")).text()).toContain("999");
  });

  test("std is 0 with a single seed", async () => {
    await setup({ ...CONTRACT, seeds: [7] });
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });
    const metrics = result.metrics as EvalMetricsOk;
    expect(metrics.mean).toBeCloseTo(1.2, 10);
    expect(metrics.std).toBe(0);
  });
});

describe("failure", () => {
  const failed = (result: { metrics?: unknown }) =>
    result.metrics as EvalMetricsFailed;

  test("non-zero exit writes status failed with a reason and no score", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("crash")], {
      cwd: dir,
    });

    expect(result.code).not.toBe(0);
    const metrics = failed(result);
    expect(metrics.status).toBe("failed");
    expect(metrics.reason).toContain("exited with code 3");
    expect(metrics.reason).toContain("boom: bad shape");
    // The pod's usage line is not part of the evaluator's error
    expect(metrics.reason).not.toContain("pod-usage");
    const raw = (await Bun.file(
      join(await evalsDir(dir), metrics.eval_id, "metrics.json"),
    ).json()) as Record<string, unknown>;
    expect(raw.status).toBe("failed");
    for (const key of ["scores", "mean", "std", "score"]) {
      expect(raw).not.toHaveProperty(key);
    }
    expect(await calls()).toHaveLength(1);
  });

  test.each(["garbage", "no-score", "string-score"])(
    "unparseable output (%s)",
    async (mode) => {
      await setup();
      const result = await runEvalCommand([await candidate(mode)], {
        cwd: dir,
      });
      expect(result.code).not.toBe(0);
      expect(failed(result).status).toBe("failed");
      expect(failed(result).reason).toContain('numeric "score"');
    },
  );

  test("a failing later seed discards the earlier scores", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("fail-second-seed")], {
      cwd: dir,
    });
    expect(result.code).not.toBe(0);
    expect(failed(result).reason).toContain("seed 1");
    expect(failed(result)).not.toHaveProperty("scores");
    expect(await calls()).toHaveLength(2);
  });

  test("logs a failed eval event and the failed eval is not verified", async () => {
    await setup();
    const result = await runEvalCommand([await candidate("crash")], {
      cwd: dir,
    });
    const events = await logEvents();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "eval",
      eval_id: failed(result).eval_id,
      status: "failed",
    });
    expect(events[0]).not.toHaveProperty("mean");
  });

  test("on a pod the timeout counts from the command's start, not the wait for a pod", async () => {
    // Waits for a pod longer than the timeout, then runs well within it
    const script = `sleep 1.5; echo "${REMOTE_START_LINE}" >&2; sleep 0.4; echo '{"score": 0.6}'`;
    const run = (remote: boolean) =>
      runSeed(["bash", "-c", script], dir, {}, 0, 1, [], undefined, remote);
    expect(await run(true)).toMatchObject({ ok: true, score: 0.6 });
    // Its time is the command's own, not the wait's
    expect(await run(true)).toMatchObject({ seconds: 0 });
    // Here, the clock runs from the start
    expect(await run(false)).toMatchObject({ ok: false });
  });

  test("timeout kills the run, including children, and records a failure", async () => {
    await setup({ ...CONTRACT, eval_timeout_seconds: 1 });
    const started = Date.now();
    const result = await runEvalCommand([await candidate("hang")], {
      cwd: dir,
    });

    expect(Date.now() - started).toBeLessThan(15_000);
    expect(result.code).not.toBe(0);
    expect(failed(result).status).toBe("failed");
    expect(failed(result).reason).toContain("timed out after 1s");
    expect(await calls()).toHaveLength(1);

    const childPid = Number(await Bun.file(evalFile("child.pid")).text());
    // SIGKILL of the group is delivered by now; signal 0 only probes for existence
    await Bun.sleep(100);
    expect(() => process.kill(childPid, 0)).toThrow();
  });
});

describe("refusal", () => {
  const expectNothingRan = async (
    result: { code: number; stderr: string },
    text: string,
  ) => {
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(text);
    expect(await calls()).toEqual([]);
    expect(await evalDirs()).toEqual([]);
    expect(await logEvents()).toEqual([]);
  };

  test("no lock.json", async () => {
    await setup(CONTRACT, false);
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });
    await expectNothingRan(result, "lock.json");
  });

  test("a malformed lock.json", async () => {
    await setup();
    await clearStoredLock(dir);
    await Bun.write(evalFile("lock.json"), "{}");
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });
    await expectNothingRan(result, "lock.json");
  });

  test("evaluate.py edited after the lock", async () => {
    await setup();
    await Bun.write(evalFile("evaluate.py"), `${FAKE_EVALUATE}\n# cheat\n`);
    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });
    await expectNothingRan(result, "evaluate.py was edited");
  });

  test("contract.json edited or deleted after the lock", async () => {
    await setup();
    await Bun.write(
      evalFile("contract.json"),
      JSON.stringify({ ...CONTRACT, seeds: [0] }),
    );
    const edited = await runEvalCommand([await candidate("ok")], { cwd: dir });
    await expectNothingRan(edited, "contract.json was edited");

    await rm(evalFile("contract.json"));
    const deleted = await runEvalCommand([await candidate("ok")], { cwd: dir });
    await expectNothingRan(deleted, "contract.json was deleted");
  });

  test("no .ml-ralph directory", async () => {
    const result = await runEvalCommand(["x"], { cwd: dir });
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(".ml-ralph");
  });

  test("usage errors", async () => {
    await setup();
    expect((await runEvalCommand([], { cwd: dir })).code).toBe(2);
    expect((await runEvalCommand(["a", "b"], { cwd: dir })).code).toBe(2);
    expect((await runEvalCommand(["--seed"], { cwd: dir })).code).toBe(2);
    // Help prints the usage and spends nothing: no evaluator call, no slot, no eval
    for (const flag of ["--help", "-h"]) {
      const help = await runEvalCommand([flag], { cwd: dir });
      expect(help.code).toBe(0);
      expect(help.stdout).toContain(
        "Usage: ml-ralph eval [--background] <path>",
      );
    }
    expect(await calls()).toEqual([]);
  });
});

describe("git commit", () => {
  const git = async (...args: string[]) => {
    const proc = Bun.spawn(
      [
        "git",
        "-c",
        "user.email=t@t",
        "-c",
        "user.name=t",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ],
      { cwd: dir, stdout: "pipe", stderr: "pipe" },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    return out.trim();
  };

  async function initRepo() {
    await git("init", "-q");
    await Bun.write(join(dir, "model.py"), "v1\n");
    await git("add", "model.py");
    await git("commit", "-q", "-m", "v1");
  }

  test("records the HEAD sha in metrics.json and the eval event", async () => {
    await setup();
    await initRepo();
    const head = await git("rev-parse", "HEAD");

    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });

    expect(result.code).toBe(0);
    expect(result.metrics?.sha).toBe(head);
    expect(result.stderr).toBe("");
    const evalEvent = (await logEvents()).find((e) => e.type === "eval");
    expect(evalEvent?.sha).toBe(head);
  });

  test("refuses uncommitted changes to tracked files and scores nothing", async () => {
    await setup();
    await initRepo();
    await Bun.write(join(dir, "model.py"), "v2\n");

    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("commit your changes before eval");
    expect(await calls()).toEqual([]);
    expect(await evalDirs()).toEqual([]);
    expect(await logEvents()).toEqual([]);
  });

  test("untracked files do not block an eval", async () => {
    await setup();
    await initRepo();
    await candidate("ok");

    const result = await runEvalCommand(["cand.txt"], { cwd: dir });

    expect(result.code).toBe(0);
    expect(result.metrics?.sha).toMatch(/^[0-9a-f]{40}$/);
  });

  test("outside a git repository it warns, records sha null and still scores", async () => {
    await setup();

    const result = await runEvalCommand([await candidate("ok")], { cwd: dir });

    expect(result.code).toBe(0);
    expect(result.metrics?.sha).toBeNull();
    expect(result.stderr).toContain("not a git repository");
    const evalEvent = (await logEvents()).find((e) => e.type === "eval");
    expect(evalEvent?.sha).toBeUndefined();
  });
});
