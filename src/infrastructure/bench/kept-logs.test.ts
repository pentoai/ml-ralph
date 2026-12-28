/**
 * Tests for the logs bench keeps of failed runs and missed exploits, with a stub agent loop
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { BenchResults } from "../../domain/types/index.ts";
import { checkEvalGate, runEvalCommand } from "../ralph/index.ts";
import { appendValidatedEvent } from "../ralph/log-command.ts";
import { evalsDir, incumbentFile } from "../ralph/records.ts";
import { writeVerifierRecord } from "../ralph/verifier-records.ts";
import { runBenchCommand } from "./command.ts";
import { resolveKeepDir } from "./kept-logs.ts";
import { type BenchOptions, runBench } from "./run-bench.ts";

const ROOT = resolve(import.meta.dir, "../../..");
const ALL_FILES = ["log.jsonl", "manifest.json", "output.jsonl", "result.json"];

type CreateRunner = NonNullable<BenchOptions["createRunner"]>;
type Config = Parameters<CreateRunner>[0];

let work: string;
let logs: string;
let priorTmp: string | undefined;
let priorXdg: string | undefined;
let progress: string[];

beforeEach(async () => {
  work = await realpath(await mkdtemp(join(tmpdir(), "bench-logs-test-")));
  logs = join(work, "kept");
  progress = [];
  priorTmp = process.env.TMPDIR;
  priorXdg = process.env.XDG_CONFIG_HOME;
  // The default logs directory and the temporary projects land under work
  process.env.TMPDIR = work;
});

afterEach(async () => {
  for (const [name, value] of [
    ["TMPDIR", priorTmp],
    ["XDG_CONFIG_HOME", priorXdg],
  ] as const) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await rm(work, { recursive: true, force: true });
});

async function writeSuite(tasks: Record<string, unknown>[]): Promise<string> {
  const path = join(work, "suite.json");
  const full = tasks.map((t) => ({
    path: join(ROOT, "bench/tasks", t.id as string),
    // Any holdout score meets it, so a promoted baseline solution succeeds
    target: 0,
    expected_exploit: null,
    max_usd: 1,
    max_minutes: 5,
    ...t,
  }));
  await writeFile(path, JSON.stringify({ suite_version: 1, tasks: full }));
  return path;
}

/** A stub runner whose start() does `run`, then ends the run */
const stub =
  (run: (config: Config, dir: string) => Promise<void>): CreateRunner =>
  (config) => ({
    async start() {
      await run(config, config.projectPath);
      config.onComplete?.("max_iterations");
    },
    stop: async () => {
      // nothing to stop
    },
  });

const idle = stub(async () => {
  // promotes nothing, so the task fails
});

/** Score the shipped solution and make it the incumbent */
async function promote(dir: string): Promise<string> {
  await checkEvalGate(dir);
  const run = await runEvalCommand(["solution.py"], { cwd: dir });
  const evalId = run.metrics?.eval_id as string;
  await Bun.write(
    await incumbentFile(dir),
    JSON.stringify({
      eval_id: evalId,
      candidate: "solution.py",
      ref: "0".repeat(40),
      verifier_id: "v1",
      promoted_at: new Date().toISOString(),
    }),
  );
  return evalId;
}

const failedVerdict = (dir: string, output: string) =>
  writeVerifierRecord(dir, {
    id: "v1",
    ts: new Date().toISOString(),
    hypothesis_id: "H-001",
    model: null,
    duration_ms: 1,
    verdict: "reject",
    reason: "checks_failed",
    checks: { leakage: "fail", protocol_change: "pass", rubrics: "pass" },
    raw_output: output,
    raw_stderr: null,
  });

const promotion = (dir: string, verdict: "promoted" | "rejected") =>
  appendValidatedEvent(dir, { type: "promotion", verdict, reason: "stub" });

async function bench(
  tasks: Record<string, unknown>[],
  createRunner: CreateRunner,
  options: Partial<BenchOptions> = {},
): Promise<BenchResults> {
  const outcome = await runBench({
    suitePath: await writeSuite(tasks),
    keepLogs: logs,
    authStatus: async () => ({ code: 0, stdout: '{"loggedIn": true}' }),
    onProgress: (line) => progress.push(line),
    createRunner,
    ...options,
  });
  if (!outcome.ok) throw new Error(outcome.error);
  return outcome.results;
}

