import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PodInfo, RunpodApi } from "./api.ts";
import { parseExecutor, type RunpodConfig } from "./config.ts";
import { PodPool, poolFile } from "./pool.ts";

const config = (over: Record<string, unknown> = {}): RunpodConfig => {
  const r = parseExecutor({ name: "p", executor: { type: "runpod", ...over } });
  if (!r.ok || !r.config) throw new Error("bad config");
  return r.config;
};

const pod = (id: string, status = "RUNNING", ssh = true): PodInfo => ({
  id,
  name: `ml-ralph-p-${id}`,
  status,
  costPerHr: 0.5,
  gpu: "A40",
  ssh: ssh ? { host: "1.1.1.1", port: 2200 } : null,
});

/** An in-memory RunPod account */
function fakeApi(initial: PodInfo[] = []) {
  const pods = [...initial];
  const calls: string[] = [];
  let createFails = 0;
  let resumeWorks = true;
  const api: RunpodApi = {
    listPods: async () => pods.map((p) => ({ ...p })),
    createPod: async (_c, name) => {
      calls.push(`create ${name}`);
      if (createFails > 0) {
        createFails--;
        return null;
      }
      const p = { ...pod(`n${pods.length}`), name };
      pods.push(p);
      return p;
    },
    resumePod: async (id) => {
      calls.push(`resume ${id}`);
      const p = pods.find((x) => x.id === id);
      if (!p || !resumeWorks) return false;
      p.status = "RUNNING";
      p.ssh = { host: "2.2.2.2", port: 2300 };
      return true;
    },
    stopPod: async (id) => {
      calls.push(`stop ${id}`);
      const p = pods.find((x) => x.id === id);
      if (p) p.status = "EXITED";
    },
    terminatePod: async (id) => {
      calls.push(`terminate ${id}`);
      pods.splice(
        pods.findIndex((x) => x.id === id),
        1,
      );
    },
  };
  return {
    api,
    pods,
    calls,
    failCreates: (n: number) => {
      createFails = n;
    },
    breakResume: () => {
      resumeWorks = false;
    },
  };
}

