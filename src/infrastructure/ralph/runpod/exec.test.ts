import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { GpuJobRecord } from "../gpu-hours.ts";
import type { PodInfo, RunpodApi } from "./api.ts";
import { parseExecutor, type RunpodConfig } from "./config.ts";
import {
  killRemote,
  parseRemoteArgs,
  type RemoteRequest,
  runRemote,
  runRemoteExecCommand,
} from "./exec.ts";
import { doneMarker } from "./marker.ts";
import { PodPool } from "./pool.ts";
import type { ProcResult, RunProc } from "./ssh.ts";

const POD: PodInfo = {
  id: "p1",
  name: "ml-ralph-p-1",
  status: "RUNNING",
  costPerHr: 0.5,
  gpu: "A40",
  ssh: { host: "9.9.9.9", port: 2222 },
};

async function setup(over: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "rp-exec-"));
  const key = join(dir, "id");
  await writeFile(`${key}.pub`, "ssh-ed25519 AAAA test\n");
  const parsed = parseExecutor({
    name: "p",
    executor: { type: "runpod", ssh_key: key, ...over },
  });
  if (!parsed.ok || !parsed.config) throw new Error("bad config");
  const config: RunpodConfig = parsed.config;
  const pods = [{ ...POD }];
  const api: RunpodApi = {
    listPods: async () => pods,
    createPod: async () => null,
    resumePod: async () => true,
    stopPod: async () => {
      // the fake account keeps the pod
    },
    terminatePod: async () => {
      // the fake account keeps the pod
    },
  };
  const pool = new PodPool({
    api,
    config,
    file: join(dir, "pool.json"),
    sleep: async () => {
      // no waiting in tests
    },
  });
  return { dir, config, api, pool };
}

/** A RunProc that records every call and answers by the first matching rule */
function fakeRun(rules: [RegExp, Partial<ProcResult>][] = []) {
  const calls: { argv: string[]; input?: string; inherit?: boolean }[] = [];
  const run: RunProc = async (argv, options = {}) => {
    calls.push({ argv, ...options });
    const line = argv.join(" ");
    const rule = rules.find(([re]) => re.test(line));
    return { code: 0, stdout: "", stderr: "", ...rule?.[1] };
  };
  const lines = () => calls.map((c) => c.argv.join(" "));
  return { run, calls, lines };
}

const request = (over: Partial<RemoteRequest> = {}): RemoteRequest => ({
  projectPath: "/proj",
  kind: "eval",
  cwd: "/proj/.ml-ralph/worktrees/w1",
  token: "rx-1",
  mounts: ["/tmp/ml-ralph-eval-x"],
  env: { ML_RALPH_EVAL_DIR: "/proj/.ml-ralph/eval" },
  argv: ["python", "/tmp/ml-ralph-eval-x/evaluate.py", "--seed", "0"],
  ...over,
});

