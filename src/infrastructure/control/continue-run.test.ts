import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runControlCommand } from "./cli.ts";
import { continueRun, iterationsLeft } from "./continue-run.ts";
import { getStatus } from "./ops.ts";
import { type RunState, writeRunState } from "./run-store.ts";

let project: string;
let configHome: string;
let env: Record<string, string>;

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "ml-ralph-continue-"));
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
  status: "ended",
  started_at: "2026-01-01T00:00:00.000Z",
  updated_at: "2026-01-01T00:00:00.000Z",
  iteration: 4,
  max_iterations: 10,
  workers: 2,
  sandbox: "config",
  pending_hints: 0,
  ...extra,
});

describe("iterationsLeft", () => {
  test("the iteration a run stopped in counts as left", () => {
    expect(iterationsLeft(state({ end_reason: "user_stopped" }))).toBe(7);
    expect(iterationsLeft(state({ end_reason: "error", iteration: 10 }))).toBe(
      1,
    );
    // The process died without recording an end
    expect(iterationsLeft(state({ status: "running" }))).toBe(7);
  });

  test("none are left after the run used them all", () => {
    expect(
      iterationsLeft(state({ end_reason: "max_iterations", iteration: 10 })),
    ).toBe(0);
  });
});

describe("continueRun", () => {
  test("refuses with no earlier run", async () => {
    const r = await continueRun(project, { env });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("ml-ralph start");
  });

  test("refuses while a run is active", async () => {
    await writeRunState(project, state({ status: "running" }), env);
    const r = await continueRun(project, { env });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("already active");
  });

  test("refuses when no iterations are left, unless given more", async () => {
    await writeRunState(
      project,
      state({ end_reason: "max_iterations", iteration: 10 }),
      env,
    );
    const r = await continueRun(project, { env });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--max-iterations N");
    // With more iterations it goes on to start, which checks the setup
    const more = await continueRun(project, { env, maxIterations: 5 });
    expect(more.ok).toBe(false);
    if (!more.ok) expect(more.error).toContain("not ready to run");
  });
});

describe("status during a usage-limit wait", () => {
  test("says when the run carries on", async () => {
    await writeRunState(
      project,
      state({
        status: "running",
        waiting_until: "2026-12-03T06:51:00.000Z",
      }),
      env,
    );
    const s = await getStatus(project, env);
    expect(s.run.waiting_until).toBe("2026-12-03T06:51:00.000Z");
    expect(s.next_step).toContain("waits until 2026-12-03 06:51 UTC");
  });

  test("a run whose process is gone is not waiting", async () => {
    await writeRunState(
      project,
      state({
        status: "running",
        pid: 2 ** 22 + 12345,
        waiting_until: "2026-12-03T06:51:00.000Z",
      }),
      env,
    );
    const s = await getStatus(project, env);
    expect(s.run.state).toBe("ended");
    expect(s.run.waiting_until).toBeUndefined();
  });
});

describe("--agent in the control layer", () => {
  test("continue reuses the last run's agent; a run from before --agent ran claude", async () => {
    // No codex on this PATH: a codex start is refused before the setup check
    const noCodex = { ...env, PATH: project };
    await writeRunState(
      project,
      state({ end_reason: "user_stopped", agent: "codex" }),
      env,
    );
    const r = await continueRun(project, { env: noCodex });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain("--agent codex");

    await writeRunState(project, state({ end_reason: "user_stopped" }), env);
    const old = await continueRun(project, { env: noCodex });
    expect(old.ok).toBe(false);
    if (!old.ok) expect(old.error).toContain("not ready to run");
  });

  test("status shows the run's agent, in JSON and in text", async () => {
    await writeRunState(
      project,
      state({ end_reason: "user_stopped", agent: "codex" }),
      env,
    );
    expect((await getStatus(project, env)).run.agent).toBe("codex");
    const before = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      const text = await runControlCommand("status", ["--project", project]);
      expect(text.stdout).toContain("after iteration 4/10 (agent codex)");
      await writeRunState(project, state({ status: "running" }), env);
      const live = await runControlCommand("status", ["--project", project]);
      expect(live.stdout).toContain("agent claude, 2 workers");
    } finally {
      if (before === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = before;
    }
  });

  test("start refuses an agent other than claude or codex, naming both", async () => {
    const r = await runControlCommand("start", [
      "--agent",
      "gpt",
      "--project",
      project,
    ]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('--agent must be "claude" or "codex"');
    expect(r.stderr).toContain('"gpt"');
  });
});
