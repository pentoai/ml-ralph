/**
 * End-to-end check of `--agent codex` with the real CLI and a real background
 * run: `codex` is a stub script on PATH that prints `codex exec --json`
 * events; `claude` is a stub too, since the setup checklist (and the
 * verifier) still need it. Covers start, status, report and continue, and the
 * start-time refusals (unknown agent, max_usd, the Docker sandbox, no login).
 *
 * Run: bun test tests/codex.e2e.test.ts   (needs git on PATH)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/infrastructure/ralph/git.ts";

const CLI = join(import.meta.dir, "../src/index.tsx");

const STUB_CLAUDE = `#!/bin/sh
echo '{"type":"result","result":"<iteration_complete>","total_cost_usd":0.1}'
`;

/** `login status` exits $STUB_LOGIN (default 0); `exec` appends its cwd and argv to a file and prints one turn */
const STUB_CODEX = `#!/bin/sh
if [ "$1" = "login" ]; then
  [ "\${STUB_LOGIN:-0}" = "0" ] || echo "Not logged in"
  exit "\${STUB_LOGIN:-0}"
fi
echo "$(pwd) $1 $2 $3" >> "$STUB_DIR/codex-calls"
echo '{"type":"thread.started","thread_id":"t"}'
echo '{"type":"turn.started"}'
echo '{"type":"item.completed","item":{"id":"r","type":"reasoning","text":"thinking"}}'
echo '{"type":"item.started","item":{"id":"c","type":"command_execution","command":"ls","status":"in_progress"}}'
echo '{"type":"item.completed","item":{"id":"c","type":"command_execution","command":"ls","exit_code":0,"status":"completed"}}'
echo '{"type":"item.completed","item":{"id":"m","type":"agent_message","text":"done <iteration_complete>"}}'
echo '{"type":"turn.completed","usage":{"input_tokens":1,"output_tokens":1}}'
`;

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv",
  seeds: [0],
  protocol: "the candidate is a file holding the score",
  success_threshold: 0.99,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 30,
  baseline_score: 0.5,
};

let dir: string;
let stubDir: string;
let configHome: string;
let env: Record<string, string>;

const git = async (...args: string[]) => {
  const r = await runGit(dir, [
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  expect(r.code).toBe(0);
};

async function cli(args: string[], extraEnv: Record<string, string> = {}) {
  const proc = Bun.spawn([process.execPath, CLI, ...args], {
    cwd: dir,
    env: { ...env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}

const status = async () =>
  JSON.parse((await cli(["status", "--json"])).stdout) as {
    run: { state: string; end_reason?: string; agent?: string };
  };

async function waitEnded() {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const s = await status();
    if (s.run.state === "ended") return s;
    await Bun.sleep(100);
  }
  throw new Error("timed out waiting for the run to end");
}

const calls = async () =>
  (
    await Bun.file(join(stubDir, "codex-calls"))
      .text()
      .catch(() => "")
  )
    .trim()
    .split("\n")
    .filter(Boolean);

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-codex-e2e-")));
  stubDir = await mkdtemp(join(tmpdir(), "ml-ralph-codex-stub-"));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-codex-config-"));
  for (const [name, body] of [
    ["claude", STUB_CLAUDE],
    ["codex", STUB_CODEX],
  ] as const) {
    await writeFile(join(stubDir, name), body);
    await chmod(join(stubDir, name), 0o755);
  }
  env = {
    ...(process.env as Record<string, string>),
    PATH: `${stubDir}:${process.env.PATH}`,
    XDG_CONFIG_HOME: configHome,
    STUB_DIR: stubDir,
  };
  delete env.ML_RALPH_ITERATION;
  delete env.ML_RALPH_WORKER;
  delete env.CODEX_API_KEY;
  await git("init", "-q");
  expect((await cli(["init", "p"])).code).toBe(0);
  await writeFile(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({
      project: "p",
      status: "draft",
      problem: "predict y",
      goal: "auc 0.99",
      success_criteria: ["auc >= 0.99"],
      constraints: [],
      scope: { in: [], out: [] },
    }),
  );
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await writeFile(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(CONTRACT),
  );
  await writeFile(
    join(dir, ".ml-ralph/eval/evaluate.py"),
    "print('{\"score\": 0.5}')\n",
  );
  await git("add", "-A");
  await git("commit", "-q", "-m", "baseline");
  expect((await cli(["approve"])).code).toBe(0);
});

afterEach(async () => {
  await cli(["stop"]).catch(() => {
    // no run may be live, which is fine
  });
  await Promise.all(
    [dir, stubDir, configHome].map((d) =>
      rm(d, { recursive: true, force: true }),
    ),
  );
});

describe("ml-ralph start --agent codex", () => {
  test("runs codex exec in the project; status, report and continue carry the agent", async () => {
    const started = await cli([
      "start",
      "--agent",
      "codex",
      "--max-iterations",
      "1",
    ]);
    expect(started.stderr).toBe("");
    expect(started.stdout).toContain("agent codex");
    const ended = await waitEnded();
    expect(ended.run).toMatchObject({
      end_reason: "max_iterations",
      agent: "codex",
    });
    expect(await calls()).toEqual([
      `${dir} exec --json --dangerously-bypass-approvals-and-sandbox`,
    ]);
    expect((await cli(["status"])).stdout).toContain("(agent codex)");
    expect((await cli(["report"])).stdout).toContain("Agent: codex");
    // The tool call and the text came through; the reasoning item did not
    const logs = (await cli(["logs", "-n", "50"])).stdout;
    expect(logs).toContain("ls");
    expect(logs).toContain("done <iteration_complete>");
    expect(logs).not.toContain("thinking");

    const continued = await cli(["continue", "--max-iterations", "1"]);
    expect(continued.stderr).toBe("");
    expect(continued.stdout).toContain("agent codex");
    expect((await waitEnded()).run.agent).toBe("codex");
    expect(await calls()).toHaveLength(2);
  });

  test("the default agent is still claude", async () => {
    expect((await cli(["start", "--max-iterations", "1"])).code).toBe(0);
    expect((await waitEnded()).run.agent).toBe("claude");
    expect(await calls()).toEqual([]);
  });

  test("an unknown agent, max_usd, the Docker sandbox and a missing login are refused at start", async () => {
    const unknown = await cli(["start", "--agent", "gemini"]);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('--agent must be "claude" or "codex"');

    const docker = await cli([
      "start",
      "--agent",
      "codex",
      "--sandbox",
      "docker",
    ]);
    expect(docker.code).toBe(1);
    expect(docker.stderr).toContain("cannot run with --sandbox docker");

    const noLogin = await cli(["start", "--agent", "codex"], {
      STUB_LOGIN: "1",
    });
    expect(noLogin.code).toBe(1);
    expect(noLogin.stderr).toContain("codex is not signed in");

    await writeFile(
      join(dir, ".ml-ralph/config.json"),
      JSON.stringify({ max_usd: 5 }),
    );
    const usd = await cli(["start", "--agent", "codex"]);
    expect(usd.code).toBe(1);
    expect(usd.stderr).toContain("Codex reports no cost");
    expect(await calls()).toEqual([]);
    expect((await status()).run.state).toBe("idle");
  });

  test("the internal _run entry refuses an invalid --agent or --sandbox instead of falling back", async () => {
    for (const flags of [
      ["--agent", "gpt"],
      ["--sandbox", "podman"],
    ]) {
      const r = await cli(["_run", dir, "--max-iterations", "1", ...flags]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(flags[0] as string);
    }
    expect(await calls()).toEqual([]);
    expect((await status()).run.state).toBe("idle");
  });
});
