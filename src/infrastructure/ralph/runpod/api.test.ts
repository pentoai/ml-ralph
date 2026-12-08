import { describe, expect, test } from "bun:test";
import { offers, runpodApi, toPodInfo } from "./api.ts";
import { parseExecutor, type RunpodConfig } from "./config.ts";

const config = (over: Record<string, unknown> = {}): RunpodConfig => {
  const r = parseExecutor({
    name: "p",
    executor: { type: "runpod", gpu_types: ["A", "B"], ...over },
  });
  if (!r.ok || !r.config) throw new Error("bad config");
  return r.config;
};

const rawPod = (id: string, name: string, status = "RUNNING", port = true) => ({
  id,
  name,
  desiredStatus: status,
  costPerHr: 0.59,
  machine: { gpuDisplayName: "A40" },
  runtime: port
    ? {
        ports: [
          {
            ip: "10.0.0.1",
            publicPort: 8888,
            privatePort: 8888,
            isIpPublic: false,
          },
          {
            ip: "1.2.3.4",
            publicPort: 22036,
            privatePort: 22,
            isIpPublic: true,
          },
        ],
      }
    : null,
});

/** A fetch that answers each request with the next response and records the bodies */
function fakeFetch(responses: { status?: number; body: unknown }[]) {
  const bodies: {
    query: string;
    variables?: { input?: Record<string, unknown> };
  }[] = [];
  const headers: Record<string, string>[] = [];
  const fn = async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(init.body as string));
    headers.push(init.headers as Record<string, string>);
    const next = responses.shift() ?? { body: { data: {} } };
    return new Response(JSON.stringify(next.body), {
      status: next.status ?? 200,
    });
  };
  return { fn, bodies, headers };
}

describe("toPodInfo", () => {
  test("takes the public port 22 as the SSH endpoint", () => {
    expect(toPodInfo(rawPod("a", "p-1"))).toEqual({
      id: "a",
      name: "p-1",
      status: "RUNNING",
      costPerHr: 0.59,
      gpu: "A40",
      ssh: { host: "1.2.3.4", port: 22036 },
    });
    expect(toPodInfo(rawPod("a", "p-1", "EXITED", false)).ssh).toBeNull();
  });
});

describe("offers", () => {
  test("ALL tries community before secure for each GPU type", () => {
    expect(offers(config())).toEqual([
      { cloud: "COMMUNITY", gpu: "A" },
      { cloud: "SECURE", gpu: "A" },
      { cloud: "COMMUNITY", gpu: "B" },
      { cloud: "SECURE", gpu: "B" },
    ]);
    expect(offers(config({ cloud: "SECURE" }))).toHaveLength(2);
  });
});

describe("runpodApi", () => {
  test("listPods keeps the pods with the prefix and sends the key", async () => {
    const f = fakeFetch([
      {
        body: {
          data: {
            myself: {
              pods: [rawPod("a", "ml-ralph-p-1"), rawPod("b", "other")],
            },
          },
        },
      },
    ]);
    const pods = await runpodApi("key", f.fn).listPods("ml-ralph-p");
    expect(pods.map((p) => p.id)).toEqual(["a"]);
    expect(f.headers[0]?.Authorization).toBe("Bearer key");
  });

  test("an API error is thrown with RunPod's message", async () => {
    const f = fakeFetch([
      { status: 400, body: { errors: [{ message: "bad key" }] } },
    ]);
    await expect(runpodApi("k", f.fn).listPods("x")).rejects.toThrow(
      "RunPod API: bad key",
    );
    const g = fakeFetch([{ status: 500, body: "nope" }]);
    await expect(runpodApi("k", g.fn).stopPod("x")).rejects.toThrow("HTTP 500");
  });

  test("a query survives a dropped connection or a 5xx; a mutation is sent once", async () => {
    const f = fakeFetch([
      { status: 502, body: "bad gateway" },
      { body: { data: { myself: { pods: [rawPod("p1", "x-1")] } } } },
    ]);
    let drops = 1;
    const flaky = async (url: string, init: RequestInit) => {
      if (drops-- > 0)
        throw new Error("The socket connection was closed unexpectedly");
      return f.fn(url, init);
    };
    const pauses: number[] = [];
    const api = runpodApi("k", flaky, async (ms) => {
      pauses.push(ms);
    });
    expect((await api.listPods("x")).map((p) => p.id)).toEqual(["p1"]);
    expect(pauses).toEqual([2000, 4000]);
    // A mutation could create a second pod if repeated: its failure is final
    drops = 1;
    await expect(api.stopPod("p1")).rejects.toThrow("socket connection");
    expect(pauses).toHaveLength(2);
  });

  test("createPod tries offers until one deploys, with the key and sizes", async () => {
    const f = fakeFetch([
      {
        body: {
          data: { podFindAndDeployOnDemand: null },
          errors: [{ message: "no instances" }],
        },
      },
      {
        body: {
          data: {
            podFindAndDeployOnDemand: rawPod("new", "p-x", "RUNNING", false),
          },
        },
      },
    ]);
    const pod = await runpodApi("k", f.fn).createPod(
      config(),
      "p-x",
      "ssh-ed25519 AAA",
    );
    expect(pod?.id).toBe("new");
    expect(f.bodies).toHaveLength(2);
    const input = f.bodies[1]?.variables?.input ?? {};
    expect(input).toMatchObject({
      cloudType: "SECURE",
      gpuTypeId: "A",
      name: "p-x",
      volumeMountPath: "/workspace",
      env: [{ key: "PUBLIC_KEY", value: "ssh-ed25519 AAA" }],
    });
  });

  test("createPod returns null when no offer is free", async () => {
    const f = fakeFetch([]);
    expect(await runpodApi("k", f.fn).createPod(config(), "n", "k")).toBeNull();
    expect(f.bodies).toHaveLength(4);
  });

  test("resume reports whether the pod started; stop and terminate name the pod", async () => {
    const f = fakeFetch([
      { body: { data: { podResume: { id: "a" } } } },
      { body: { errors: [{ message: "not enough free GPUs" }] } },
      { body: { data: { podStop: { id: "a" } } } },
      { body: { data: { podTerminate: null } } },
    ]);
    const api = runpodApi("k", f.fn);
    expect(await api.resumePod("a")).toBe(true);
    expect(await api.resumePod("a")).toBe(false);
    await api.stopPod("a");
    await api.terminatePod("a");
    expect(f.bodies[2]?.query).toContain('podStop(input: {podId: "a"})');
    expect(f.bodies[3]?.query).toContain('podTerminate(input: {podId: "a"})');
  });
});
