import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfigCount } from "./config-count.ts";
import {
  DEFAULT_MAX_IDLE_ITERATIONS,
  IdleStop,
  iterationWasIdle,
  readMaxIdleIterations,
} from "./idle.ts";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-idle-"));
  await mkdir(join(dir, ".ml-ralph"), { recursive: true });
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const writeConfig = (config: unknown) =>
  Bun.write(join(dir, ".ml-ralph/config.json"), JSON.stringify(config));
const writeLog = (events: object[]) =>
  Bun.write(
    join(dir, ".ml-ralph/log.jsonl"),
    events.map((e) => JSON.stringify(e)).join("\n"),
  );

describe("readConfigCount", () => {
  test("no config, or an unset key, gives the fallback", async () => {
    expect(await readConfigCount(dir, "k", 7)).toEqual({ ok: true, value: 7 });
    await writeConfig({ other: 1 });
    expect(await readConfigCount(dir, "k", 7)).toEqual({ ok: true, value: 7 });
  });

  test("a non-negative integer is read; anything else is an error naming the key", async () => {
    await writeConfig({ k: 0 });
    expect(await readConfigCount(dir, "k", 7)).toEqual({ ok: true, value: 0 });
    for (const bad of [-1, 1.5, "3"]) {
      await writeConfig({ k: bad });
      const result = await readConfigCount(dir, "k", 7);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("config.json: k must be");
    }
  });

  test("max_idle_iterations defaults to 3", async () => {
    expect(await readMaxIdleIterations(dir)).toEqual({
      ok: true,
      value: DEFAULT_MAX_IDLE_ITERATIONS,
    });
    expect(DEFAULT_MAX_IDLE_ITERATIONS).toBe(3);
  });
});

describe("iterationWasIdle", () => {
  const start = "2026-12-02T01:00:00.000Z";

  test("an eval logged since the iteration started means it was not idle", async () => {
    await writeLog([
      { type: "eval", eval_id: "e1", ts: "2026-12-02T01:05:00.000Z" },
    ]);
    expect(await iterationWasIdle(dir, start)).toBe(false);
  });

  test("only evals from before the iteration, or other events: idle", async () => {
    await writeLog([
      { type: "eval", eval_id: "e0", ts: "2026-12-02T00:55:00.000Z" },
      { type: "phase", phase: "EXECUTE", ts: "2026-12-02T01:01:00.000Z" },
    ]);
    expect(await iterationWasIdle(dir, start)).toBe(true);
  });

  test("a training job still running means the agent is working", async () => {
    await writeLog([]);
    await mkdir(join(dir, ".ml-ralph/runs"), { recursive: true });
    await Bun.write(
      join(dir, ".ml-ralph/runs/active.json"),
      JSON.stringify({ jobs: [{ id: "job-1" }] }),
    );
    expect(await iterationWasIdle(dir, start)).toBe(false);
  });
});

describe("IdleStop", () => {
  const at = (minute: number) =>
    `2026-12-02T01:${String(minute).padStart(2, "0")}:00.000Z`;
  /** Iteration n starts at minute n; `evals` lists the iterations that ran one */
  async function iteration(stop: IdleStop, evals: number[], n: number) {
    await writeLog(
      evals.map((i) => ({ type: "eval", eval_id: `e${i}`, ts: at(i) })),
    );
    return stop.check(dir, [at(n)], n, 10);
  }

  test("ends after `limit` idle iterations in a row; an eval resets the count", async () => {
    const stop = new IdleStop(3);
    expect(await iteration(stop, [], 1)).toBeNull();
    expect(await iteration(stop, [], 2)).toBeNull();
    expect(await iteration(stop, [3], 3)).toBeNull();
    expect(await iteration(stop, [3], 4)).toBeNull();
    expect(await iteration(stop, [3], 5)).toBeNull();
    expect(await iteration(stop, [3], 6)).toBe(3);
  });

  test("while idling, the next prompt says how many idle iterations are left", async () => {
    const stop = new IdleStop(3);
    expect(stop.note()).toBeNull();
    await iteration(stop, [], 1);
    expect(stop.note()).toContain(
      "WARNING: 1 iteration in a row ran no experiment",
    );
    await iteration(stop, [], 2);
    expect(stop.note()).toContain("After 1 more the run ends");
    // An eval clears it; a limit of 0 never warns
    await iteration(stop, [3], 3);
    expect(stop.note()).toBeNull();
    const off = new IdleStop(0);
    await iteration(off, [3], 9);
    expect(off.note()).toBeNull();
  });

  test("a hinted iteration resets the count", async () => {
    const stop = new IdleStop(2);
    expect(await iteration(stop, [], 1)).toBeNull();
    stop.hint();
    expect(await iteration(stop, [], 2)).toBeNull();
    expect(await iteration(stop, [], 3)).toBeNull();
    expect(await iteration(stop, [], 4)).toBe(2);
  });

  test("never on the last iteration, never with a limit of 0, never without a start time", async () => {
    await writeLog([]);
    const last = new IdleStop(1);
    expect(await last.check(dir, [at(1)], 10, 10)).toBeNull();
    expect(await last.check(dir, [at(2)], 2, 10)).toBe(2);
    const off = new IdleStop(0);
    for (let i = 1; i < 6; i++) {
      expect(await off.check(dir, [at(i)], i, 10)).toBeNull();
    }
    expect(await new IdleStop(1).check(dir, [], 1, 10)).toBeNull();
  });
});
