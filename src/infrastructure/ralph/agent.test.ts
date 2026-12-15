/**
 * --agent: the choice of agent, the checks that refuse a codex start, and the
 * runner driving a stub `codex` on PATH (its command, cwd, the result markers,
 * the holdout guard and a failure for missing authentication).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  agentCommand,
  agentFailure,
  checkAgentStart,
  noCostReason,
  parseAgent,
} from "./agent.ts";
import {
  RalphRunner,
  type RunCompleteReason,
  type StreamEvent,
} from "./runner.ts";

let dir: string;
let stubDir: string;
let configHome: string;
const saved = { path: process.env.PATH, xdg: process.env.XDG_CONFIG_HOME };

/** A `codex` script: `login status` exits with `$STUB_LOGIN` (default 0); `exec` records its argv and cwd, then prints `lines` */
async function stubCodex(lines: string[] = [], exitCode = 0, stderr = "") {
  await Bun.write(join(stubDir, "lines"), `${lines.join("\n")}\n`);
  await Bun.write(
    join(stubDir, "codex"),
    `#!/bin/sh
d="$(dirname "$0")"
if [ "$1" = "login" ]; then
  if [ -n "$STUB_HANG" ]; then exec sleep 30; fi
  if [ "\${STUB_LOGIN:-0}" != "0" ]; then echo "Not logged in"; fi
  exit "\${STUB_LOGIN:-0}"
fi
printf '%s\\n' "$@" > "$d/args"
pwd > "$d/cwd"
cat "$d/lines"
${stderr ? `echo '${stderr}' >&2` : ""}
exit ${exitCode}
`,
  );
  await chmod(join(stubDir, "codex"), 0o755);
}

const writeConfig = (config: Record<string, unknown>) =>
  Bun.write(join(dir, ".ml-ralph/config.json"), JSON.stringify(config));

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-agent-")));
  stubDir = await mkdtemp(join(tmpdir(), "ml-ralph-agent-stub-"));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-agent-config-"));
  await Bun.write(join(dir, ".ml-ralph/RALPH.md"), "# instructions");
  process.env.XDG_CONFIG_HOME = configHome;
});

afterEach(async () => {
  for (const [key, value] of [
    ["PATH", saved.path],
    ["XDG_CONFIG_HOME", saved.xdg],
  ] as const) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await Promise.all(
    [dir, stubDir, configHome].map((d) =>
      rm(d, { recursive: true, force: true }),
    ),
  );
});

describe("parseAgent and the agent command", () => {
  test("claude is the default; claude and codex are accepted; anything else is refused naming both", () => {
    expect(parseAgent(undefined)).toEqual({ ok: true, agent: "claude" });
    expect(parseAgent("codex")).toEqual({ ok: true, agent: "codex" });
    for (const bad of ["gpt", true, ""]) {
      const r = parseAgent(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.error).toContain('"claude"');
        expect(r.error).toContain('"codex"');
      }
    }
  });

  test("codex runs `codex exec --json` in its no-approval mode with the prompt; claude is unchanged", () => {
    expect(agentCommand("codex", "do it")).toEqual([
      "codex",
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
      "do it",
    ]);
    expect(agentCommand("claude", "do it")).toEqual([
      "claude",
      "--dangerously-skip-permissions",
      "--verbose",
      "-p",
      "do it",
      "--output-format",
      "stream-json",
    ]);
  });

  test("failure and no-cost messages name the agent, and a codex auth failure says so", () => {
    expect(agentFailure("claude", "boom")).toBe("Claude process failed: boom");
    expect(agentFailure("codex", "boom")).toBe("Codex process failed: boom");
    expect(
      agentFailure("codex", "unexpected status 401 Unauthorized: Missing"),
    ).toContain("codex is not authenticated (run `codex login`");
    // A failure that only mentions an API key, or authentication in passing, is not called an auth failure
    for (const other of [
      "Invalid API key format in config.toml: expected a string",
      "model gpt-x requires authentication scopes your plan lacks: 404 Not Found",
      "stream disconnected before completion",
    ]) {
      expect(agentFailure("codex", other)).toBe(
        `Codex process failed: ${other}`,
      );
    }
    for (const auth of ["Error: Not logged in", "403? no: 401 Unauthorized"]) {
      expect(agentFailure("codex", auth)).toContain("not authenticated");
    }
    expect(noCostReason("codex")).toContain("codex reports no cost");
    expect(noCostReason("claude")).toContain("total_cost_usd");
  });
});

