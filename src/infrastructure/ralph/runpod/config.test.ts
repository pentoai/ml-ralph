import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_GPU_TYPES,
  parseExecutor,
  readApiKey,
  readRunpodConfig,
} from "./config.ts";

describe("parseExecutor", () => {
  test("no executor, or type local, runs here", () => {
    expect(parseExecutor({ name: "p" })).toEqual({ ok: true });
    expect(parseExecutor({ executor: { type: "local" } })).toEqual({
      ok: true,
    });
    expect(parseExecutor(null)).toEqual({ ok: true });
  });

  test("runpod gets the defaults and a prefix from the project name", () => {
    const r = parseExecutor({ name: "s6 e12", executor: { type: "runpod" } });
    if (!r.ok || !r.config) throw new Error("expected a config");
    expect(r.config.max_pods).toBe(2);
    expect(r.config.idle_stop_minutes).toBe(10);
    expect(r.config.gpu_types).toEqual(DEFAULT_GPU_TYPES);
    expect(r.config.cloud).toBe("ALL");
    expect(r.config.name_prefix).toBe("ml-ralph-s6-e12");
    expect(r.config.ssh_key).toBe(join(homedir(), ".ssh/id_ed25519"));
    expect(r.config.setup).toBeUndefined();
  });

  test("settings override the defaults", () => {
    const r = parseExecutor({
      executor: {
        type: "runpod",
        max_pods: 3,
        gpu_types: ["NVIDIA A40"],
        cloud: "SECURE",
        ssh_key: "/k",
        setup: "uv sync",
        name_prefix: "x",
      },
    });
    if (!r.ok || !r.config) throw new Error("expected a config");
    expect(r.config).toMatchObject({
      max_pods: 3,
      gpu_types: ["NVIDIA A40"],
      cloud: "SECURE",
      ssh_key: "/k",
      setup: "uv sync",
      name_prefix: "x",
    });
  });

  test.each([
    [{ executor: "runpod" }, "must be an object"],
    [{ executor: { type: "gcp" } }, 'type must be "runpod" or "local"'],
    [{ executor: { type: "runpod", max_pods: 0 } }, "max_pods must be"],
    [{ executor: { type: "runpod", max_pods: 1.5 } }, "max_pods must be"],
    [
      { executor: { type: "runpod", idle_stop_minutes: 1 } },
      "idle_stop_minutes",
    ],
    [{ executor: { type: "runpod", gpu_types: [] } }, "gpu_types"],
    [{ executor: { type: "runpod", cloud: "MOON" } }, "cloud must be"],
    [{ executor: { type: "runpod", image: "" } }, "image must be"],
  ])("refuses %j", (config, message) => {
    const r = parseExecutor(config);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain(message);
  });
});

describe("readRunpodConfig", () => {
  test("reads .ml-ralph/config.json, and a missing file means local", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-config-"));
    expect(await readRunpodConfig(dir)).toEqual({ ok: true });
    await Bun.write(
      join(dir, ".ml-ralph/config.json"),
      JSON.stringify({ name: "p", executor: { type: "runpod", max_pods: 1 } }),
    );
    const r = await readRunpodConfig(dir);
    expect(r.ok && r.config?.max_pods).toBe(1);
  });
});

describe("readApiKey", () => {
  test("the environment wins, then the key file, else null", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-key-"));
    const file = join(dir, "runpod.env");
    expect(await readApiKey({ RUNPOD_API_KEY: "env" }, file)).toBe("env");
    expect(await readApiKey({}, file)).toBeNull();
    await writeFile(file, "# key\nexport RUNPOD_API_KEY='rpa_file'\n");
    expect(await readApiKey({}, file)).toBe("rpa_file");
  });
});
