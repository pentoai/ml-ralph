import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BackgroundState } from "./background.ts";
import { ownTasks, readWakeCheckMs, type WakeDeps, Wakes } from "./wake.ts";

const T0 = Date.parse("2026-12-08T10:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString();

const task = (
  over: Partial<BackgroundState> & { id: string },
): BackgroundState => ({
  kind: "eval",
  command: `ml-ralph eval ${over.id}`,
  cwd: "/p",
  pid: 1,
  started_at: iso(T0),
  log: "/nonexistent.log",
  state: "running",
  seen: false,
  ...over,
});

const done = (id: string, finishedAt: number, over = {}) =>
  task({
    id,
    state: "done",
    result: { code: 0, finished_at: iso(finishedAt), eval_id: `eval-${id}` },
    ...over,
  });

function wakes(
  tasks: BackgroundState[],
  checkMs = 0,
  log: { type: string; ts: string; worker?: number }[] = [],
) {
  let clock = T0;
  const w = new Wakes("/p", checkMs, {
    read: async () => tasks,
    log: async () => log,
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
  });
  return {
    w,
    tasks,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const one = { id: 1, tagged: false };
const w1 = { id: 1, tagged: true };
const w2 = { id: 2, tagged: true };

describe("Wakes.reason", () => {
  test("nothing running: ready; its own task running: wait; its task ended: finished; a hint always wakes", () => {
    const { w, tasks } = wakes([]);
    expect(w.reason(one, tasks, false)).toBe("ready");
    const running = [task({ id: "a" })];
    expect(w.reason(one, running, false)).toBeNull();
    expect(w.reason(one, running, true)).toBe("hint");
    expect(w.reason(one, [done("a", T0)], false)).toBe("finished");
    // Already told: nothing new
    expect(w.reason(one, [done("a", T0, { seen: true })], false)).toBe("ready");
  });

  test("with workers, only a worker's own tasks keep it waiting", () => {
    const { w } = wakes([]);
    const tasks = [task({ id: "a", worker: 2 })];
    expect(w.reason(w1, tasks, false)).toBe("ready");
    expect(w.reason(w2, tasks, false)).toBeNull();
    expect(ownTasks(tasks, w1)).toEqual([]);
    expect(ownTasks(tasks, one)).toHaveLength(1);
  });

  test("a long-running task wakes its worker for a check once wake_check has passed", async () => {
    const { w, advance } = wakes([task({ id: "a" })], 60_000);
    await w.settle(one, iso(T0));
    expect(w.reason(one, [task({ id: "a" })], false)).toBeNull();
    advance(60_000);
    expect(w.reason(one, [task({ id: "a" })], false)).toBe("check");
  });
});

describe("Wakes.settle and parking", () => {
  test("a worker that started nothing while another's task runs waits for news", async () => {
    const other = task({ id: "b", worker: 2 });
    const { w, advance } = wakes([other]);
    await w.settle(w1, iso(T0 - 1000));
    expect(w.reason(w1, [other], false)).toBeNull();
    // Nothing runs any more: the idle count decides from here
    expect(w.reason(w1, [], false)).toBe("ready");
    advance(5000);
    expect(
      w.reason(w1, [done("b", T0 + 5000, { worker: 2 }), other], false),
    ).toBe("ready");
  });

  test("a worker that just logged an experiment runs again at once: it has its next one to start", async () => {
    const other = task({ id: "b", worker: 2 });
    const log = [
      { type: "experiment", ts: iso(T0 + 5), worker: 1 },
      { type: "experiment", ts: iso(T0 + 5), worker: 2 },
    ];
    const { w } = wakes([other], 0, log);
    await w.settle(w1, iso(T0));
    expect(w.reason(w1, [other], false)).toBe("ready");
    // An experiment logged before the iteration, or by another worker, does not count
    const { w: w3 } = wakes([other], 0, [log[1] as (typeof log)[number]]);
    await w3.settle(w1, iso(T0));
    expect(w3.reason(w1, [other], false)).toBeNull();
    await w3.settle(w1, iso(T0 + 10));
    expect(w3.reason(w1, [other], false)).toBeNull();
  });

  test("a worker that started a task is not parked, and its window starts at its previous iteration", async () => {
    const tasks = [task({ id: "a", started_at: iso(T0 + 10) })];
    const { w } = wakes(tasks);
    expect(w.windowStart(one, iso(T0))).toBe(iso(T0));
    await w.settle(one, iso(T0));
    expect(w.reason(one, tasks, false)).toBeNull();
    expect(w.windowStart(one, iso(T0 + 999))).toBe(iso(T0));
  });
});

describe("Wakes.ready", () => {
  test("waits until a worker's task ends, saying once what it waits for", async () => {
    const tasks = [task({ id: "a", worker: 1 })];
    const { w } = wakes(tasks);
    const lines: string[] = [];
    let polls = 0;
    const ready = await w.ready([w1], {
      hinted: () => false,
      stop: () => {
        polls++;
        if (polls === 3) tasks[0] = done("a", T0 + 1, { worker: 1 });
        return false;
      },
      onWait: (l) => lines.push(l),
    });
    expect(ready).toEqual([w1]);
    expect(lines).toEqual([
      "Waiting for background work, no agent running: worker 1: ml-ralph eval a (0 min)",
    ]);
  });

  test("a stop ends the wait with no worker", async () => {
    const { w } = wakes([task({ id: "a" })]);
    expect(
      await w.ready([one], { hinted: () => false, stop: () => true }),
    ).toEqual([]);
  });
});

test("notes: what ended with its output, what still runs; ended tasks are marked seen", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-wake-"));
  await mkdir(join(dir, ".ml-ralph/runs/background"), { recursive: true });
  const log = join(dir, "a.log");
  await Bun.write(log, "seed 0=0.81\nmean: 0.81\n");
  const tasks = [
    done("a", T0, { log }),
    task({ id: "b", state: "lost" }),
    task({ id: "c", started_at: iso(T0 - 30 * 60_000) }),
  ];
  const w = new Wakes(dir, 0, { read: async () => tasks, now: () => T0 });
  const text = await w.notes(one);
  expect(text).toContain(
    "- a `ml-ralph eval a` exited with code 0, eval_id eval-a. Output ends with:\n    seed 0=0.81\n    mean: 0.81",
  );
  expect(text).toContain("- b `ml-ralph eval b` died without a result");
  expect(text).toContain(
    "- c `ml-ralph eval c` is still running (30 min so far",
  );
  expect(
    await Bun.file(join(dir, ".ml-ralph/runs/background/a.seen")).exists(),
  ).toBe(true);
  expect(
    await new Wakes(dir, 0, { read: async () => [] }).notes(one),
  ).toBeNull();
});

test("notes: a worker hears what the other workers have running, so it does not duplicate it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-wake-"));
  const tasks = [
    task({ id: "x", worker: 2, started_at: iso(T0 - 5 * 60_000) }),
    done("y", T0, { worker: 2, seen: true }),
  ];
  const w = new Wakes(dir, 0, { read: async () => tasks, now: () => T0 });
  expect(await w.notes(w1)).toBe(
    "Other workers are running these; do not start the same experiment (read their candidate first if yours is close):\n- worker 2: `ml-ralph eval x` (5 min so far)",
  );
  // Its own tasks are not someone else's
  expect(await w.notes(w2)).toContain("- x `ml-ralph eval x` is still running");
  expect(await w.notes(w2)).not.toContain("Other workers");
});

