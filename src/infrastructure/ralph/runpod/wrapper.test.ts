import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { doneMarker } from "./marker.ts";
import { executorWrapper, remoteWrapper } from "./wrapper.ts";

describe("remoteWrapper", () => {
  test("wraps a command as remote-exec with the kind, cwd, mounts and env", () => {
    const wrap = remoteWrapper("/proj", { bun: "bun", entry: "cli.tsx" });
    const w = wrap(["python", "e.py"], {
      kind: "holdout",
      cwd: "/proj/w",
      env: { A: "1" },
      readOnlyMounts: ["/tmp/x", "/sealed"],
    });
    const token = w.container;
    expect(token).toMatch(/^rx-/);
    expect(w.argv).toEqual([
      "bun",
      "cli.tsx",
      "remote-exec",
      "--project",
      "/proj",
      "--kind",
      "holdout",
      "--cwd",
      "/proj/w",
      "--token",
      token,
      "--mount",
      "/tmp/x",
      "--mount",
      "/sealed",
      "--env",
      "A=1",
      "--",
      "python",
      "e.py",
    ]);
    // The cwd defaults to the project
    expect(wrap(["x"], { kind: "job" }).argv).toContain("/proj");
  });

  test("remove: a finished command only drops its marker; an unfinished one is killed", () => {
    const spawned: string[][] = [];
    const wrap = remoteWrapper("/proj", {
      bun: "bun",
      entry: "cli",
      spawnSync: (a) => spawned.push(a),
    });
    const done = wrap(["x"], { kind: "eval" });
    const marker = doneMarker(done.container);
    mkdirSync(dirname(marker), { recursive: true });
    writeFileSync(marker, "0\n");
    done.remove();
    expect(existsSync(marker)).toBe(false);
    expect(spawned).toEqual([]);

    const killed = wrap(["x"], { kind: "eval" });
    killed.remove();
    expect(spawned).toEqual([
      [
        "bun",
        "cli",
        "remote-exec",
        "--kill",
        killed.container,
        "--project",
        "/proj",
      ],
    ]);
  });
});

describe("executorWrapper", () => {
  test("local without an executor, a wrapper with runpod, an error for a bad setting", async () => {
    const dir = await mkdtemp(join(tmpdir(), "rp-wrap-"));
    expect(await executorWrapper(dir)).toEqual({ ok: true });
    const write = (executor: unknown) =>
      Bun.write(
        join(dir, ".ml-ralph/config.json"),
        JSON.stringify({ name: "p", executor }),
      );
    await write({ type: "runpod" });
    const r = await executorWrapper(dir);
    expect(r.ok && typeof r.wrap).toBe("function");
    await write({ type: "runpod", max_pods: -1 });
    const bad = await executorWrapper(dir);
    expect(bad.ok).toBe(false);
  });
});
