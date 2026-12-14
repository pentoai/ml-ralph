/**
 * Verifier results outside the project: a verified promotion through the real
 * verifyCandidate (stub `claude`) leaves only the verdict and a coded reason in
 * the project, the per-check results land in the runner's store where the TUI
 * reads them, and old in-project verifier output is named once and never read
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
  appendFile,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  stat,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getResults, readEvents } from "../src/infrastructure/control/ops.ts";
import { hashCandidate } from "../src/infrastructure/ralph/candidate-hash.ts";
import {
  type EvalLock,
  lockEvalContract,
  readEvalLock,
} from "../src/infrastructure/ralph/eval-lock.ts";
import type { PromotionDeps } from "../src/infrastructure/ralph/promotion.ts";
import { evalsDir } from "../src/infrastructure/ralph/records.ts";
import { RalphRunner } from "../src/infrastructure/ralph/runner.ts";
import { verifyCandidate } from "../src/infrastructure/ralph/verifier.ts";
import {
  LEGACY_VERIFIER_DIR,
  readVerifierRecords,
  takeIgnoredLegacyVerifier,
  verifierDir,
} from "../src/infrastructure/ralph/verifier-records.ts";
import { activityLines, verifierLines } from "../src/ui/view.ts";

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv_5fold",
  seeds: [0, 1, 2],
  protocol: "5-fold CV",
  success_threshold: 0.99,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 600,
  baseline_score: 0.8,
};
/** Text only the verifier writes: none of it may reach the project */
const CHECK_TEXT = [
  "REASON-SENTINEL",
  '"leakage":',
  '"protocol_change":',
  "raw_output",
];
const LEGACY_TEXT = "LEGACY-SENTINEL";

let dir: string;
let stubDir: string;
let lockFiles: EvalLock["files"];
let evalCounter = 0;
let baseSha: string;
let candidateSha: string;

function git(...args: string[]) {
  const proc = Bun.spawnSync(
    [
      "git",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      ...args,
    ],
    { cwd: dir },
  );
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString());
  return proc.stdout.toString().trim();
}

/** What the stub claude answers next */
async function verifierAnswers(verdict: "approve" | "reject") {
  const answer = {
    verdict,
    checks: {
      leakage: verdict === "approve" ? "pass" : "fail",
      protocol_change: "pass",
      rubrics: "pass",
    },
    reason: `REASON-SENTINEL ${verdict}: labels read from val.csv`,
  };
  await Bun.write(
    join(stubDir, "stdout"),
    JSON.stringify({
      type: "result",
      is_error: false,
      result: JSON.stringify(answer),
      total_cost_usd: 0.01,
    }),
  );
}