describe("runRemote", () => {
  test("installs the requirements of the code being run: the worktree's, not the project's", async () => {
    const s = await setup();
    const f = fakeRun();
    await runRemote(request(), {
      ...s,
      run: f.run,
      log: () => undefined,
      isDirectory: async () => true,
      hasFile: async (path) =>
        path === "/proj/.ml-ralph/worktrees/w1/requirements.txt" ||
        path === "/proj/requirements.txt",
    });
    expect(
      f
        .lines()
        .some((l) =>
          l.includes("'ml-ralph-setup' '/proj/.ml-ralph/worktrees/w1' ''"),
        ),
    ).toBe(true);
  });

  test("the lease is counted in the GPU ledger at the pod's price until the command ends", async () => {
    const s = await setup();
    const records: GpuJobRecord[] = [];
    let clock = 1_000;
    const f = fakeRun([[/ml-ralph-run/, { code: 0 }]]);
    await runRemote(request({ projectPath: s.dir }), {
      ...s,
      run: async (argv, o) => {
        clock += 3_600_000; // every step takes an hour
        return f.run(argv, o);
      },
      log: () => undefined,
      isDirectory: async () => true,
      ledger: async (r) => {
        records.push({ ...r });
      },
      now: () => clock,
    });
    expect(records[0]).toMatchObject({
      job_id: "rx-1",
      run_id: "",
      gpus: 1,
      started_at: 1_000,
      usd_per_hr: 0.5,
      kind: "eval",
    });
    expect(records[0]?.ended_at).toBeUndefined();
    const last = records.at(-1);
    // Ends with the last step, the clean-up after the command
    expect(last?.ended_at).toBe(clock);
    expect(clock).toBeGreaterThan(1_000 + 3_600_000);
  });

  test("an eval: bootstrap, mirror, setup, run with the output passed through, clean up, free the pod", async () => {
    const s = await setup();
    const f = fakeRun([[/ml-ralph-run/, { code: 0 }]]);
    const code = await runRemote(request(), {
      ...s,
      run: f.run,
      log: () => undefined,
      isDirectory: async () => true,
    });
    expect(code).toBe(0);
    const lines = f.lines();
    expect(lines[0]).toEndWith("root@9.9.9.9 bash -s");
    expect(f.calls[0]?.input).toContain("ml-ralph-watchdog 10");
    expect(lines[1]).toStartWith("rsync -a --no-owner --no-group --delete");
    expect(lines[1]).toContain("--exclude=/.ml-ralph/evals");
    expect(lines[1]).toEndWith("/proj/ root@9.9.9.9:/proj/");
    expect(lines[2]).toContain(
      "mkdir -p \"$(dirname '/tmp/ml-ralph-eval-x')\"",
    );
    expect(lines[3]).toEndWith(
      "/tmp/ml-ralph-eval-x/ root@9.9.9.9:/tmp/ml-ralph-eval-x/",
    );
    // No requirements.txt in the worktree (the fake filesystem has none): the project's
    expect(lines[4]).toContain("'ml-ralph-setup' '/proj' '' 1>&2");
    expect(lines[5]).toContain(
      "'ml-ralph-run' 'rx-1' '/proj/.ml-ralph/worktrees/w1' 'ML_RALPH_EVAL_DIR=/proj/.ml-ralph/eval' '--' 'python'",
    );
    expect(f.calls[5]?.inherit).toBe(true);
    expect(lines[6]).toContain("rm -rf '/tmp/ml-ralph-eval-x'");
    expect(lines).toHaveLength(7);
    expect(await s.pool.holder("rx-1")).toBeNull();
  });

  test("a job: its exit code is returned and its files come back", async () => {
    const s = await setup({ setup: "uv sync" });
    const logged: string[] = [];
    const f = fakeRun([
      [/ml-ralph-run/, { code: 3 }],
      [/--update/, { code: 23, stderr: "partial" }],
    ]);
    const code = await runRemote(
      request({ kind: "job", cwd: "/proj", mounts: [] }),
      {
        ...s,
        run: f.run,
        log: (l) => logged.push(l),
        isDirectory: async () => true,
      },
    );
    expect(code).toBe(3);
    const lines = f.lines();
    expect(
      lines.some((l) => l.includes("'ml-ralph-setup' '/proj' 'uv sync'")),
    ).toBe(true);
    expect(lines.at(-1)).toContain("--update");
    expect(lines.at(-1)).toEndWith("root@9.9.9.9:/proj/ /proj/");
    expect(
      logged.some((l) => l.includes("copying the job's files back failed")),
    ).toBe(true);
  });

  test("a file mount and a cwd outside the project are copied too", async () => {
    const s = await setup();
    const f = fakeRun();
    await runRemote(
      request({ cwd: "/elsewhere", mounts: ["/sealed/holdout.csv"] }),
      {
        ...s,
        run: f.run,
        log: () => undefined,
        isDirectory: async (p) => p === "/elsewhere",
      },
    );
    const lines = f.lines();
    expect(
      lines.some((l) => l.endsWith("/elsewhere/ root@9.9.9.9:/elsewhere/")),
    ).toBe(true);
    expect(
      lines.some((l) =>
        l.endsWith("/sealed/holdout.csv root@9.9.9.9:/sealed/"),
      ),
    ).toBe(true);
  });

  test("a failed step is retried on another lease once, then reported", async () => {
    const s = await setup();
    const logged: string[] = [];
    const f = fakeRun([
      [/bash -s/, { code: 255, stderr: "Connection refused" }],
    ]);
    const code = await runRemote(request(), {
      ...s,
      run: f.run,
      log: (l) => logged.push(l),
      isDirectory: async () => true,
    });
    expect(code).toBe(1);
    expect(f.lines().filter((l) => l.endsWith("bash -s"))).toHaveLength(2);
    expect(logged.at(-1)).toContain(
      "bootstrap failed on the pod (exit 255): Connection refused",
    );
    expect(await s.pool.holder("rx-1")).toBeNull();
  });

  test("no public key: nothing is leased", async () => {
    const s = await setup();
    await rm(`${s.config.ssh_key}.pub`);
    const logged: string[] = [];
    const f = fakeRun();
    expect(
      await runRemote(request(), {
        ...s,
        run: f.run,
        log: (l) => logged.push(l),
      }),
    ).toBe(1);
    expect(f.calls).toHaveLength(0);
    expect(logged[0]).toContain("no public key");
  });
});

