/** Agent choice, start checks, failure classes and the order agents are used in */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentProcess,
  checkAgents,
  noCostReason,
  parseAgents,
  runAcpAgent,
} from "./agent.ts";
import {
  classifyRpcError,
  exitError,
  failureLine,
  findFailure,
} from "./agent-failure.ts";
import { AgentPool } from "./agent-pool.ts";
import { runReview } from "./review.ts";
import { UsageLimitError } from "./usage-limit.ts";

const STUB = Bun.fileURLToPath(
  import.meta.resolve("../../../tests/fixtures/stub-acp.ts"),
);
const CUSTOM = `acp:${process.execPath} ${STUB}`;

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-agent-"));
  await mkdir(join(dir, ".ml-ralph"));
});
afterEach(async () => {
  delete process.env.STUB_ACP;
  await rm(dir, { recursive: true, force: true });
});

describe("parseAgents", () => {
  test("defaults to claude and keeps the order given", () => {
    expect(parseAgents(undefined)).toEqual({ ok: true, agents: ["claude"] });
    expect(parseAgents("claude, codex,claude,acp:x --acp")).toEqual({
      ok: true,
      agents: ["claude", "codex", "acp:x --acp"],
    });
  });

  test("refuses an unknown or empty agent, naming the choices", () => {
    for (const bad of ["gpt", "", "claude,", "acp:", "toString", true]) {
      const r = parseAgents(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain("claude, codex, pi, opencode");
    }
  });
});

test("claude takes its prompt as an argument; any other agent runs through _acp with it on stdin", () => {
  const claude = agentProcess("claude", "hi");
  expect(claude.stdin).toBeNull();
  expect(claude.cmd).toContain("hi");
  const codex = agentProcess("codex", "hi");
  expect(codex.stdin).toBe("hi");
  expect(codex.cmd.slice(-3)).toEqual(["_acp", "run", "codex"]);
  expect(noCostReason("codex")).toContain("codex reported no cost");
});

describe("checkAgents", () => {
  const check = (agents: string[], extra = {}) =>
    checkAgents(agents, { projectPath: dir, ...extra });
  const env = (mode: string) => ({ env: { ...process.env, STUB_ACP: mode } });

  test("passes an agent that opens a session, and leaves claude to the setup checklist", async () => {
    expect(await check(["claude"], { env: { PATH: "" } })).toBeNull();
    expect(await check(["claude", CUSTOM], env("ok"))).toBeNull();
  });

  test("names a missing binary, a missing login, max_usd and the Docker sandbox", async () => {
    expect(await check(["codex"], { env: { PATH: "" } })).toContain(
      "`codex-acp` is not on PATH",
    );
    expect(await check([CUSTOM], env("signed-out"))).toContain("not signed in");
    expect(
      await check([CUSTOM], { ...env("ok"), sandbox: "docker" }),
    ).toContain("cannot run with --sandbox docker");
    await writeFile(join(dir, ".ml-ralph/config.json"), '{"max_usd":5}');
    expect(await check([CUSTOM], env("ok"))).toContain("max_usd");
  });
});

describe("runAcpAgent", () => {
  const run = async (mode: string, kind: "run" | "review") => {
    const lines: string[] = [];
    const failure = await runAcpAgent(CUSTOM, kind, "go", {
      cwd: dir,
      env: { ...process.env, STUB_ACP: mode },
      onLine: (l) => lines.push(l),
    });
    return { failure, lines };
  };

  test("a tool whose input the agent hides ends a run: the guards could not check it", async () => {
    expect((await run("hidden", "run")).failure?.message).toContain(
      "without reporting its input, execute (run something)",
    );
  });

  test("a review refuses a command, and fails if one ran anyway", async () => {
    expect((await run("ok", "review")).failure).toBeNull();
    expect((await run("writes", "review")).failure?.message).toContain(
      "not read-only in a review: execute",
    );
  });
});

describe("failures", () => {
  const now = Date.parse("2026-12-23T10:00:00Z");

  test("classifyRpcError tells limits, logins and the rest apart", () => {
    const of = (code: number, message: string, data?: unknown) =>
      classifyRpcError({ code, message, data }, now);
    // pi-acp and codex-acp, as recorded from the real bridges
    expect(
      of(-32603, "Internal error: 429: You exceeded your current quota").class,
    ).toBe("usage_limit");
    expect(
      of(-32003, "Quota exceeded.", { resetsAt: "2026-12-23T12:00:00Z" }),
    ).toEqual({
      class: "usage_limit",
      message: "Quota exceeded.",
      reset_at: Date.parse("2026-12-23T12:01:00Z"),
    });
    // Epoch seconds, nested; a reset in the past is not one
    expect(
      of(-32603, "x", {
        a: { codexErrorInfo: "usageLimitExceeded", reset_at: now / 1000 + 60 },
      }).reset_at,
    ).toBe(now + 120_000);
    expect(of(-32003, "x", { resetsAt: now - 5 }).reset_at).toBe(
      now + 15 * 60_000,
    );
    expect(of(-32000, "Authentication required").class).toBe("auth");
    expect(of(-32603, "Internal error", { codexErrorInfo: "other" })).toEqual({
      class: "error",
      message: 'Internal error {"codexErrorInfo":"other"}',
    });
  });

  test("a failure survives the trip through stdout", () => {
    const failure = { class: "auth", message: "m" } as const;
    expect(findFailure(`x\n${failureLine(failure)}\n`)).toEqual(failure);
    expect(findFailure("agent_failure {broken\n")).toBeNull();
  });

  test("exitError: only a limit can be retried", () => {
    const exit = {
      agent: "codex",
      exitCode: 1,
      stderr: "",
      failure: null,
      usageLimit: null,
    };
    const limited = exitError({
      ...exit,
      failure: { class: "usage_limit", message: "no more", reset_at: 7 },
    });
    expect(limited).toBeInstanceOf(UsageLimitError);
    expect(limited).toMatchObject({ resetAt: 7, detail: "codex: no more" });
    expect(exitError({ ...exit, exitCode: 9 }).message).toBe(
      "codex process failed: exit code 9",
    );
    expect(
      exitError({ ...exit, agent: "claude", stderr: "boom" }).message,
    ).toBe("Claude process failed: boom");
  });
});

test("AgentPool: the first agent not at a limit, else the soonest back", () => {
  const pool = new AgentPool(["claude", "codex", "pi"]);
  expect(pool.next(0)).toEqual({ agent: "claude" });
  pool.limit("claude", 100);
  expect(pool.next(50)).toEqual({ agent: "codex" });
  expect(pool.order(50)).toEqual(["codex", "pi", "claude"]);
  pool.limit("codex", 80);
  pool.limit("pi", 90);
  expect(pool.next(50)).toEqual({ agent: "codex", resetAt: 80 });
  // Each comes back at its reset, and the first in order wins again
  expect(pool.next(85)).toEqual({ agent: "codex" });
  expect(pool.next(100)).toEqual({ agent: "claude" });
});

describe("runReview", () => {
  const claude = async (body: string) => {
    const path = join(dir, "claude");
    await writeFile(path, `#!/bin/sh\ncat >/dev/null\n${body}\n`, {
      mode: 0o755,
    });
    return path;
  };
  const review = (claudeBin: string, agents: string[]) =>
    runReview({
      agents,
      prompt: "You are an independent verifier",
      projectPath: dir,
      cwd: dir,
      claudeBin,
      timeoutMs: 20_000,
      killGraceMs: 500,
    });

  test("moves to the next agent only when one is at its usage limit", async () => {
    process.env.STUB_ACP = "ok";
    const limited = await claude(
      `echo "You've hit your 5-hour limit · resets 6:50am (UTC)"; exit 1`,
    );
    const out = await review(limited, ["claude", CUSTOM]);
    expect(out).toMatchObject({ agent: CUSTOM, exitCode: 0 });
    expect(JSON.parse(out.stdout).result).toContain('"verdict":"approve"');

    const broken = await claude("echo broken >&2; exit 1");
    expect(await review(broken, ["claude", CUSTOM])).toMatchObject({
      agent: "claude",
      exitCode: 1,
    });
  });
});