async function makePool(
  fake: ReturnType<typeof fakeApi>,
  over: Partial<ConstructorParameters<typeof PodPool>[0]> = {},
  cfg = config(),
) {
  const dir = await mkdtemp(join(tmpdir(), "rp-pool-"));
  let clock = Date.parse("2026-12-07T10:00:00Z");
  const alive = new Set<number>([1, 2, 3]);
  const pool = new PodPool({
    api: fake.api,
    config: cfg,
    file: join(dir, "pool.json"),
    isAlive: (pid) => alive.has(pid),
    now: () => clock,
    sleep: async (ms) => {
      clock += ms;
    },
    ...over,
  });
  return {
    pool,
    alive,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("PodPool.acquire", () => {
  test("creates a pod when there is none, then reuses it once freed", async () => {
    const fake = fakeApi();
    const { pool } = await makePool(fake);
    const first = await pool.acquire("tok-aaaaaa", "key", { pid: 1 });
    expect(fake.calls).toEqual(["create ml-ralph-p-aaaaaa"]);
    expect(await pool.holder("tok-aaaaaa")).toBe(first.id);
    expect(await pool.release("tok-aaaaaa")).toBe(first.id);
    const again = await pool.acquire("tok-b", "key", { pid: 1 });
    expect(again.id).toBe(first.id);
    expect(fake.calls).toHaveLength(1);
  });

  test("a second command gets a second pod, up to max_pods, then waits", async () => {
    const fake = fakeApi([pod("a")]);
    const lines: string[] = [];
    const { pool } = await makePool(
      fake,
      { log: (l) => lines.push(l) },
      config({ max_pods: 2 }),
    );
    const a = await pool.acquire("t1", "k", { pid: 1 });
    const b = await pool.acquire("t2", "k", { pid: 2 });
    expect(new Set([a.id, b.id]).size).toBe(2);
    await expect(
      pool.acquire("t3", "k", { pid: 3, waitMs: 60_000 }),
    ).rejects.toThrow("all 2 pods stayed busy");
    expect(lines.some((l) => l.includes("busy"))).toBe(true);
  });

  test("a lease whose process died is free again", async () => {
    const fake = fakeApi([pod("a")]);
    const { pool, alive } = await makePool(fake, {}, config({ max_pods: 1 }));
    await pool.acquire("t1", "k", { pid: 1 });
    alive.delete(1);
    const next = await pool.acquire("t2", "k", { pid: 2 });
    expect(next.id).toBe("a");
  });

  test("a stopped pod is started again before a new one is made", async () => {
    const fake = fakeApi([pod("s", "EXITED", false)]);
    const { pool } = await makePool(fake);
    const got = await pool.acquire("t1", "k", { pid: 1 });
    expect(got).toMatchObject({
      id: "s",
      ssh: { host: "2.2.2.2", port: 2300 },
    });
    expect(fake.calls).toEqual(["resume s"]);
  });

  test("a stopped pod that cannot start is replaced", async () => {
    const fake = fakeApi([pod("s", "EXITED", false)]);
    fake.breakResume();
    const { pool } = await makePool(fake, {}, config({ max_pods: 1 }));
    const got = await pool.acquire("t1-abcdef", "k", { pid: 1 });
    expect(fake.calls).toEqual([
      "resume s",
      "terminate s",
      "create ml-ralph-p-abcdef",
    ]);
    expect(await pool.holder("t1-abcdef")).toBe(got.id);
  });

  test("waits for an offer, and gives up after eight tries", async () => {
    const fake = fakeApi();
    fake.failCreates(2);
    const { pool } = await makePool(fake);
    await pool.acquire("t1", "k", { pid: 1 });
    expect(fake.calls.filter((c) => c.startsWith("create"))).toHaveLength(3);

    const none = fakeApi();
    none.failCreates(99);
    const empty = await makePool(none);
    await expect(empty.pool.acquire("t1", "k", { pid: 1 })).rejects.toThrow(
      "no RunPod offer",
    );
    // The failed attempt holds nothing
    expect(await empty.pool.holder("t1")).toBeNull();
  });

  test("waits until the pod answers on SSH, and gives up after 15 minutes", async () => {
    const fake = fakeApi([pod("a")]);
    let tries = 0;
    const { pool } = await makePool(fake, { probe: async () => ++tries > 2 });
    expect((await pool.acquire("t1", "k", { pid: 1 })).id).toBe("a");
    expect(tries).toBe(3);

    const dead = await makePool(fakeApi([pod("a")]), {
      probe: async () => false,
    });
    await expect(dead.pool.acquire("t1", "k", { pid: 1 })).rejects.toThrow(
      "no SSH endpoint",
    );
  });
});

describe("PodPool.reap", () => {
  test("stops free pods once idle_stop_minutes passed, never a leased one", async () => {
    const fake = fakeApi([pod("a"), pod("b"), pod("c", "EXITED", false)]);
    const { pool, advance } = await makePool(
      fake,
      {},
      config({ idle_stop_minutes: 10 }),
    );
    await pool.acquire("t1", "k", { pid: 1 }); // takes a
    expect(await pool.reap()).toEqual([]); // b is first seen free now
    advance(11 * 60_000);
    expect(await pool.reap()).toEqual(["b"]);
    expect(fake.calls).toEqual(["stop b"]);
  });

  test("all: stops every free pod at once", async () => {
    const fake = fakeApi([pod("a"), pod("b")]);
    const { pool } = await makePool(fake);
    await pool.acquire("t1", "k", { pid: 1 });
    expect(await pool.reap({ all: true })).toEqual(["b"]);
  });

  test("describe shows the live lease and when a pod was freed", async () => {
    const fake = fakeApi([pod("a")]);
    const { pool } = await makePool(fake);
    await pool.acquire("t1", "k", { pid: 1 });
    expect((await pool.describe())[0]?.lease?.token).toBe("t1");
    await pool.release("t1");
    const [a] = await pool.describe();
    expect(a?.lease).toBeNull();
    expect(a?.freedAt).toBe("2026-12-07T10:00:00.000Z");
  });
});

test("poolFile lives in the user-level store, keyed by project", async () => {
  const file = await poolFile("/some/project", { XDG_CONFIG_HOME: "/cfg" });
  expect(file).toMatch(/^\/cfg\/ml-ralph\/runpod\/[0-9a-f]{16}\.json$/);
});