describe("killRemote", () => {
  test("kills the token's command on its pod and frees the pod; an unknown token does nothing", async () => {
    const s = await setup();
    await s.pool.acquire("rx-9", "k", { pid: process.pid });
    const f = fakeRun();
    await killRemote("rx-9", { ...s, run: f.run });
    expect(f.lines()[0]).toContain("/tmp/ml-ralph-exec/'rx-9'.pid");
    expect(await s.pool.holder("rx-9")).toBeNull();
    await killRemote("rx-9", { ...s, run: f.run });
    expect(f.calls).toHaveLength(1);
  });
});

describe("parseRemoteArgs", () => {
  test("a full request", () => {
    expect(
      parseRemoteArgs([
        "--project",
        "/p",
        "--kind",
        "holdout",
        "--cwd",
        "/p",
        "--token",
        "t",
        "--mount",
        "/a",
        "--mount",
        "/b",
        "--env",
        "A=1=2",
        "--",
        "python",
        "x.py",
      ]),
    ).toEqual({
      request: {
        projectPath: "/p",
        kind: "holdout",
        cwd: "/p",
        token: "t",
        mounts: ["/a", "/b"],
        env: { A: "1=2" },
        argv: ["python", "x.py"],
      },
    });
  });

  test("kill mode", () => {
    expect(parseRemoteArgs(["--kill", "t", "--project", "/p"])).toEqual({
      kill: "t",
      projectPath: "/p",
    });
  });

  test.each([
    [[]],
    [
      [
        "--project",
        "/p",
        "--kind",
        "gpu",
        "--cwd",
        "/p",
        "--token",
        "t",
        "--",
        "x",
      ],
    ],
    [
      [
        "--project",
        "/p",
        "--kind",
        "eval",
        "--cwd",
        "/p",
        "--token",
        "t",
        "--",
      ],
    ],
    [["--project", "/p", "--env", "NOEQUALS"]],
    [["--project"]],
    [["--bogus", "1"]],
  ])("refuses %j", (args) => {
    expect("error" in parseRemoteArgs(args)).toBe(true);
  });
});

describe("runRemoteExecCommand", () => {
  test("bad arguments exit 2; a project without the executor exits 1", async () => {
    expect(await runRemoteExecCommand([])).toBe(2);
    const dir = await mkdtemp(join(tmpdir(), "rp-cmd-"));
    await mkdir(join(dir, ".ml-ralph"));
    expect(await runRemoteExecCommand(["--kill", "t", "--project", dir])).toBe(
      1,
    );
  });

  test("without an API key the command fails before leasing and leaves its done marker", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-cmd-"));
    await Bun.write(
      join(dir, ".ml-ralph/config.json"),
      JSON.stringify({ name: "p", executor: { type: "runpod" } }),
    );
    const saved = process.env.RUNPOD_API_KEY;
    delete process.env.RUNPOD_API_KEY;
    try {
      const code = await runRemoteExecCommand([
        "--project",
        dir,
        "--kind",
        "eval",
        "--cwd",
        dir,
        "--token",
        "rx-nokey",
        "--",
        "true",
      ]);
      expect(code).toBe(1);
      expect(existsSync(doneMarker("rx-nokey"))).toBe(false);
    } finally {
      if (saved !== undefined) process.env.RUNPOD_API_KEY = saved;
    }
  });
});
