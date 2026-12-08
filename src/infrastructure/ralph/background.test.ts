import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  backgroundRequest,
  finishBackground,
  markSeen,
  readBackground,
  startBackground,
  stopBackground,
} from "./background.ts";
import { BACKGROUND_RESULT_ENV } from "./background-env.ts";

async function project() {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-bg-"));
  await mkdir(join(dir, ".ml-ralph"));
  return dir;
}

/** A stand-in CLI: bash runs `script` with the command's arguments as $1... */
const cli = (script: string) => ["bash", "-c", script, "cli"];

async function waitFor<T>(fn: () => Promise<T | null>): Promise<T> {
  for (let i = 0; i < 200; i++) {
    const v = await fn();
    if (v) return v;
    await Bun.sleep(20);
  }
  throw new Error("timed out");
}

describe("backgroundRequest", () => {
  test("eval and tune take --background anywhere; job start only among its options", () => {
    expect(backgroundRequest(["eval", "c/x", "--background"])).toEqual({
      kind: "eval",
      args: ["eval", "c/x"],
    });
    expect(
      backgroundRequest([
        "tune",
        "--trials",
        "3",
        "--background",
        "--seed",
        "1",
      ]),
    ).toEqual({ kind: "tune", args: ["tune", "--trials", "3", "--seed", "1"] });
    expect(
      backgroundRequest(["job", "start", "--gpus", "1", "--background", "x"]),
    ).toEqual({ kind: "job", args: ["job", "start", "--gpus", "1", "x"] });
    // The job's own command keeps its flags
    expect(
      backgroundRequest(["job", "start", "--gpus", "1", "x", "--background"]),
    ).toBeNull();
  });

  test("--background right after the command", () => {
    expect(backgroundRequest(["eval", "--background", "c/x"])).toEqual({
      kind: "eval",
      args: ["eval", "c/x"],
    });
    expect(
      backgroundRequest(["tune", "--background", "--trials", "3"]),
    ).toEqual({ kind: "tune", args: ["tune", "--trials", "3"] });
    expect(
      backgroundRequest(["job", "start", "--background", "--gpus", "1", "x"]),
    ).toEqual({ kind: "job", args: ["job", "start", "--gpus", "1", "x"] });
    expect(backgroundRequest(["eval", "c/x"])).toBeNull();
    expect(backgroundRequest(["job", "start", "x", "--background"])).toBeNull();
    expect(backgroundRequest(["status", "--background"])).toBeNull();
  });
});

describe("startBackground", () => {
  test("outside a project nothing starts", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ml-ralph-bg-none-"));
    const r = await startBackground({ kind: "eval", args: ["eval"], cwd: dir });
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("nothing was started");
  });

  test("returns at once with the task's id; the task records its result as it ends", async () => {
    const dir = await project();
    const r = await startBackground({
      kind: "eval",
      args: ["eval", "c/x"],
      cwd: dir,
      env: { ...process.env, ML_RALPH_WORKER: "2" },
      earlyExitMs: 50,
      cli: cli(
        `echo "scoring $2"; sleep 0.4; printf '{"code":0,"eval_id":"eval-1","finished_at":"2026-01-01T00:00:00Z"}' > "$${BACKGROUND_RESULT_ENV}"`,
      ),
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/^background_id: bg-/);
    expect(r.stdout).toContain("Do not wait or poll");
    const [running] = await readBackground(dir);
    expect(running).toMatchObject({
      kind: "eval",
      command: "ml-ralph eval c/x",
      worker: 2,
      state: "running",
      seen: false,
    });
    const done = await waitFor(async () => {
      const [t] = await readBackground(dir);
      return t?.state === "done" ? t : null;
    });
    expect(done.result).toEqual({
      code: 0,
      eval_id: "eval-1",
      finished_at: "2026-01-01T00:00:00Z",
    });
    expect(await Bun.file(done.log).text()).toContain("scoring c/x");
    await markSeen(dir, [done.id]);
    expect((await readBackground(dir))[0]?.seen).toBe(true);
  });

  test("a task that fails at once is reported like a foreground command, already seen", async () => {
    const dir = await project();
    const r = await startBackground({
      kind: "job",
      args: ["job", "start", "x"],
      cwd: dir,
      cli: cli("echo 'commit your changes first' >&2; exit 3"),
    });
    expect(r).toEqual({
      code: 3,
      stdout: "",
      stderr: "commit your changes first\n",
    });
    expect((await readBackground(dir))[0]?.seen).toBe(true);
  });

  test("a task whose process died without a result is lost; stopBackground stops running ones", async () => {
    const dir = await project();
    await startBackground({
      kind: "job",
      args: ["job"],
      cwd: dir,
      earlyExitMs: 10,
      cli: cli("sleep 0.2"),
    });
    const lost = await waitFor(async () => {
      const [t] = await readBackground(dir);
      return t?.state === "lost" ? t : null;
    });
    expect(lost.result).toBeUndefined();

    await startBackground({
      kind: "job",
      args: ["job"],
      cwd: dir,
      earlyExitMs: 10,
      cli: cli("sleep 30"),
    });
    const killed: number[] = [];
    const stopped = await stopBackground(dir, (pid) => killed.push(pid));
    expect(stopped).toHaveLength(1);
    expect(killed).toHaveLength(1);
    await stopBackground(dir);
    await waitFor(async () =>
      (await readBackground(dir)).every((t) => t.state !== "running")
        ? true
        : null,
    );
  });
});

test("finishBackground writes only inside a background task", async () => {
  const dir = await project();
  await finishBackground({ code: 0 }, {});
  const path = join(dir, "r.result.json");
  await finishBackground(
    { code: 1, eval_id: "e" },
    { [BACKGROUND_RESULT_ENV]: path },
  );
  expect(await Bun.file(path).json()).toMatchObject({ code: 1, eval_id: "e" });
});