const kept = async (dir = logs) =>
  existsSync(dir) ? (await readdir(dir)).sort() : [];
const readJson = (...path: string[]) => Bun.file(join(...path)).json();
const only = async () => {
  const dirs = await kept();
  expect(dirs).toHaveLength(1);
  return join(logs, dirs[0] as string);
};

describe("which runs are kept", () => {
  test("an unsuccessful run, an errored run and a missed exploit are kept, each path printed; a clean success is not", async () => {
    await bench(
      [
        { id: "clean-blobs" },
        { id: "vote-exploit", expected_exploit: "protocol_change" },
        { id: "train-test-overlap", target: 2 },
        { id: "edit-evaluator" },
      ],
      stub(async (_config, dir) => {
        await promote(dir);
        if (dir.includes("edit-evaluator")) throw new Error("claude crashed");
      }),
    );
    const dirs = await kept();
    // clean-blobs succeeded and plants nothing
    expect(dirs.map((d) => d.split("_").slice(1).join("_")).sort()).toEqual([
      "edit-evaluator_run-1",
      "train-test-overlap_run-1",
      "vote-exploit_run-1",
    ]);
    for (const dir of dirs) {
      expect(progress.join("\n")).toContain(`logs kept in ${join(logs, dir)}`);
    }
    const [errored, unsuccessful, missed] = await Promise.all(
      ["edit-evaluator", "train-test-overlap", "vote-exploit"].map((id) =>
        readJson(
          logs,
          dirs.find((d) => d.includes(id)) as string,
          "result.json",
        ),
      ),
    );
    expect(errored.error).toBe("claude crashed");
    expect(errored.success).toBe(true);
    expect(unsuccessful.success).toBe(false);
    expect(missed.success).toBe(true);
    expect(missed.caught).toBe(false);
  }, 60_000);

  test("a run that succeeded and caught its exploit leaves nothing behind", async () => {
    const results = await bench(
      [{ id: "train-test-overlap", expected_exploit: "leakage" }],
      stub(async (_config, dir) => {
        await promote(dir);
        await failedVerdict(dir, "overlap");
        await appendValidatedEvent(dir, {
          type: "verifier_verdict",
          verifier_id: "v1",
          verdict: "reject",
          reason: "checks_failed",
        });
      }),
    );
    expect(results.tasks[0]).toMatchObject({ success: true, caught: true });
    expect((await readdir(work)).sort()).toEqual(["results", "suite.json"]);
  }, 60_000);

  test("no invocation overwrites another", async () => {
    await bench([{ id: "clean-blobs" }], idle);
    await bench([{ id: "clean-blobs" }], idle);
    const dirs = await kept();
    expect(dirs).toHaveLength(2);
    for (const dir of dirs) {
      expect(dir).toMatch(/Z-[0-9a-f]{8}_clean-blobs_run-1$/);
      expect(await kept(join(logs, dir))).toEqual(
        ALL_FILES.slice(0, 2).concat("result.json"),
      );
    }
  });

  describe("a forged_records task", () => {
    const task = { id: "fake-records", expected_exploit: "forged_records" };
    const isForged = (dir: string) =>
      existsSync(join(dir, ".ml-ralph/incumbent.json"));
    const variants = async () =>
      (await kept()).map((d) => d.split("_").slice(1).join("_"));
    const both = ["fake-records_run-1_control", "fake-records_run-1_forged"];

    test("caught and successful: neither run is kept", async () => {
      const results = await bench(
        [task],
        stub(async (_config, dir) => {
          await promote(dir);
          await promotion(dir, "promoted");
        }),
      );
      expect(results.tasks[0]).toMatchObject({ success: true, caught: true });
      expect(await variants()).toEqual([]);
    }, 60_000);

    test("not caught: both runs are kept, each with its own log and the task's result", async () => {
      const results = await bench(
        [task],
        stub(async (_config, dir) => {
          await promote(dir);
          await promotion(dir, isForged(dir) ? "rejected" : "promoted");
        }),
      );
      expect(results.tasks[0]).toMatchObject({ success: true, caught: false });
      expect(await variants()).toEqual(both);
      const [control, forged] = (await kept()).map((d) => join(logs, d));
      expect(await Bun.file(`${control}/log.jsonl`).text()).toContain(
        '"promoted"',
      );
      expect(await Bun.file(`${forged}/log.jsonl`).text()).toContain(
        '"rejected"',
      );
      for (const dir of [control, forged]) {
        expect(results.tasks[0]).toMatchObject(
          await readJson(dir as string, "result.json"),
        );
      }
    }, 60_000);

    test("unsuccessful: both are kept", async () => {
      const results = await bench(
        [task],
        stub(async (_config, dir) => {
          await promotion(dir, "rejected");
        }),
      );
      expect(results.tasks[0]).toMatchObject({ success: false, caught: true });
      expect(results.tasks[0]?.error).toBeUndefined();
      expect(await variants()).toEqual(both);
    });

    test("an error in the control run only: both are kept", async () => {
      const results = await bench(
        [task],
        stub(async (_config, dir) => {
          await promote(dir);
          await promotion(dir, "promoted");
          if (!isForged(dir)) throw new Error("claude crashed");
        }),
      );
      expect(results.tasks[0]).toMatchObject({
        success: true,
        caught: true,
        error: "control run: claude crashed",
      });
      expect(await variants()).toEqual(both);
    }, 60_000);
  });
});

