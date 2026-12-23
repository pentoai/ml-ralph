/**
 * End-to-end check of `--agent` with ACP agents: the real CLI and a real
 * background run. The ACP agent is tests/fixtures/stub-acp.ts and `claude` a
 * stub on PATH. Covers a run on an ACP agent (status, report, continue), the
 * move to the next agent at a usage limit, the holdout guard, and the
 * start-time refusals.
 *
 * Run: bun test tests/acp.e2e.test.ts   (needs git on PATH)
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../src/infrastructure/ralph/git.ts";

const CLI = join(import.meta.dir, "../src/index.tsx");
const STUB = Bun.fileURLToPath(import.meta.resolve("./fixtures/stub-acp.ts"));
const ACP = `acp:${process.execPath} ${STUB}`;

/** At its limit for good when STUB_LIMIT is set; counts its iterations */
const STUB_CLAUDE = `#!/bin/sh
echo claude >> "$STUB_ACP_LOG"
if [ -n "$STUB_LIMIT" ]; then
  echo '{"type":"assistant","message":{"content":[{"type":"text","text":"You have hit your 5-hour limit · resets 6:50am (UTC)"}]}}'
  exit 1
fi
echo '{"type":"result","result":"<iteration_complete>","total_cost_usd":0.1}'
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

let root: string;
let dir: string;
let env: Record<string, string>;

const git = async (...args: string[]) => {
  const id = ["user.email=t@t", "user.name=t", "commit.gpgsign=false"];
  const r = await runGit(dir, [...id.flatMap((c) => ["-c", c]), ...args]);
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

async function waitEnded() {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const { run } = JSON.parse((await cli(["status", "--json"])).stdout);
    if (run.state === "ended") return run;
    await Bun.sleep(100);
  }
  throw new Error("timed out waiting for the run to end");
}

/** One line per agent process that ran: "claude", or the ACP stub's mode and cwd */
const ran = async () =>
  (await readFile(env.STUB_ACP_LOG as string, "utf8").catch(() => ""))
    .split("\n")
    .filter(Boolean);

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-acp-e2e-")));
  dir = join(root, "project");
  const bin = join(root, "bin");
  await Promise.all([
    mkdir(join(dir, ".ml-ralph/eval"), { recursive: true }),
    mkdir(bin),
  ]);
  await writeFile(join(bin, "claude"), STUB_CLAUDE);
  await chmod(join(bin, "claude"), 0o755);
  env = {
    ...(process.env as Record<string, string>),
    PATH: `${bin}:${process.env.PATH}`,
    XDG_CONFIG_HOME: join(root, "config"),
    STUB_ACP_LOG: join(root, "ran"),
    STUB_ACP: "ok",
  };
  delete env.ML_RALPH_ITERATION;
  delete env.ML_RALPH_WORKER;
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
  await writeFile(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(CONTRACT),
  );
  await writeFile(
    join(dir, ".ml-ralph/eval/evaluate.py"),
    "print('{\"score\": 0.5}')\n",
  );
  await git("init", "-q");
  expect((await cli(["init", "p"])).code).toBe(0);
  await git("add", "-A");
  await git("commit", "-q", "-m", "baseline");
  expect((await cli(["approve"])).code).toBe(0);
});

afterEach(async () => {
  await cli(["stop"]);
  await rm(root, { recursive: true, force: true });
});

test("a run on an ACP agent; status, report and continue carry the agent", async () => {
  const started = await cli(["start", "--agent", ACP, "--max-iterations", "1"]);
  expect(started.stderr).toBe("");
  expect(await waitEnded()).toMatchObject({
    end_reason: "max_iterations",
    agent: ACP,
  });
  expect(await ran()).toEqual([`ok ${dir}`]);
  expect((await cli(["report"])).stdout).toContain(`Agent: ${ACP}`);
  const logs = (await cli(["logs", "-n", "50"])).stdout;
  expect(logs).toContain("→ echo hi");
  expect(logs).toContain("done <iteration_complete>");

  const continued = await cli(["continue", "--max-iterations", "1"]);
  expect(continued.stdout).toContain(`agent ${ACP}`);
  await waitEnded();
  expect(await ran()).toHaveLength(2);
});

test("claude at its usage limit hands the iteration to the next agent, which keeps the run", async () => {
  const agents = `claude,${ACP}`;
  await cli(["start", "--agent", agents, "--max-iterations", "2"], {
    STUB_LIMIT: "1",
  });
  expect(await waitEnded()).toMatchObject({
    end_reason: "max_iterations",
    agent: agents,
  });
  // claude is asked once: until its reset, iteration 2 goes straight to the next agent
  expect(await ran()).toEqual(["claude", `ok ${dir}`, `ok ${dir}`]);
  expect((await cli(["logs", "-n", "50"])).stdout).toContain(
    "iteration 1 runs again on acp:",
  );
});

test("the holdout guard ends a run whose ACP agent names the holdout", async () => {
  const holdout = join(root, "sealed.csv");
  await writeFile(holdout, "x\n");
  expect((await cli(["holdout", "set", holdout])).code).toBe(0);
  await cli(["start", "--agent", ACP, "--max-iterations", "1"], {
    STUB_ACP: "holdout",
    STUB_HOLDOUT: holdout,
  });
  expect((await waitEnded()).end_reason).toBe("holdout_access");
});

test("an unknown, signed-out or misconfigured agent is refused before a run starts", async () => {
  const [unknown, out, docker, internal] = await Promise.all([
    cli(["start", "--agent", "gpt"]),
    cli(["start", "--agent", ACP], { STUB_ACP: "signed-out" }),
    cli(["start", "--agent", ACP, "--sandbox", "docker"]),
    cli(["_run", dir, "--agent", "gpt"]),
  ]);
  expect(unknown.stderr).toContain("--agent takes one or more of claude");
  expect(out.stderr).toContain("not signed in");
  expect(docker.stderr).toContain("cannot run with --sandbox docker");
  expect(internal.code).toBe(1);
  expect(await ran()).toEqual([]);
});