test("notes: on a RunPod project every worker hears how many pods are free", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-wake-"));
  const runpod = async () =>
    ({ ok: true, config: { max_pods: 2 } }) as Awaited<
      ReturnType<NonNullable<WakeDeps["executor"]>>
    >;
  const one = [task({ id: "x", worker: 2 })];
  const w = new Wakes(dir, 0, {
    read: async () => one,
    now: () => T0,
    executor: runpod,
  });
  expect(await w.notes(w1)).toContain(
    "Machines: every eval and job runs on its own RunPod pod, at most 2 at once; two evals never share a GPU. 1 background task running now, so 1 more starts at once.",
  );
  const two = [...one, task({ id: "y", worker: 2 })];
  const full = new Wakes(dir, 0, {
    read: async () => two,
    now: () => T0,
    executor: runpod,
  });
  expect(await full.notes(w1)).toContain(
    "2 background tasks running now, so a new one waits for a free pod.",
  );
  // Not a RunPod project: nothing to say
  const local = new Wakes(dir, 0, {
    read: async () => [],
    executor: async () => ({ ok: true }),
  });
  expect(await local.notes(w1)).toBeNull();
});

test("wake_check_minutes: 120 by default, in milliseconds; a bad value is refused", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-wake-cfg-"));
  expect(await readWakeCheckMs(dir)).toEqual({ ok: true, value: 7_200_000 });
  await Bun.write(
    join(dir, ".ml-ralph/config.json"),
    JSON.stringify({ wake_check_minutes: 0 }),
  );
  expect(await readWakeCheckMs(dir)).toEqual({ ok: true, value: 0 });
  await Bun.write(
    join(dir, ".ml-ralph/config.json"),
    JSON.stringify({ wake_check_minutes: -1 }),
  );
  expect((await readWakeCheckMs(dir)).ok).toBe(false);
});