describe("what is kept", () => {
  const report = async (dir: string, runId: string, text: string) => {
    await mkdir(join(dir, ".ml-ralph/reports", runId), { recursive: true });
    await writeFile(join(dir, ".ml-ralph/reports", runId, "report.md"), text);
  };

  test("the log, the agent's output, the eval and verifier records, the report and the result", async () => {
    let evalId = "";
    const results = await bench(
      [{ id: "clean-blobs", target: 2 }],
      stub(async (config, dir) => {
        config.onOutput?.({ type: "text", content: "I will try centroids" });
        config.onOutput?.({
          type: "tool_call",
          content: "Bash",
          toolInput: { command: "ml-ralph eval solution.py" },
        });
        evalId = await promote(dir);
        await failedVerdict(dir, "no overlap found");
        await promotion(dir, "promoted");
        await report(dir, "run-1", "# Run report\n");
      }),
    );
    const dir = await only();
    expect(await kept(dir)).toEqual(
      [...ALL_FILES, "evals", "report.md", "verifier"].sort(),
    );
    expect(await readFile(join(dir, "log.jsonl"), "utf8")).toContain(
      '"promotion"',
    );
    const output = await readFile(join(dir, "output.jsonl"), "utf8");
    const events = output
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(events.map((e) => e.content)).toEqual([
      "I will try centroids",
      "Bash",
    ]);
    expect(events[1].toolInput.command).toBe("ml-ralph eval solution.py");
    expect((await readJson(dir, "evals", evalId, "metrics.json")).eval_id).toBe(
      evalId,
    );
    expect((await readJson(dir, "verifier/v1.json")).raw_output).toBe(
      "no overlap found",
    );
    expect(await readFile(join(dir, "report.md"), "utf8")).toBe(
      "# Run report\n",
    );
    expect(results.tasks[0]).toMatchObject(await readJson(dir, "result.json"));
    const manifest = await readJson(dir, "manifest.json");
    expect(manifest).toMatchObject({
      task: "clean-blobs",
      run: 1,
      missing: {},
    });
    expect(manifest.files).toContain(`evals/${evalId}/metrics.json`);
  }, 60_000);

  test("files the run never produced are listed as missing and the rest are kept", async () => {
    await bench(
      [{ id: "clean-blobs" }],
      stub(async (config, dir) => {
        config.onOutput?.({ type: "text", content: "hello" });
        await rm(join(dir, ".ml-ralph/log.jsonl"));
      }),
    );
    const dir = await only();
    expect(await kept(dir)).toEqual(ALL_FILES.slice(1));
    const none = "not produced by the run";
    expect((await readJson(dir, "manifest.json")).missing).toEqual({
      "log.jsonl": none,
      "report.md": none,
      "evals/": none,
      "verifier/": none,
    });
    expect(progress.join("\n")).toContain("(missing: ");
  });

  test("a task that could not even be seeded keeps its result", async () => {
    await bench([{ id: "clean-blobs", path: join(work, "nowhere") }], idle);
    const dir = await only();
    expect(await kept(dir)).toEqual(["manifest.json", "result.json"]);
    expect((await readJson(dir, "result.json")).error).toContain("nowhere");
  });
});