async function runnerEval(mean: number): Promise<string> {
  const id = `eval-ver-${++evalCounter}`;
  const root = join(await evalsDir(dir), id);
  await Bun.write(
    join(root, "metrics.json"),
    JSON.stringify({
      candidate_hash: await hashCandidate(join(dir, "train.py")),
      eval_id: id,
      contract_hash: lockFiles["contract.json"],
      evaluate_hash: lockFiles["evaluate.py"],
      candidate: "train.py",
      split: "cv_5fold",
      created_at: new Date().toISOString(),
      sha: candidateSha,
      status: "ok",
      scores: [{ seed: 0, score: mean }],
      mean,
      std: 0.004,
    }),
  );
  const event = {
    ts: new Date().toISOString(),
    type: "eval",
    eval_id: id,
    status: "ok",
    candidate: "train.py",
    sha: candidateSha,
    mean,
    std: 0.004,
  };
  await Bun.write(join(root, "event.json"), JSON.stringify(event));
  await appendFile(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify(event)}\n`,
  );
  return id;
}

class FakeRunner extends RalphRunner {
  prompts: string[] = [];
  constructor(
    config: ConstructorParameters<typeof RalphRunner>[0],
    private body: (i: number) => Promise<string>,
  ) {
    super(config);
  }
  protected override async runIteration(prompt: string): Promise<string> {
    this.prompts.push(prompt);
    return this.body(this.getCurrentIteration());
  }
}

const deps = (): Partial<PromotionDeps> => ({
  gitHead: async () => ({ ok: true, ref: candidateSha }),
  tagBest: async () => null,
  isAncestor: async () => true,
  // The real verifier, on real commits, with a stub claude
  verify: ({ incumbentRef: _incumbent, ...options }) =>
    verifyCandidate({
      ...options,
      candidateRef: candidateSha,
      baselineRef: baseSha,
      claudeBin: join(stubDir, "claude"),
    }),
});

async function run(
  maxIterations: number,
  body: (i: number) => Promise<string>,
) {
  const errors: string[] = [];
  const runner = new FakeRunner(
    {
      projectPath: dir,
      maxIterations,
      promotionDeps: deps(),
      onError: (e) => errors.push(e.message),
    },
    body,
  );
  await runner.start();
  return { errors, prompts: runner.prompts };
}

/** Every file under the project, .git included */
async function projectFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) out.push(...(await projectFiles(path)));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

/** Old verifier output an agent could have read: a file and a verdict event with checks */
async function plantLegacyVerifier() {
  await Bun.write(
    join(dir, LEGACY_VERIFIER_DIR, "v-old.json"),
    JSON.stringify({ id: "v-old", reason: LEGACY_TEXT }),
  );
  await appendFile(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify({
      ts: "2026-01-01T00:00:00.000Z",
      type: "verifier_verdict",
      id: "v-old",
      verdict: "reject",
      checks: { leakage: "fail", protocol_change: "pass", rubrics: "pass" },
      reason: LEGACY_TEXT,
      output_path: ".ml-ralph/verifier/v-old.json",
    })}\n`,
  );
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-verifier-records-"));
  stubDir = await mkdtemp(join(tmpdir(), "ml-ralph-verifier-stub-"));
  await Bun.write(
    join(stubDir, "claude"),
    `#!/bin/sh\ncat > /dev/null\ncat "$(dirname "$0")/stdout"\n`,
  );
  await chmod(join(stubDir, "claude"), 0o755);

  git("init", "-q");
  await Bun.write(join(dir, "train.py"), "# baseline\n");
  git("add", "train.py");
  git("commit", "-q", "-m", "baseline");
  baseSha = git("rev-parse", "HEAD");
  await Bun.write(join(dir, "train.py"), "# candidate\n");
  git("add", "train.py");
  git("commit", "-q", "-m", "candidate");
  candidateSha = git("rev-parse", "HEAD");

  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await Bun.write(join(dir, ".ml-ralph/RALPH.md"), "# ralph");
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved", problem: "Churn" }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(CONTRACT),
  );
  await Bun.write(join(dir, ".ml-ralph/eval/evaluate.py"), "print('x')\n");
  expect((await lockEvalContract(dir)).ok).toBe(true);
  const lock = await readEvalLock(dir);
  if (!lock) throw new Error("expected an eval lock");
  lockFiles = lock.files;
  await Bun.write(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify({
      ts: new Date().toISOString(),
      type: "hypothesis",
      id: "H-001",
      claim: "time features help",
      expected_delta: 0.03,
      rubrics: ["no test labels used"],
      kill_criterion: "no gain",
    })}\n`,
  );
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(stubDir, { recursive: true, force: true });
});

describe("a verified promotion keeps per-check results out of the project", () => {
  test("the project holds only verdicts and codes; the store and the TUI have the checks", async () => {
    const { errors, prompts } = await run(2, async (i) => {
      await verifierAnswers(i === 1 ? "reject" : "approve");
      const id = await runnerEval(i === 1 ? 0.85 : 0.86);
      return `<iteration_complete> <candidate_complete eval_id="${id}">`;
    });
    expect(errors).toEqual([]);

    const events = await readEvents(dir, { limit: 1000 });
    const verdicts = events.filter((e) => e.type === "verifier_verdict");
    expect(
      verdicts.map((e) => ({
        verdict: e.verdict,
        reason: e.reason,
        keys: Object.keys(e).sort(),
      })),
    ).toEqual([
      {
        verdict: "reject",
        reason: "checks_failed",
        keys: ["cost_usd", "reason", "ts", "type", "verdict", "verifier_id"],
      },
      {
        verdict: "approve",
        reason: "checks_passed",
        keys: ["cost_usd", "reason", "ts", "type", "verdict", "verifier_id"],
      },
    ]);
    const promotions = events.filter((e) => e.type === "promotion");
    expect(promotions.map((e) => e.verdict)).toEqual(["rejected", "promoted"]);
    // The agent's next prompt has the verdict and the code, nothing more
    expect(prompts[1]).toContain("Verifier verdict: reject - checks_failed");

    // Scan every file in the project tree, the report included
    const files = await projectFiles(dir);
    expect(files.some((f) => f.includes("/.ml-ralph/reports/"))).toBe(true);
    for (const file of files) {
      const text = await Bun.file(file).text();
      for (const needle of CHECK_TEXT) {
        if (text.includes(needle)) {
          throw new Error(`${file} contains verifier check text ${needle}`);
        }
      }
    }
    for (const prompt of prompts) {
      for (const needle of CHECK_TEXT) expect(prompt).not.toContain(needle);
    }

    // The report states verdict and reason only
    const [reportDir] = await readdir(join(dir, ".ml-ralph/reports"));
    const report = await Bun.file(
      join(dir, ".ml-ralph/reports", reportDir as string, "report.md"),
    ).text();
    expect(report).toContain(
      "- Incumbent verifier verdict: approve (checks_passed)",
    );

    // The checks are in the store, outside the project, where the TUI reads them
    expect((await verifierDir(dir)).startsWith(dir)).toBe(false);
    const records = await readVerifierRecords(dir);
    expect(records.map((r) => r.checks.leakage)).toEqual(["pass", "fail"]);
    expect(records[1]?.verifier_reason).toContain("REASON-SENTINEL");
    const tui = verifierLines(records).map((l) => l.text);
    expect(tui[1]).toBe("Verifier checks (newest first)");
    expect(tui[2]).toBe(
      "approve H-001  leakage ✓  protocol_change ✓  rubrics ✓",
    );
    expect(tui[3]).toContain("REASON-SENTINEL approve");
    expect(tui[4]).toBe(
      "reject  H-001  leakage ✗  protocol_change ✓  rubrics ✓",
    );
    // `ml-ralph results` (which the agent may run) has none of it
    expect(JSON.stringify(await getResults(dir))).not.toContain(
      "REASON-SENTINEL",
    );
  });
});

describe("verifier output from before the store", () => {
  test("is named once, never read, and left in place", async () => {
    await plantLegacyVerifier();
    const legacyFile = join(dir, LEGACY_VERIFIER_DIR, "v-old.json");
    const before = await stat(legacyFile);
    const opened: string[] = [];
    const realFile = Bun.file;
    const spy = spyOn(Bun, "file").mockImplementation(((
      path: Parameters<typeof Bun.file>[0],
      options?: Parameters<typeof Bun.file>[1],
    ) => {
      opened.push(String(path));
      return realFile(path, options);
    }) as typeof Bun.file);
    let prompts: string[];
    try {
      ({ prompts } = await run(1, async () => {
        await verifierAnswers("approve");
        const id = await runnerEval(0.86);
        return `<iteration_complete> <candidate_complete eval_id="${id}">`;
      }));
      // Every reader of verifier results skips them
      const records = await readVerifierRecords(dir);
      expect(records.map((r) => r.id)).not.toContain("v-old");
      const events = await readEvents(dir, { limit: 1000 });
      expect(JSON.stringify(events)).not.toContain(LEGACY_TEXT);
      expect(
        activityLines(events)
          .map((l) => l.text)
          .join("\n"),
      ).not.toContain(LEGACY_TEXT);
      expect(
        verifierLines(records)
          .map((l) => l.text)
          .join("\n"),
      ).not.toContain(LEGACY_TEXT);
    } finally {
      spy.mockRestore();
    }
    expect(opened.filter((p) => p.includes(LEGACY_VERIFIER_DIR))).toEqual([]);
    for (const prompt of prompts) expect(prompt).not.toContain(LEGACY_TEXT);
    const [reportDir] = await readdir(join(dir, ".ml-ralph/reports"));
    expect(
      await Bun.file(
        join(dir, ".ml-ralph/reports", reportDir as string, "report.md"),
      ).text(),
    ).not.toContain(LEGACY_TEXT);

    // Left untouched
    expect(await Bun.file(legacyFile).text()).toContain(LEGACY_TEXT);
    expect((await stat(legacyFile)).mtimeMs).toBe(before.mtimeMs);
    const log = await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text();
    expect(log).toContain(LEGACY_TEXT);

    // One notice, naming them
    const notices = (await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text())
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>)
      .filter((e) => e.type === "verifier_records_ignored");
    expect(notices).toHaveLength(1);
    expect(notices[0]).toMatchObject({
      files: [LEGACY_VERIFIER_DIR],
      events: 1,
    });
    await run(1, async () => "<iteration_complete>");
    const again = (await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text())
      .split("\n")
      .filter((l) => l.includes('"verifier_records_ignored"'));
    expect(again).toHaveLength(1);
  });

  test("a project without old verifier output gets no notice", async () => {
    await run(1, async () => "<iteration_complete>");
    expect(await takeIgnoredLegacyVerifier(dir)).toBeNull();
    const log = await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text();
    expect(log).not.toContain("verifier_records_ignored");
  });
});
