import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendOutput,
  drainControl,
  enqueueControl,
  isRunLive,
  MAX_OUTPUT_CHARS,
  type RunState,
  readOutputFrom,
  readOutputTail,
  readRunState,
  resetRunFiles,
  runDir,
  writeRunState,
} from "./run-store.ts";

let project: string;
let configHome: string;
let env: Record<string, string>;

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "ml-ralph-store-"));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-config-"));
  env = { XDG_CONFIG_HOME: configHome };
});

afterEach(async () => {
  await rm(project, { recursive: true, force: true });
  await rm(configHome, { recursive: true, force: true });
});

const state = (extra: Partial<RunState> = {}): RunState => ({
  project_path: project,
  pid: process.pid,
  status: "running",
  started_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  iteration: 1,
  max_iterations: 10,
  workers: 1,
  sandbox: "config",
  pending_hints: 0,
  ...extra,
});

describe("run store", () => {
  test("lives in the user-level config, never inside the project", async () => {
    const dir = await runDir(project, env);
    expect(dir.startsWith(join(configHome, "ml-ralph", "runs"))).toBe(true);
    await writeRunState(project, state(), env);
    await enqueueControl(project, { cmd: "stop" }, env);
    await appendOutput(project, { type: "text", content: "hi" }, env);
    expect(await readdir(project)).toEqual([]);
  });

  test("state round-trips; a missing or malformed file reads as no run", async () => {
    expect(await readRunState(project, env)).toBeNull();
    await writeRunState(project, state({ iteration: 3 }), env);
    expect((await readRunState(project, env))?.iteration).toBe(3);
    await writeFile(join(await runDir(project, env), "state.json"), "{nope");
    expect(await readRunState(project, env)).toBeNull();
  });

  test("a run is live only while it has not ended and its process exists", () => {
    expect(isRunLive(null)).toBe(false);
    expect(isRunLive(state())).toBe(true);
    expect(isRunLive(state({ status: "ended" }))).toBe(false);
    expect(isRunLive(state(), () => false)).toBe(false);
    expect(isRunLive(state({ status: "paused" }))).toBe(true);
  });

  test("commands are drained once, in the order they were sent, and malformed ones are dropped", async () => {
    await enqueueControl(project, { cmd: "hint", text: "first" }, env);
    await enqueueControl(project, { cmd: "contract", decision: "relock" }, env);
    await enqueueControl(project, { cmd: "stop_job", job_id: "job_1" }, env);
    await enqueueControl(project, { cmd: "stop" }, env);
    const control = join(await runDir(project, env), "control");
    await writeFile(join(control, "000-junk.json"), '{"cmd":"rm -rf"}');
    await writeFile(join(control, "001-junk.json"), "not json");
    await writeFile(
      join(control, "002-junk.json"),
      '{"cmd":"contract","decision":"yes"}',
    );

    expect(await drainControl(project, env)).toEqual([
      { cmd: "hint", text: "first" },
      { cmd: "contract", decision: "relock" },
      { cmd: "stop_job", job_id: "job_1" },
      { cmd: "stop" },
    ]);
    expect(await drainControl(project, env)).toEqual([]);
    expect(await readdir(control)).toEqual([]);
  });

  test("a new run starts with no leftover commands or output", async () => {
    await enqueueControl(project, { cmd: "stop" }, env);
    await appendOutput(project, { type: "text", content: "old" }, env);
    await resetRunFiles(project, env);
    expect(await drainControl(project, env)).toEqual([]);
    expect(await readOutputTail(project, 10, env)).toEqual([]);
  });

  test("output keeps a timestamp, drops tool input and cuts very long content", async () => {
    await appendOutput(
      project,
      {
        type: "tool_call",
        content: "x".repeat(MAX_OUTPUT_CHARS + 50),
        toolName: "Write",
        toolInput: { content: "a whole file" },
      },
      env,
    );
    const [line] = await readOutputTail(project, 10, env);
    expect(line?.toolName).toBe("Write");
    expect(line).not.toHaveProperty("toolInput");
    expect(line?.content.endsWith("… [truncated]")).toBe(true);
    expect(line?.content.length).toBeLessThan(MAX_OUTPUT_CHARS + 20);
    expect(Number.isNaN(Date.parse(line?.ts ?? ""))).toBe(false);
  });

  test("output can be followed from a line offset, and a reset file is read from the top", async () => {
    for (const content of ["a", "b", "c"]) {
      await appendOutput(project, { type: "text", content }, env);
    }
    const first = await readOutputFrom(project, 1, env);
    expect(first.lines.map((l) => l.content)).toEqual(["b", "c"]);
    expect(first.total).toBe(3);
    expect((await readOutputFrom(project, 3, env)).lines).toEqual([]);

    await resetRunFiles(project, env);
    await appendOutput(project, { type: "text", content: "new" }, env);
    const after = await readOutputFrom(project, 3, env);
    expect(after.lines.map((l) => l.content)).toEqual(["new"]);
    expect(after.total).toBe(1);
    expect((await readOutputTail(project, 1, env))[0]?.content).toBe("new");
  });
});