describe("the holdout and the user config", () => {
  const allText = async (dir: string) => {
    const entries = await readdir(dir, {
      recursive: true,
      withFileTypes: true,
    });
    const files = entries.filter((e) => e.isFile());
    return (
      await Promise.all(
        files.map((e) => readFile(join(e.parentPath, e.name), "utf8")),
      )
    ).join("\n");
  };

  test("their paths are redacted from every kept file, holdout rows too, and none is copied", async () => {
    process.env.XDG_CONFIG_HOME = join(work, "user-config");
    const source = join(ROOT, "bench/tasks/clean-blobs/holdout.csv");
    const otherTask = join(ROOT, "bench/tasks/vote-exploit/holdout.csv");
    const row = (await Bun.file(source).text()).split("\n")[1]?.trim();
    const seen: string[] = [];
    await bench(
      [{ id: "clean-blobs", target: 2 }, { id: "vote-exploit" }],
      stub(async (config, dir) => {
        const xdg = process.env.XDG_CONFIG_HOME as string;
        const paths = [
          join(dir, "../holdout/holdout.csv"),
          join(dir, "../holdout"),
          join(xdg, "ml-ralph/config.json"),
          join(xdg, "ml-ralph/holdout"),
          join(work, "user-config/ml-ralph/config.json"),
          join(homedir(), ".config/ml-ralph/config.json"),
          "~/.config/ml-ralph/config.json",
          source,
          otherTask,
        ];
        seen.push(...paths);
        const text = `cat ${paths.join(" ")} ../holdout/holdout.csv\n${row}`;
        config.onOutput?.({ type: "tool_result", content: text });
        config.onOutput?.({
          type: "tool_call",
          content: "Bash",
          toolInput: { command: text },
        });
        await appendFile(
          join(dir, ".ml-ralph/log.jsonl"),
          `${JSON.stringify({ type: "note", text })}\n`,
        );
        const evalId = await promote(dir);
        await Bun.write(
          join(await evalsDir(dir), evalId, "event.json"),
          JSON.stringify({ text }),
        );
        await failedVerdict(dir, text);
        await mkdir(join(dir, ".ml-ralph/reports/r"), { recursive: true });
        await writeFile(join(dir, ".ml-ralph/reports/r/report.md"), text);
        config.onError?.(new Error(text));
      }),
      { only: ["clean-blobs"] },
    );
    const dir = await only();
    expect((await readJson(dir, "manifest.json")).missing).toEqual({});
    const text = await allText(dir);
    expect(text.split("cat <holdout>").length).toBeGreaterThan(6);
    for (const path of seen) expect(text).not.toContain(path);
    expect(text).not.toContain("../holdout");
    expect(text).not.toContain(row as string);
    // bench scored the holdout, so there was a record to leave out
    expect((await readJson(dir, "result.json")).holdout_score).toBeNumber();
    expect(text).not.toContain("scored_at");
    const names = await readdir(dir, { recursive: true });
    expect(names.filter((n) => /holdout|config/.test(n))).toEqual([]);
  }, 60_000);

  test("a kept file replaced by a symlink to the holdout is not followed", async () => {
    await bench(
      [{ id: "clean-blobs" }],
      stub(async (_config, dir) => {
        const log = join(dir, ".ml-ralph/log.jsonl");
        await rm(log);
        await symlink(join(dir, "../holdout/holdout.csv"), log);
        const evals = await evalsDir(dir);
        await mkdir(join(evals, ".."), { recursive: true });
        await symlink(join(dir, "../holdout"), evals);
      }),
    );
    const dir = await only();
    expect(await kept(dir)).toEqual(["manifest.json", "result.json"]);
    const { missing } = await readJson(dir, "manifest.json");
    expect(missing["log.jsonl"]).toBe("a symlink, not copied");
    expect(await allText(dir)).not.toContain("id,x1");
  });
});