describe("checkAgentStart", () => {
  const env = () => ({ PATH: stubDir });

  test("claude needs no check here (the setup checklist covers it)", async () => {
    await writeConfig({ max_usd: 5, sandbox: "docker" });
    expect(await checkAgentStart("claude", { projectPath: dir })).toBeNull();
  });

  test("a codex with a login passes", async () => {
    await stubCodex();
    expect(
      await checkAgentStart("codex", { projectPath: dir, env: env() }),
    ).toBeNull();
  });

  test("a missing codex binary is refused, naming it", async () => {
    const error = await checkAgentStart("codex", {
      projectPath: dir,
      env: env(),
    });
    expect(error).toContain("the codex CLI is not on PATH");
  });

  test("a codex that is not signed in is refused with what it said, unless CODEX_API_KEY is set", async () => {
    await stubCodex();
    const error = await checkAgentStart("codex", {
      projectPath: dir,
      env: { ...env(), STUB_LOGIN: "1" },
    });
    expect(error).toContain("codex is not signed in");
    expect(error).toContain("Not logged in");
    expect(error).toContain("codex login");
    expect(
      await checkAgentStart("codex", {
        projectPath: dir,
        env: { ...env(), STUB_LOGIN: "1", CODEX_API_KEY: "k" },
      }),
    ).toBeNull();
  });

  test("a login check that hangs is named as such, not as a missing login", async () => {
    await stubCodex();
    const error = await checkAgentStart("codex", {
      projectPath: dir,
      env: { PATH: `${stubDir}:/usr/bin:/bin`, STUB_HANG: "1" },
      loginTimeoutMs: 200,
    });
    expect(error).toContain("`codex login status` did not answer within 0.2 s");
    expect(error).not.toContain("not signed in");
  });

  test("max_usd is refused because Codex reports no cost; other caps are fine", async () => {
    await stubCodex();
    await writeConfig({ max_usd: 5 });
    const error = await checkAgentStart("codex", {
      projectPath: dir,
      env: env(),
    });
    expect(error).toContain("max_usd");
    expect(error).toContain("Codex reports no cost");
    await writeConfig({ max_wall_clock_minutes: 60, max_gpu_hours: 2 });
    expect(
      await checkAgentStart("codex", { projectPath: dir, env: env() }),
    ).toBeNull();
  });

  test("the Docker sandbox is refused, from the flag or from config.json; --sandbox none overrides config", async () => {
    await stubCodex();
    const viaFlag = await checkAgentStart("codex", {
      projectPath: dir,
      env: env(),
      sandbox: "docker",
    });
    expect(viaFlag).toContain("--sandbox docker");
    expect(viaFlag).toContain("only the claude CLI");
    await writeConfig({ sandbox: "docker" });
    expect(
      await checkAgentStart("codex", { projectPath: dir, env: env() }),
    ).toContain("--sandbox docker");
    expect(
      await checkAgentStart("codex", {
        projectPath: dir,
        env: env(),
        sandbox: "none",
      }),
    ).toBeNull();
  });
});

