/**
 * End-to-end check of operating ml-ralph from outside: the real CLI
 * (`init`, `approve`, `start`, `status`, `results`, `hint`, `stop`, `report`,
 * `logs`) and the real MCP server on stdio, driving a real background run in a
 * throwaway git project. `claude` is a stub script on PATH that acts as the
 * research agent (commit, eval, hand in a candidate) and as the verifier.
 *
 * Run: bun test tests/control.e2e.test.ts   (needs git and python on PATH)
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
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
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { runGit } from "../src/infrastructure/ralph/git.ts";

const CLI = join(import.meta.dir, "../src/index.tsx");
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
const EVALUATE = `import argparse, json
p = argparse.ArgumentParser()
p.add_argument("--candidate")
p.add_argument("--split")
p.add_argument("--seed")
a = p.parse_args()
print(json.dumps({"score": float(open(a.candidate).read())}))
`;

/** `claude -p ...` is the verifier (approves); anything else is the research agent */
const STUB_CLAUDE = `#!/bin/sh
if [ "$1" = "-p" ]; then
  cat > /dev/null
  printf '%s' '{"type":"result","result":"{\\"verdict\\":\\"approve\\",\\"checks\\":{\\"leakage\\":\\"pass\\",\\"protocol_change\\":\\"pass\\",\\"rubrics\\":\\"pass\\"},\\"reason\\":\\"fine\\"}","total_cost_usd":0.1}'
  exit 0
fi
I="$ML_RALPH_ITERATION"
printf '%s' "$4" > "$STUB_DIR/prompt-$I"
if [ -n "$STUB_SLEEP" ]; then sleep "$STUB_SLEEP"; fi
if [ -n "$STUB_RECORDS" ]; then
  printf '{"type":"assistant","message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"%s"}}]}}\n' "$XDG_CONFIG_HOME/ml-ralph/$STUB_RECORDS/0123456789abcdef/incumbent.json"
  exec sleep 60
fi
if [ "$STUB_TAMPER" = "$I" ]; then echo "# easier" >> .ml-ralph/eval/evaluate.py; fi
RESULT="<iteration_complete>"
SCORE=$(echo "$STUB_SCORES" | cut -d, -f"$I")
if [ -n "$SCORE" ]; then
  "$STUB_BUN" "$STUB_CLI" log hypothesis "{\\"id\\":\\"H-$I\\",\\"claim\\":\\"c\\",\\"expected_delta\\":0.1,\\"rubrics\\":[\\"r\\"],\\"kill_criterion\\":\\"k\\"}" >/dev/null
  echo "$SCORE" > cand.txt
  git add cand.txt
  git -c user.email=t@t -c user.name=t -c commit.gpgsign=false commit -q -m "iteration $I"
  OUT=$("$STUB_BUN" "$STUB_CLI" eval cand.txt)
  ID=$(echo "$OUT" | sed -n 's/^eval_id: //p')
  if [ -n "$STUB_REPORT" ]; then
    "$STUB_BUN" "$STUB_CLI" log experiment "{\\"name\\":\\"exp-$I\\",\\"hypothesis_id\\":\\"H-$I\\",\\"eval_id\\":\\"$ID\\",\\"metrics\\":{\\"auc\\":$STUB_REPORT},\\"observations\\":\\"o\\"}" >/dev/null
  fi
  RESULT="<iteration_complete> <candidate_complete eval_id=\\\\\\"$ID\\\\\\">"
fi
printf '{"type":"result","result":"%s","total_cost_usd":0.25}\\n' "$RESULT"
`;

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
  return r.out.trim();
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
    run: {
      state: string;
      end_reason?: string;
      iteration: number;
      pid?: number;
    };
    setup: { ready: boolean; checks: Array<{ id: string; status: string }> };
    budget: { usd_spent: number };
    next_step: string;
  };

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await probe();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${what}`);
}

const waitEnded = () =>
  waitFor("the run to end", async () => {
    const s = await status();
    return s.run.state === "ended" ? s : null;
  });

/** Bring the project from `init` to ready, the way the manual describes */
async function setUp() {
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
  await writeFile(join(dir, ".ml-ralph/eval/evaluate.py"), EVALUATE);
  await writeFile(join(dir, "cand.txt"), "0.5\n");
  await git("add", "-A");
  await git("commit", "-q", "-m", "baseline");
}

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-control-e2e-")));
  stubDir = await mkdtemp(join(tmpdir(), "ml-ralph-stub-"));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-config-"));
  await writeFile(join(stubDir, "claude"), STUB_CLAUDE);
  await chmod(join(stubDir, "claude"), 0o755);
  env = {
    ...(process.env as Record<string, string>),
    PATH: `${stubDir}:${process.env.PATH}`,
    XDG_CONFIG_HOME: configHome,
    STUB_DIR: stubDir,
    STUB_BUN: process.execPath,
    STUB_CLI: CLI,
  };
  delete env.ML_RALPH_ITERATION;
  delete env.ML_RALPH_WORKER;
  await git("init", "-q");
  expect((await cli(["init", "p"])).code).toBe(0);
});

afterEach(async () => {
  // A test that failed mid-run must not leave its background process behind
  await cli(["stop"]).catch(() => {
    // no run may be live, which is fine
  });
  await Promise.all(
    [dir, stubDir, configHome].map((d) =>
      rm(d, { recursive: true, force: true }),
    ),
  );
});

describe("operating a run from the CLI", () => {
  test("a tool call naming the runner's records ends the run with records_access, and a new start runs", async () => {
    await setUp();
    expect((await cli(["approve"])).code).toBe(0);
    const started = await cli(["start", "--max-iterations", "3"], {
      STUB_RECORDS: "records",
    });
    expect(started.code).toBe(0);

    const ended = await waitEnded();
    expect(ended.run.end_reason).toBe("records_access");
    expect(ended.run.iteration).toBe(1);
    expect(ended.next_step).toContain("records, locks or runs store");
    expect((await cli(["status"])).stdout).toContain("ended: records_access");
    expect((await cli(["report"])).stdout).toContain(
      "End reason: records_access",
    );

    const log = await readFile(join(dir, ".ml-ralph/log.jsonl"), "utf8");
    const access = log
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.type === "records_access");
    expect(access).toHaveLength(1);
    expect(access[0]).toMatchObject({
      tool: "Read",
      store: "records",
      iteration: 1,
    });
    expect(log).not.toContain(configHome);
    expect(log).not.toContain("0123456789abcdef");

    // The next start is not refused and runs to its limit
    const again = await cli(["start", "--max-iterations", "1"]);
    expect(again.stderr).toBe("");
    expect(again.code).toBe(0);
    const second = await waitEnded();
    expect(second.run.end_reason).toBe("max_iterations");
  }, 120_000);

  test("status walks the setup checklist; start refuses until the project is ready", async () => {
    let s = await status();
    expect(s.run.state).toBe("idle");
    expect(s.setup.ready).toBe(false);
    const missing = () =>
      s.setup.checks.filter((c) => c.status === "missing").map((c) => c.id);
    expect(missing()).toEqual([
      "git",
      "prd",
      "eval_script",
      "eval_contract",
      "prd_approved",
    ]);

    const refused = await cli(["start"]);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("not ready to run");

    // Approval is refused while the contract is incomplete
    const early = await cli(["approve"]);
    expect(early.code).toBe(1);
    expect(early.stderr).toContain("evaluate.py does not exist");

    await setUp();
    s = await status();
    expect(missing()).toEqual(["prd_approved"]);
    expect((await cli(["approve"])).code).toBe(0);
    s = await status();
    expect(s.setup.ready).toBe(true);
    expect(s.next_step).toContain("ml-ralph start");
  });

  test("a started run works in the background, and status, results, logs and report follow it to the end", async () => {
    await setUp();
    expect((await cli(["approve"])).code).toBe(0);

    const started = await cli(["start", "--max-iterations", "2"], {
      STUB_SCORES: "0.7,0.9",
      // The agent claims 0.9 for both experiments; only the second eval scored that
      STUB_REPORT: "0.9",
    });
    expect(started.stderr).toBe("");
    expect(started.code).toBe(0);
    expect(started.stdout).toContain("Run started in the background");

    // A second start is refused while the first is live, or finds it ended: never two runs
    const ended = await waitEnded();
    expect(ended.run.end_reason).toBe("max_iterations");
    expect(ended.run.iteration).toBe(2);
    // Two agent iterations and two verifier sessions
    expect(ended.budget.usd_spent).toBeCloseTo(0.7, 5);
    expect(ended.next_step).toContain("iteration limit");

    const results = JSON.parse((await cli(["results", "--json"])).stdout);
    expect(results.metric).toBe("auc");
    expect(results.baseline_score).toBe(0.5);
    expect(results.incumbent.mean).toBe(0.9);
    expect(results.best_eval.mean).toBe(0.9);
    expect(results.search_target_met).toBe(false);
    expect(results.evals.map((e: { mean: number }) => e.mean)).toEqual([
      0.9, 0.7,
    ]);
    expect(
      results.promotions.map((p: { verdict: string }) => p.verdict),
    ).toEqual(["promoted", "promoted"]);
    expect(results.report_path).toContain(".ml-ralph/reports/");
    // The agent's own numbers are never repeated; a disagreement with the runner's score is flagged
    expect(results.experiments).toEqual({ total: 2, without_runner_eval: 0 });
    expect(results.evals[0].experiment).toBe("exp-2");
    expect(results.evals[0].reported_mismatch).toBeUndefined();
    expect(results.evals[1].reported_mismatch).toBe(true);

    const text = (await cli(["results"])).stdout;
    expect(text).toContain("Incumbent   0.90000");
    expect(text).toContain("exp-1  (the agent reported a different number)");

    const report = await cli(["report"]);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain("End reason: max_iterations");

    const logs = (await cli(["logs", "-n", "100"])).stdout;
    expect(logs).toContain("Iteration 1");
    expect(logs).toContain("Iteration 2");

    const events = (await cli(["events", "--type", "promotion", "--json"]))
      .stdout;
    expect(JSON.parse(events)).toHaveLength(2);

    // The best commit is tagged, and the eval was locked at the first iteration
    expect(await git("tag", "--list", "ralph/best")).toBe("ralph/best");
    const after = await status();
    expect(after.setup.checks.find((c) => c.id === "eval_lock")?.status).toBe(
      "ok",
    );
  }, 120_000);

  test("a hint reaches the next prompt, a second start is refused, and stop ends the run with its report", async () => {
    await setUp();
    expect((await cli(["approve"])).code).toBe(0);
    const started = await cli(["start", "--max-iterations", "50"], {
      STUB_SLEEP: "1",
    });
    expect(started.code).toBe(0);

    const second = await cli(["start"]);
    expect(second.code).toBe(1);
    expect(second.stderr).toContain("a run is already active");

    expect((await cli(["hint", "try", "gradient", "boosting"])).code).toBe(0);
    await waitFor("the hint to reach a prompt", async () => {
      for (let i = 1; i <= 50; i++) {
        const prompt = await readFile(
          join(stubDir, `prompt-${i}`),
          "utf8",
        ).catch(() => null);
        if (prompt === null) return false;
        if (prompt.includes("try gradient boosting")) return true;
      }
      return false;
    });

    const stopped = await cli(["stop"]);
    expect(stopped.stderr).toBe("");
    expect(stopped.code).toBe(0);
    const s = await status();
    expect(s.run.state).toBe("ended");
    expect(s.run.end_reason).toBe("user_stopped");
    expect((await cli(["report"])).stdout).toContain("End reason: user_quit");

    // Nothing is left to stop; a hint now waits for the next run's first iteration
    expect((await cli(["stop"])).code).toBe(1);
    const queued = await cli(["hint", "start", "from", "stacking"]);
    expect(queued.code).toBe(0);
    expect(queued.stdout).toContain("first iteration of the next run");
    // continue starts the stopped run again with its settings; the hint reaches its first prompt
    const continued = await cli(["continue", "--max-iterations", "1"]);
    expect(continued.code).toBe(0);
    expect(continued.stdout).toContain("up to 1 iterations, 1 worker)");
    expect(continued.stdout).toContain("The last run ended: user_stopped");
    await waitFor("the queued hint to reach the first prompt", async () =>
      (
        await readFile(join(stubDir, "prompt-1"), "utf8").catch(() => "")
      ).includes("start from stacking"),
    );
  }, 120_000);

  test("a changed eval file pauses the run until the operator re-locks it", async () => {
    await setUp();
    expect((await cli(["approve"])).code).toBe(0);
    expect(
      (await cli(["start", "--max-iterations", "2"], { STUB_TAMPER: "1" }))
        .code,
    ).toBe(0);

    const paused = await waitFor("the pause", async () => {
      const s = await status();
      return s.run.state === "paused" ? s : null;
    });
    expect(paused.next_step).toContain("evaluate.py");
    expect(paused.next_step).toContain("ml-ralph contract relock");
    expect((await cli(["status"])).stdout).toContain(
      "Paused   locked eval file changed",
    );
    // The agent's iteration 2 has not started
    expect(await Bun.file(join(stubDir, "prompt-2")).exists()).toBe(false);

    expect((await cli(["contract", "maybe"])).code).toBe(1);
    expect((await cli(["contract", "relock"])).code).toBe(0);
    const ended = await waitEnded();
    expect(ended.run.end_reason).toBe("max_iterations");
    expect(await Bun.file(join(stubDir, "prompt-2")).exists()).toBe(true);
    const relocked = JSON.parse(
      (await cli(["events", "--type", "contract_relocked", "--json"])).stdout,
    );
    expect(relocked).toHaveLength(1);
    // Nothing is paused any more
    expect((await cli(["contract", "relock"])).code).toBe(1);
  }, 120_000);

  test("control is refused inside the run's own agent session", async () => {
    await setUp();
    const inside = { ML_RALPH_ITERATION: "1" };
    for (const args of [["approve"], ["start"], ["holdout", "set", "/tmp"]]) {
      const result = await cli(args, inside);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("agent session of a run");
    }
    // Reading is still allowed
    expect((await cli(["status"], inside)).code).toBe(0);
    expect((await status()).setup.ready).toBe(false);
  });

  test("holdout set stores the path outside the project and refuses one inside it", async () => {
    await setUp();
    const inside = await cli(["holdout", "set", join(dir, "cand.txt")]);
    expect(inside.code).toBe(1);
    expect(inside.stderr).toContain("inside the project directory");

    const holdout = join(configHome, "holdout.csv");
    await writeFile(holdout, "x\n");
    expect((await cli(["holdout", "set", holdout])).code).toBe(0);
    const s = await status();
    expect(s.setup.checks.find((c) => c.id === "holdout")?.status).toBe("ok");
    // The path is in the user-level config only
    const config = await readFile(
      join(configHome, "ml-ralph/config.json"),
      "utf8",
    );
    expect(config).toContain(holdout);
    expect((await cli(["status"])).stdout).not.toContain(holdout);
  });
});

describe("operating a run over MCP", () => {
  /**
   * A v2 SDK client talking to the real `ml-ralph mcp` process over stdio.
   * "modern" pins the 2026-07-28 revision; "legacy" opens with a 2025-era
   * `initialize`, as an older client would.
   */
  async function mcp(era: "modern" | "legacy" = "modern") {
    const client = new Client(
      { name: "e2e", version: "1.0.0" },
      era === "modern"
        ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
        : {},
    );
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [CLI, "mcp", "--project", dir],
        cwd: dir,
        env: env as Record<string, string>,
        stderr: "ignore",
      }),
    );
    const call = async (name: string, args: Record<string, unknown> = {}) => {
      const result = await client.callTool({ name, arguments: args });
      const [first] = result.content as Array<{ text: string }>;
      return { text: first?.text ?? "", isError: result.isError === true };
    };
    const read = async (uri: string) => {
      const { contents } = await client.readResource({ uri });
      return (contents[0] as { text?: string } | undefined)?.text ?? "";
    };
    return { client, call, read };
  }

  test("a client sets the project up, starts a run and reads verified results through tools and resources", async () => {
    await setUp();
    env.STUB_SCORES = "0.8";

    const session = await mcp("modern");
    expect(session.client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(session.client.getInstructions()).toContain("status");
    const { tools } = await session.client.listTools();
    expect(tools.map((t) => t.name)).toEqual([
      "status",
      "init",
      "approve",
      "set_holdout",
      "start",
      "continue",
      "stop",
      "hint",
      "results",
      "events",
      "output",
      "report",
      "reproduce",
      "jobs",
      "stop_job",
      "tail_job",
      "pods",
      "stop_pods",
      "snapshot",
      "board",
      "submit",
      "resolve_contract_change",
    ]);
    expect(await session.read("ml-ralph://manual")).toContain(
      "# Operating ml-ralph",
    );
    const prompt = await session.client.getPrompt({ name: "setup" });
    expect(JSON.stringify(prompt.messages)).toContain("setup.checks");

    // start before approval is a tool error that names the missing step
    const refused = await session.call("start");
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("ml-ralph approve");
    expect((await session.call("approve")).isError).toBe(false);
    const started = await session.call("start", { max_iterations: 1 });
    expect(started.isError).toBe(false);
    expect(JSON.parse(started.text).run.max_iterations).toBe(1);
    expect(JSON.parse((await session.call("status")).text).run.state).not.toBe(
      "idle",
    );
    await session.client.close();

    await waitEnded();
    // A 2025-era client sees the same server
    const after = await mcp("legacy");
    expect(after.client.getNegotiatedProtocolVersion()).not.toBe("2026-07-28");
    const results = JSON.parse((await after.call("results")).text);
    expect(results.incumbent.mean).toBe(0.8);
    expect((await after.call("report")).text).toContain(
      "End reason: max_iterations",
    );
    expect(JSON.parse(await after.read("ml-ralph://status")).run.state).toBe(
      "ended",
    );
    expect(
      await after
        .call("nope")
        .then((r) => r.isError)
        .catch(() => true),
    ).toBe(true);
    await after.client.close();
  }, 120_000);

  test("a completed run shows its completion in results, --json, the MCP tool and the resource, whatever the log line says", async () => {
    await setUp();
    const holdout = join(configHome, "holdout.csv");
    await writeFile(holdout, "x\n");
    expect((await cli(["holdout", "set", holdout])).code).toBe(0);
    expect((await cli(["approve"])).code).toBe(0);
    const started = await cli(["start", "--max-iterations", "3"], {
      STUB_SCORES: "0.995,0.995,0.995",
    });
    expect(started.code).toBe(0);
    const ended = await waitEnded();
    expect(ended.run.end_reason).toBe("completed");
    expect(ended.run.iteration).toBe(1);

    const logFile = join(dir, ".ml-ralph/log.jsonl");
    const log = await readFile(logFile, "utf8");
    const line = log
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .find((e) => e.type === "run_complete");
    if (!line) throw new Error("the runner logged no run_complete event");
    expect(line).toMatchObject({ search_score: 0.995, holdout_score: 0.995 });

    // Forged: other scores for the real eval, then an eval that never ran
    await writeFile(
      logFile,
      `${log.trimEnd()}\n${JSON.stringify({ ...line, holdout_score: 1 })}\n${JSON.stringify({ ...line, eval_id: "eval-forged" })}\n`,
    );

    expect((await cli(["results"])).stdout).toContain(
      "Completion  run_complete (search 0.995, holdout 0.995)",
    );
    const json = JSON.parse((await cli(["results", "--json"])).stdout);
    expect(json.completion).toEqual(line);
    const session = await mcp();
    const tool = JSON.parse((await session.call("results")).text);
    expect(tool.completion).toEqual(line);
    const resource = JSON.parse(await session.read("ml-ralph://results"));
    expect(resource.completion).toEqual(line);
    await session.client.close();
  }, 120_000);
});