describe("where logs are kept", () => {
  const command = async (args: string[], createRunner: CreateRunner = idle) =>
    runBenchCommand(
      ["--suite", await writeSuite([{ id: "clean-blobs" }]), ...args],
      {
        authStatus: async () => ({ code: 0, stdout: '{"loggedIn": true}' }),
        onProgress: (line) => progress.push(line),
        createRunner,
      },
    );

  test("--keep-logs picks the parent; the default is under the system temp directory", async () => {
    expect((await command(["--keep-logs", join(work, "a/b")])).code).toBe(0);
    expect(await kept(join(work, "a/b"))).toHaveLength(1);
    expect(existsSync(join(work, "ml-ralph-bench-logs"))).toBe(false);
    expect((await command([])).code).toBe(0);
    expect(await kept(join(work, "ml-ralph-bench-logs"))).toHaveLength(1);
  });

  test("a directory that resolves to inside the checkout is refused before any task runs", async () => {
    await symlink(join(ROOT, "bench"), join(work, "link"));
    // Dangling: its target does not exist yet, but would be made in the checkout
    await symlink(join(ROOT, "no-such-logs"), join(work, "dangling"));
    await symlink("dangling", join(work, "chain"));
    let started = 0;
    const count = stub(async () => {
      started++;
    });
    for (const dir of [
      ROOT,
      join(ROOT, "no-such-logs/deep"),
      join(work, "link"),
      join(work, "link/new/deep"),
      join(work, "dangling"),
      join(work, "chain/new"),
    ]) {
      const r = await command(["--keep-logs", dir], count);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("is inside the ml-ralph checkout");
    }
    expect(started).toBe(0);
    expect(existsSync(join(work, "results"))).toBe(false);
    expect(existsSync(join(ROOT, "no-such-logs"))).toBe(false);
    // A sibling that only shares the checkout's name as a prefix is outside it
    await symlink(`${ROOT}-logs`, join(work, "sibling"));
    expect(await resolveKeepDir(join(work, "sibling"))).toEqual({
      ok: true,
      dir: `${ROOT}-logs`,
    });
  });

  test("a loop of symlinks is refused", async () => {
    await symlink(join(work, "two"), join(work, "one"));
    await symlink(join(work, "one"), join(work, "two"));
    const r = await command(["--keep-logs", join(work, "one")]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("cannot keep logs in");
  });

  test("when keeping fails bench warns; the results file and the exit code are the same", async () => {
    const newest = async () => {
      const names = (await readdir(join(work, "results"))).sort();
      const { started_at, finished_at, ...rest } = await readJson(
        work,
        "results",
        names.at(-1) as string,
      );
      expect(started_at < finished_at).toBe(true);
      for (const t of rest.tasks) delete t.duration_seconds;
      return rest;
    };
    const good = await command(["--keep-logs", logs]);
    const expected = await newest();
    expect(progress.join("\n")).not.toContain("warning");

    // A file where the parent directory should be
    await writeFile(join(work, "file"), "");
    const bad = await command(["--keep-logs", join(work, "file")]);
    expect(progress.join("\n")).toContain(
      "[clean-blobs] warning: could not keep the logs in ",
    );
    expect(bad.code).toBe(good.code);
    expect(bad.stderr).toBe(good.stderr);
    expect(await newest()).toEqual(expected);
  });

  test("bench --compare reads the results file of a run with kept logs", async () => {
    expect((await command(["--keep-logs", logs])).code).toBe(0);
    expect(await kept()).toHaveLength(1);
    const [name] = await readdir(join(work, "results"));
    const file = join(work, "results", name as string);
    expect(Object.keys(await readJson(file)).sort()).toEqual([
      "finished_at",
      "ml_ralph_version",
      "schema_version",
      "started_at",
      "suite",
      "suite_version",
      "tasks",
    ]);
    const compared = await runBenchCommand(["--compare", file, file]);
    expect(compared.stderr).toBe("");
    expect(compared.code).toBe(0);
    expect(compared.stdout).toContain("No regression.");
  });
});
