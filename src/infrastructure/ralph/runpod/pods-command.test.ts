import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeRunId } from "../budget.ts";
import { writeGpuJob } from "../gpu-hours.ts";
import type { PodInfo, RunpodApi } from "./api.ts";
import { parseExecutor } from "./config.ts";
import {
  describePods,
  listPods,
  runPodsCommand,
  runSpend,
  stopIdlePods,
  stopPods,
} from "./pods-command.ts";
import { PodPool } from "./pool.ts";

const pod = (
  id: string,
  status: string,
  gpu: string | null = "A40",
): PodInfo => ({
  id,
  name: `ml-ralph-p-${id}`,
  status,
  costPerHr: 0.59,
  gpu,
  ssh: status === "RUNNING" ? { host: "h", port: 1 } : null,
});

describe("listPods", () => {
  test("shows each pod, what holds it, and the hourly total", async () => {
    const parsed = parseExecutor({ name: "p", executor: { type: "runpod" } });
    if (!parsed.ok || !parsed.config) throw new Error("bad config");
    const api: RunpodApi = {
      listPods: async () => [
        pod("a", "RUNNING"),
        pod("b", "RUNNING"),
        pod("c", "EXITED", null),
      ],
      createPod: async () => null,
      resumePod: async () => true,
      stopPod: async () => {
        // nothing to stop in this fake
      },
      terminatePod: async () => {
        // nothing to remove in this fake
      },
    };
    const dir = await mkdtemp(join(tmpdir(), "rp-list-"));
    const pool = new PodPool({
      api,
      config: parsed.config,
      file: join(dir, "pool.json"),
    });
    expect(await pool.acquire("t1", "k")).toMatchObject({ id: "a" });
    await pool.acquire("t2", "k");
    await pool.release("t2");
    const text = await listPods(pool, Date.now() + 5 * 60_000);
    const lines = text.trim().split("\n");
    expect(lines[0]).toContain("running a command since");
    expect(lines[1]).toMatch(/^b {2}RUNNING .*idle 5 min$/);
    expect(lines[2]).toMatch(/^c {2}EXITED +- +\$0\.59\/h$/);
    expect(lines[3]).toBe("Running now: $1.18/h");
  });
});

describe("runPodsCommand", () => {
  test("help, a bad argument, no project, a project without the executor", async () => {
    expect((await runPodsCommand(["--help"])).stdout).toContain(
      "Usage: ml-ralph pods",
    );
    expect((await runPodsCommand(["bogus"])).stderr).toContain(
      "unknown argument bogus",
    );
    const empty = await mkdtemp(join(tmpdir(), "rp-none-"));
    expect((await runPodsCommand([], empty)).stderr).toContain("No .ml-ralph/");
    await mkdir(join(empty, ".ml-ralph"));
    const local = await runPodsCommand(["list", "--project", empty]);
    expect(local.code).toBe(1);
    expect(local.stderr).toContain("does not use the RunPod executor");
  });

  test("runSpend: the run's pod GPU-hours and cost, nothing outside a run", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-spend-"));
    expect(await runSpend(dir)).toBe("");
    await writeRunId(dir, "r1");
    const now = Date.now();
    await writeGpuJob(dir, {
      job_id: "rx-1",
      run_id: "r1",
      gpus: 1,
      pid: 1,
      started_at: now - 2 * 3_600_000,
      last_seen: now,
      ended_at: now,
      usd_per_hr: 0.5,
    });
    expect(await runSpend(dir)).toBe(
      "This run: 2.00 GPU-hours, $1.00 on pods\n",
    );
  });

  test("stopIdlePods never throws and stops nothing for a local project", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-idle-"));
    expect(await stopIdlePods(dir)).toEqual([]);
  });
});

test("describePods and stopPods report a project without the executor as an error", async () => {
  const dir = await mkdtemp(join(tmpdir(), "rp-ops-"));
  const d = await describePods(dir);
  const s = await stopPods(dir);
  expect(d.ok || s.ok).toBe(false);
  if (!d.ok) expect(d.error).toContain("does not use the RunPod executor");
});