describe("the runner with --agent codex", () => {
  const run = async (
    extra: Partial<ConstructorParameters<typeof RalphRunner>[0]> = {},
  ) => {
    process.env.PATH = `${stubDir}:${saved.path}`;
    const completions: RunCompleteReason[] = [];
    const errors: string[] = [];
    const outputs: StreamEvent[] = [];
    const results: string[] = [];
    const runner = new RalphRunner({
      projectPath: dir,
      maxIterations: 1,
      agent: "codex",
      ...extra,
      onComplete: (r) => completions.push(r),
      onError: (e) => errors.push(e.message),
      onOutput: (e) => outputs.push(e),
      onIterationEnd: (_i, result) => results.push(result),
    });
    // A failed agent process is reported through onError, then thrown
    await runner.start().catch(() => undefined);
    return { completions, errors, outputs, results };
  };

  const logEvents = async () =>
    (await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);

  test("spawns codex exec in the project with the prompt and reads its events", async () => {
    await stubCodex([
      JSON.stringify({ type: "thread.started", thread_id: "t" }),
      JSON.stringify({ type: "some.future.event" }),
      JSON.stringify({
        type: "item.completed",
        item: {
          id: "c",
          type: "command_execution",
          command: "ls",
          exit_code: 0,
          status: "completed",
        },
      }),
      JSON.stringify({
        type: "item.completed",
        item: { id: "m", type: "agent_message", text: "<iteration_complete>" },
      }),
      JSON.stringify({ type: "turn.completed", usage: {} }),
    ]);
    const { completions, errors, outputs, results } = await run();
    expect(errors).toEqual([]);
    expect(completions).toEqual(["max_iterations"]);
    expect(results).toEqual(["<iteration_complete>"]);
    expect(outputs.filter((o) => o.type === "tool_call")).toMatchObject([
      { toolName: "Bash", content: "ls" },
    ]);

    const args = (await Bun.file(join(stubDir, "args")).text()).split("\n");
    expect(args.slice(0, 4)).toEqual([
      "exec",
      "--json",
      "--dangerously-bypass-approvals-and-sandbox",
      "--skip-git-repo-check",
    ]);
    expect(args[4]).toContain("Read .ml-ralph/RALPH.md for instructions.");
    expect((await Bun.file(join(stubDir, "cwd")).text()).trim()).toBe(dir);

    const warning = (await logEvents()).find(
      (e) => e.type === "budget_warning",
    );
    expect(warning?.reason).toContain("codex reports no cost");
    const reports = new Bun.Glob(".ml-ralph/reports/*/report.md");
    const [report] = await Array.fromAsync(reports.scan({ cwd: dir }));
    expect(await Bun.file(join(dir, report as string)).text()).toContain(
      "Agent: codex",
    );
  });

  test("a Codex tool call on the holdout ends the run with holdout_access", async () => {
    const sealed = await mkdtemp(join(tmpdir(), "ml-ralph-agent-sealed-"));
    try {
      await mkdir(join(configHome, "ml-ralph"), { recursive: true });
      await Bun.write(
        join(configHome, "ml-ralph/config.json"),
        JSON.stringify({ projects: { [dir]: { holdout_path: sealed } } }),
      );
      await stubCodex([
        JSON.stringify({
          type: "item.started",
          item: {
            id: "c",
            type: "command_execution",
            command: `bash -lc 'cat ${sealed}/holdout.csv'`,
            status: "in_progress",
          },
        }),
      ]);
      const { completions, errors } = await run();
      expect(errors).toEqual([]);
      expect(completions).toEqual(["holdout_access"]);
      expect((await logEvents()).at(-1)).toMatchObject({
        type: "holdout_access",
        tool: "Bash",
      });
    } finally {
      await rm(sealed, { recursive: true, force: true });
    }
  });

  test("a codex that exits on missing authentication fails with an error naming it", async () => {
    await stubCodex(
      [
        JSON.stringify({ type: "turn.started" }),
        JSON.stringify({
          type: "turn.failed",
          error: { message: "unexpected status 401 Unauthorized" },
        }),
      ],
      1,
    );
    const { errors, outputs } = await run();
    expect(errors.join("\n")).toContain(
      "Codex process failed: codex is not authenticated",
    );
    expect(errors.join("\n")).toContain("401 Unauthorized");
    expect(outputs.some((o) => o.type === "error")).toBe(true);
  });

  test("a transient error event earlier in the session is not reported as the cause of a crash", async () => {
    await stubCodex(
      [
        JSON.stringify({
          type: "error",
          message: "Reconnecting... 1/5 (401 Unauthorized)",
        }),
      ],
      1,
      "thread panicked: out of disk space",
    );
    const { errors } = await run();
    expect(errors.join("\n")).toContain(
      "Codex process failed: thread panicked: out of disk space",
    );
    expect(errors.join("\n")).not.toContain("Reconnecting");
  });

  test("claude's usage-limit message in a codex run fails the run instead of waiting for a reset", async () => {
    const limit = "You've hit your usage limit · resets 3pm (UTC)";
    await stubCodex(
      [
        JSON.stringify({
          type: "item.completed",
          item: { id: "m", type: "agent_message", text: limit },
        }),
      ],
      1,
      limit,
    );
    const waits: (number | null)[] = [];
    const { errors, outputs } = await run({
      onUsageLimit: (resetAt) => waits.push(resetAt),
      // a wait, if one started, would not end before the test timeout
      usageLimitResetAt: () => Date.now() + 60 * 60_000,
      usageLimitPollMs: 10,
    });
    expect(waits).toEqual([]);
    expect(errors.join("\n")).toContain("Codex process failed");
    expect(
      outputs.some((o) => String(o.content).includes("waiting until")),
    ).toBe(false);
  });
});
