/**
 * Ablation phase against a real git repository: commits are made inside the
 * fake agent iteration, the runner promotes them with a stubbed verifier and
 * holdout, and the phase reverts them in a worktree with the real evaluator.
 * Needs git and python on PATH.
 */

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { lstatSync, readdirSync, readlinkSync } from "node:fs";
import * as fsPromises from "node:fs/promises";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runAblationPhase, runAblations } from "./ablation.ts";
import { readLockedEval, scoreCandidate } from "./eval-command.ts";
import { lockEvalContract } from "./eval-lock.ts";
import { runGit } from "./git.ts";
import type { PromotionDeps } from "./promotion.ts";
import { auditClaims } from "./report.ts";
import { RalphRunner, type RunCompleteReason } from "./runner.ts";
import { withSnapshot } from "./snapshot.ts";

const EVALUATE = `import argparse, json, os
p = argparse.ArgumentParser()
p.add_argument("--candidate"); p.add_argument("--split"); p.add_argument("--seed")
a = p.parse_args()
total = 0.0
for name in sorted(os.listdir(a.candidate)):
    with open(os.path.join(a.candidate, name)) as f:
        total += float(f.read().strip())
print(json.dumps({"score": total}))
`;

const contract = (success: number) => ({
  primary_metric: "auc",
  direction: "max",
  search_split: "cv",
  seeds: [0, 1],
  protocol: "cv",
  success_threshold: success,
  holdout_gap_threshold: 0.5,
  eval_timeout_seconds: 60,
  baseline_score: 0.1,
});

let dir: string;

const git = async (...args: string[]) => {
  const r = await runGit(dir, [
    "-c",
    "user.name=t",
    "-c",
    "user.email=t@t",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  if (r.code !== 0) throw new Error(`git ${args.join(" ")}: ${r.err}`);
  return r.out.trim();
};

async function commitFile(name: string, text: string) {
  await Bun.write(join(dir, "feat", name), `${text}\n`);
  await git("add", "feat");
  await git("commit", "-m", `change ${name} ${text}`);
}

const events = async (type: string) =>
  (await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text())
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.type === type);

const reportText = async () => {
  const [runId] = await readdir(join(dir, ".ml-ralph/reports"));
  return Bun.file(
    join(dir, ".ml-ralph/reports", runId ?? "", "report.md"),
  ).text();
};

/** EVALUATE plus a weight read from the untracked data/ directory next to the candidate */
const DATA_EVALUATE = `${EVALUATE.replace("print(", "with open(os.path.join(a.candidate, '..', 'data', 'w.txt')) as f:\n    total += float(f.read().strip())\nprint(")}`;

async function setup(opts: {
  success: number;
  maxAblations?: number;
  config?: Record<string, unknown>;
  evaluate?: string;
}) {
  dir = await mkdtemp(join(tmpdir(), "ml-ralph-ablation-"));
  await mkdir(join(dir, ".ml-ralph/eval"), { recursive: true });
  await mkdir(join(dir, "feat"), { recursive: true });
  await git("init", "-q");
  await Bun.write(join(dir, ".gitignore"), ".ml-ralph/\ndata/\n.venv/\n");
  await Bun.write(join(dir, "feat/base.txt"), "0.5\n");
  await git("add", ".");
  await git("commit", "-m", "baseline");
  await Bun.write(join(dir, ".ml-ralph/RALPH.md"), "# ralph");
  await Bun.write(
    join(dir, ".ml-ralph/prd.json"),
    JSON.stringify({ project: "p", status: "approved" }),
  );
  await Bun.write(
    join(dir, ".ml-ralph/eval/contract.json"),
    JSON.stringify(contract(opts.success)),
  );
  await Bun.write(
    join(dir, ".ml-ralph/eval/evaluate.py"),
    opts.evaluate ?? EVALUATE,
  );
  expect((await lockEvalContract(dir)).ok).toBe(true);
  await Bun.write(
    join(dir, ".ml-ralph/log.jsonl"),
    `${JSON.stringify({
      ts: new Date().toISOString(),
      type: "hypothesis",
      id: "H-001",
      claim: "claim",
      expected_delta: 0.1,
      rubrics: ["no test labels used"],
      kill_criterion: "no gain",
    })}\n`,
  );
  const config = {
    ...(opts.maxAblations !== undefined
      ? { max_ablations: opts.maxAblations }
      : {}),
    ...opts.config,
  };
  await Bun.write(join(dir, ".ml-ralph/config.json"), JSON.stringify(config));
}

const verifyStub =
  (cost?: number): PromotionDeps["verify"] =>
  async () => ({
    id: "v",
    verdict: "approve",
    reason: "checks_passed",
    feedback: "approve",
    ...(cost !== undefined ? { costUsd: cost } : {}),
  });

class FakeRunner extends RalphRunner {
  constructor(
    config: ConstructorParameters<typeof RalphRunner>[0],
    private body: () => Promise<string>,
  ) {
    super(config);
  }
  protected override async runIteration(): Promise<string> {
    return this.body();
  }
}

/** Run one iteration that commits `edits`, evals the result and hands it in */
async function runWith(
  edits: Array<[string, string]>,
  verifierCost?: number,
  maxIterations = 1,
  afterEval?: (runner: RalphRunner) => void,
) {
  const completions: RunCompleteReason[] = [];
  const errors: string[] = [];
  let first = true;
  const runner: FakeRunner = new FakeRunner(
    {
      projectPath: dir,
      maxIterations,
      promotionDeps: { verify: verifyStub(verifierCost) },
      completionDeps: {
        scoreHoldout: async (id) => ({
          ok: true,
          evalId: id,
          searchScore: 1,
          holdoutScore: 1,
          holdoutGap: 0,
          threshold: 0.5,
          blocked: false,
          alreadyScored: false,
        }),
        readHoldoutPath: async () => ({
          ok: true,
          path: "/sealed/h.csv",
          realPath: "/sealed/h.csv",
        }),
      },
      onComplete: (r) => completions.push(r),
      onError: (e) => errors.push(e.message),
    },
    async () => {
      if (!first) return "<iteration_complete>";
      first = false;
      for (const [name, text] of edits) await commitFile(name, text);
      const locked = await readLockedEval(dir);
      if (!locked.ok) throw new Error(locked.error);
      const sha = await git("rev-parse", "HEAD");
      const res = await scoreCandidate({
        projectDir: dir,
        locked,
        sha,
        candidatePath: join(dir, "feat"),
        python: "python3",
      });
      afterEval?.(runner);
      return `<candidate_complete eval_id="${res.metrics?.eval_id}">`;
    },
  );
  await runner.start();
  expect(errors).toEqual([]);
  return { completions };
}

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("ablation phase after a completed run", () => {
  test("reverts each commit, logs one ablation event each, caps at max_ablations, leaves ralph/best alone", async () => {
    await setup({ success: 1.0, maxAblations: 2 });
    const { completions } = await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
      ["c.txt", "0.3"],
    ]);
    expect(completions).toEqual(["completed"]);
    const best = await git("rev-parse", "ralph/best");
    expect(best).toBe(await git("rev-parse", "HEAD"));

    const log = await events("ablation");
    const commits = (await git("rev-list", "--reverse", "HEAD~3..HEAD")).split(
      "\n",
    );
    expect(log.map((e) => e.reverted_sha)).toEqual(commits);
    expect(log.map((e) => e.status)).toEqual(["ok", "ok", "skipped"]);
    expect(log[2].reason).toBe("cap");
    // Best scores 1.1; reverting a (0.1) or b (0.2) leaves 1.0 and 0.9
    expect(log[0].mean).toBeCloseTo(1.0);
    expect(log[1].mean).toBeCloseTo(0.9);
    expect(log[0].std).toBe(0);
    const evals = await events("eval");
    for (const e of log.slice(0, 2)) {
      expect(evals.some((x) => x.eval_id === e.eval_id)).toBe(true);
    }

    const report = await reportText();
    expect(report).toContain("## Ablations");
    expect(report).toContain("skipped: cap");
    expect(report).toContain(`[eval:${log[0].eval_id}]`);
    expect(
      auditClaims(
        report,
        await Bun.file(join(dir, ".ml-ralph/log.jsonl")).text(),
      ),
    ).toEqual([]);

    // The tag, the checked-out commit and the tree are untouched; the worktree is gone
    expect(await git("rev-parse", "ralph/best")).toBe(best);
    expect(await git("rev-parse", "HEAD")).toBe(best);
    expect(await git("status", "--porcelain")).toBe("");
    expect((await git("worktree", "list")).split("\n")).toHaveLength(1);
    expect(await events("promotion")).toHaveLength(1);
  });

  test("max_ablations 0 logs nothing and the report says so", async () => {
    await setup({ success: 1.0, maxAblations: 0 });
    await runWith([["a.txt", "0.6"]]);
    expect(await events("ablation")).toEqual([]);
    expect(await reportText()).toContain("Ablations disabled");
  });

  test("an invalid max_ablations stops the run at start", async () => {
    await setup({ success: 1.0, maxAblations: -1 });
    const errors: string[] = [];
    const runner = new FakeRunner(
      {
        projectPath: dir,
        maxIterations: 1,
        onError: (e) => errors.push(e.message),
      },
      async () => "x",
    );
    await runner.start();
    expect(errors[0]).toContain("max_ablations");
  });

  test("ralph/best equal to the baseline: no events, report says nothing to ablate", async () => {
    await setup({ success: 0.4 });
    const { completions } = await runWith([]);
    expect(completions).toEqual(["completed"]);
    expect(await events("ablation")).toEqual([]);
    expect(await reportText()).toContain("No promoted changes to ablate");
  });

  test("a revert that conflicts is a failed row and the rest still run", async () => {
    await setup({ success: 1.0 });
    // b edits the file a created, so reverting a cannot apply cleanly
    await runWith([
      ["a.txt", "0.1"],
      ["a.txt", "0.15"],
      ["c.txt", "0.4"],
    ]);
    const log = await events("ablation");
    expect(log.map((e) => e.status)).toEqual(["failed", "ok", "ok"]);
    expect(log[0].reason).toContain("revert did not apply cleanly");
    expect(log[0].eval_id).toBeUndefined();
    expect(await reportText()).toContain(
      "failed: revert did not apply cleanly",
    );
  });

  test("an exhausted budget skips every ablation and the report is still written", async () => {
    await setup({
      success: 1.0,
      config: { max_usd: 1 },
    });
    // The verifier's cost passes max_usd before the phase starts
    const { completions } = await runWith(
      [
        ["a.txt", "0.1"],
        ["b.txt", "0.2"],
        ["c.txt", "0.3"],
      ],
      5,
    );
    expect(completions).toEqual(["completed"]);
    const log = await events("ablation");
    expect(log.map((e) => `${e.status}:${e.reason}`)).toEqual([
      "skipped:budget",
      "skipped:budget",
      "skipped:budget",
    ]);
    expect(await reportText()).toContain("skipped: budget");
  });

  test("a run that ends without completing runs no ablations", async () => {
    await setup({ success: 5 });
    const { completions } = await runWith([["a.txt", "0.1"]]);
    expect(completions).toEqual(["max_iterations"]);
    expect(await events("ablation")).toEqual([]);
    expect(await reportText()).not.toContain("Ablations");
  });
});

describe("endings that are not a completion run no ablations", () => {
  const edits: Array<[string, string]> = [
    ["a.txt", "0.1"],
    ["b.txt", "0.2"],
    ["c.txt", "0.3"],
  ];

  test("budget_exhausted", async () => {
    await setup({ success: 1.0, config: { max_usd: 1 } });
    // A recorded spend over max_usd ends the run at its first check
    await mkdir(join(dir, ".ml-ralph/budget"), { recursive: true });
    await Bun.write(
      join(dir, ".ml-ralph/budget/run.json"),
      `${JSON.stringify({ run_id: "spent" })}\n`,
    );
    await Bun.write(
      join(dir, ".ml-ralph/log.jsonl"),
      `${JSON.stringify({ type: "budget_status", run_id: "spent", iteration: 1, usd_spent: 2, elapsed_minutes: 1 })}\n`,
    );
    const { completions } = await runWith(edits);
    expect(completions).toEqual(["budget_exhausted"]);
    expect(await events("budget_exhausted")).toHaveLength(1);
    expect(await events("ablation")).toEqual([]);
    expect(await reportText()).not.toContain("Ablations");
  });

  test("holdout_access", async () => {
    await setup({ success: 1.0 });
    const { completions } = await runWith(edits, undefined, 1, (runner) => {
      (runner as unknown as { holdoutAccess: unknown }).holdoutAccess = {
        toolName: "Bash",
      };
    });
    expect(completions).toEqual(["holdout_access"]);
    expect(await events("holdout_access")).toHaveLength(1);
    expect(await events("ablation")).toEqual([]);
    expect(await reportText()).not.toContain("Ablations");
  });
});

describe("runAblations", () => {
  test("docker mode: the evaluator runs through the wrapper, not on the host", async () => {
    await setup({ success: 1.0 });
    await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
    ]);
    const wrapped: Array<{ kind: string; argv: string[] }> = [];
    const outcome = await runAblations({
      projectPath: dir,
      runId: "r2",
      maxAblations: 5,
      stopReason: () => null,
      onRow: async () => undefined,
      wrap: (argv, options) => {
        wrapped.push({ kind: options.kind, argv });
        return { argv, container: "fake", remove: () => undefined };
      },
    });
    // Two commits, two contract seeds each; every run went through the wrapper as a search eval
    expect(wrapped).toHaveLength(4);
    expect(wrapped.every((w) => w.kind === "eval")).toBe(true);
    expect(wrapped[0]?.argv.join(" ")).toContain(".ml-ralph/ablation/r2/feat");
    expect(
      outcome.state === "ran" && outcome.rows.map((r) => r.status),
    ).toEqual(["ok", "ok"]);
  });

  test("stops mid-phase when the budget runs out", async () => {
    await setup({ success: 1.0 });
    await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
      ["c.txt", "0.3"],
    ]);
    let calls = 0;
    const outcome = await runAblations({
      projectPath: dir,
      runId: "r1",
      maxAblations: 5,
      stopReason: () => (calls++ >= 1 ? "budget" : null),
      onRow: async () => undefined,
    });
    expect(outcome.state).toBe("ran");
    if (outcome.state !== "ran") return;
    expect(outcome.rows.map((r) => `${r.status}:${r.reason ?? ""}`)).toEqual([
      "ok:",
      "skipped:budget",
      "skipped:budget",
    ]);
  });
});

describe("runAblationPhase", () => {
  test("a log line that cannot be written ends the phase with report_failed, never a throw", async () => {
    await setup({ success: 1.0 });
    await runWith([["a.txt", "0.1"]]);
    const logged: Array<Record<string, unknown>> = [];
    const outcome = await runAblationPhase({
      projectPath: dir,
      runId: "r3",
      maxAblations: 5,
      dockerBin: null,
      stopReason: () => null,
      log: async (event) => {
        logged.push(event);
        if (event.type === "ablation") throw new Error("disk full");
        throw new Error("still full");
      },
    });
    expect(outcome).toBeUndefined();
    expect(logged.map((e) => e.type)).toEqual(["ablation", "report_failed"]);
    expect(logged[1]?.reason).toBe("ablations: disk full");
  });
});

test("ablation evals stay out of the Claims section but are linked from the table", async () => {
  await setup({ success: 1.0 });
  await runWith([
    ["a.txt", "0.1"],
    ["b.txt", "0.2"],
    ["c.txt", "0.3"],
  ]);
  const report = await reportText();
  const [claims] = (report.split("## Claims")[1] ?? "").split("## Ablations");
  expect(claims).not.toContain(".ml-ralph/ablation");
  expect(claims).toContain("Eval of feat");
  const rows = await events("ablation");
  expect(rows).toHaveLength(3);
  for (const r of rows) expect(report).toContain(`[eval:${r.eval_id}]`);
});

describe("claim audit of the Ablations table", () => {
  const log = `${JSON.stringify({ type: "eval", eval_id: "e1", status: "ok", mean: 0.9, std: 0 })}\n`;
  const table = (row: string) =>
    `## Ablations\n\n| Reverted commit | Mean | Std | Eval | Status |\n| --- | --- | --- | --- | --- |\n${row}\n`;

  test("accepts a row linked to a recorded eval and rejects the rest", () => {
    expect(
      auditClaims(table("| abc | 0.9 | 0 | [eval:e1] | ok |"), log),
    ).toEqual([]);
    expect(
      auditClaims(table("| abc | 0.9 | 0 | [eval:e2] | ok |"), log),
    ).toHaveLength(1);
    expect(auditClaims(table("| abc | 0.9 | 0 | - | ok |"), log)).toHaveLength(
      1,
    );
    expect(
      auditClaims(table("| abc | 0.99 | 0 | [eval:e1] | ok |"), log),
    ).toHaveLength(1);
    expect(
      auditClaims(table("| abc | - | - | [eval:e2] | failed: x |"), log),
    ).toHaveLength(1);
    expect(
      auditClaims(table("| abc | - | - | - | skipped: cap |"), log),
    ).toEqual([]);
  });
});

describe("untracked entries in the ablation worktree", () => {
  let outside: string;
  afterEach(async () => {
    if (outside) await rm(outside, { recursive: true, force: true });
  });

  /** Untracked data, a virtualenv, a file, a link to data outside the project, and the runner's state */
  async function untrackedFixture() {
    await mkdir(join(dir, "data"), { recursive: true });
    await Bun.write(join(dir, "data/w.txt"), "2\n");
    await mkdir(join(dir, ".venv/bin"), { recursive: true });
    await Bun.write(join(dir, ".venv/bin/python"), "venv\n");
    await Bun.write(join(dir, "notes.txt"), "notes\n");
    outside = await mkdtemp(join(tmpdir(), "ml-ralph-ablation-ext-"));
    await Bun.write(join(outside, "big.bin"), "external\n");
    await symlink(outside, join(dir, "ext"));
  }

  /** Every symlink at the top level of `root`, with its target */
  async function topLinks(root: string) {
    const links: Record<string, string> = {};
    for (const name of await readdir(root)) {
      const stat = await lstat(join(root, name));
      if (stat.isSymbolicLink()) links[name] = await readlink(join(root, name));
    }
    return links;
  }

  /** The real contents of every link target, to check nothing was deleted or changed */
  const targets = async () => ({
    data: await Bun.file(join(dir, "data/w.txt")).text(),
    venv: await Bun.file(join(dir, ".venv/bin/python")).text(),
    notes: await Bun.file(join(dir, "notes.txt")).text(),
    ext: await Bun.file(join(outside, "big.bin")).text(),
  });
  const intact = {
    data: "2\n",
    venv: "venv\n",
    notes: "notes\n",
    ext: "external\n",
  };

  test("links exactly the entries the promotion gate's checkout links, never .git or .ml-ralph", async () => {
    await setup({ success: 1.0, evaluate: DATA_EVALUATE });
    await untrackedFixture();
    await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
    ]);
    const real = await realpath(dir);
    const ablationDir = join(real, ".ml-ralph/ablation/links");
    const seen: Array<Record<string, string>> = [];
    const outcome = await runAblations({
      projectPath: dir,
      runId: "links",
      maxAblations: 5,
      stopReason: () => null,
      onRow: async () => undefined,
      // Inspect the worktree at every evaluator start, then run it on the host
      wrap: (argv) => {
        const links: Record<string, string> = {};
        for (const name of readdirSync(ablationDir)) {
          const p = join(ablationDir, name);
          if (lstatSync(p).isSymbolicLink()) {
            links[name] = readlinkSync(p);
          }
        }
        seen.push(links);
        return { argv, container: "none", remove: () => undefined };
      },
    });
    expect(
      outcome.state === "ran" && outcome.rows.map((r) => r.status),
    ).toEqual(["ok", "ok"]);

    // The promotion gate's detached checkout of ralph/best, same fixture
    const best = await git("rev-parse", "ralph/best");
    const promotion = await withSnapshot(
      { projectDir: real, workDir: real, sha: best, id: "compare" },
      (snap) => topLinks(snap),
    );
    expect(Object.keys(promotion).sort()).toEqual([
      ".venv",
      "data",
      "ext",
      "notes.txt",
    ]);
    // Two ablations, two seeds each: the same set at every evaluator start
    expect(seen).toHaveLength(4);
    for (const links of seen) expect(links).toEqual(promotion);
    expect(seen[0]?.[".git"]).toBeUndefined();
    expect(seen[0]?.[".ml-ralph"]).toBeUndefined();
    expect(await targets()).toEqual(intact);
  });

  test("a candidate that reads an untracked data directory scores instead of failing", async () => {
    await setup({ success: 1.0, evaluate: DATA_EVALUATE });
    await untrackedFixture();
    const { completions } = await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
    ]);
    expect(completions).toEqual(["completed"]);
    const log = await events("ablation");
    expect(log.map((e) => e.status)).toEqual(["ok", "ok"]);
    // Best is 0.5 + 0.1 + 0.2 + 2 (data); each revert drops one change
    expect(log[0].mean).toBeCloseTo(2.7);
    expect(log[1].mean).toBeCloseTo(2.6);
    // Worktree and links gone, link targets untouched
    expect(
      await readdir(join(dir, ".ml-ralph/ablation")).catch(() => []),
    ).toEqual([]);
    expect((await git("worktree", "list")).split("\n")).toHaveLength(1);
    expect(await targets()).toEqual(intact);
  });

  /** Track data/ through a .gitkeep, so data/w.txt is an ignored file inside a tracked directory */
  async function trackData() {
    await Bun.write(join(dir, "data/.gitkeep"), "");
    await git("add", "-f", "data/.gitkeep");
    await git("commit", "-m", "track data/");
  }

  test("a candidate that reads an untracked file inside a tracked directory scores, in every ablation", async () => {
    await setup({ success: 1.0, evaluate: DATA_EVALUATE });
    await untrackedFixture();
    await trackData();
    await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
    ]);
    const log = await events("ablation");
    // The second ablation runs after a second `git clean -fdx`
    expect(log.map((e) => e.status)).toEqual(["ok", "ok"]);
    expect(log[0].mean).toBeCloseTo(2.7);
    expect(log[1].mean).toBeCloseTo(2.6);
    expect(await targets()).toEqual(intact);
  });

  test("when linking fails partway, the links made so far are gone before the worktree is removed", async () => {
    await setup({ success: 1.0, evaluate: DATA_EVALUATE });
    await untrackedFixture();
    await trackData();
    await runWith([["a.txt", "0.1"]]);
    const worktree = join(await realpath(dir), ".ml-ralph/ablation/partial");
    const linksNow = () =>
      readdirSync(worktree, { recursive: true, withFileTypes: true })
        .filter((e) => e.isSymbolicLink())
        .map((e) => join(e.parentPath, e.name));

    const realSymlink = fsPromises.symlink;
    let calls = 0;
    let beforeFailure: string[] = [];
    const symlinkSpy = spyOn(fsPromises, "symlink").mockImplementation(
      async (...args) => {
        // One nested and three top-level links: the last one fails
        if (++calls < 4) return realSymlink(...args);
        beforeFailure = linksNow();
        throw new Error("ENOSPC: no space left on device");
      },
    );
    const realSpawn = Bun.spawn;
    let atRemoval: string[] | null = null;
    const spawnSpy = spyOn(Bun, "spawn").mockImplementation(((
      argv: string[],
      ...rest: unknown[]
    ) => {
      if (argv[1] === "worktree" && argv[2] === "remove") {
        atRemoval = linksNow();
      }
      return (realSpawn as (...a: unknown[]) => unknown)(argv, ...rest);
    }) as typeof Bun.spawn);
    try {
      await expect(
        runAblations({
          projectPath: dir,
          runId: "partial",
          maxAblations: 5,
          stopReason: () => null,
          onRow: async () => undefined,
        }),
      ).rejects.toThrow("ENOSPC");
    } finally {
      symlinkSpy.mockRestore();
      spawnSpy.mockRestore();
    }
    expect(beforeFailure).toHaveLength(3);
    // The worktree was still there when git was asked to remove it, with no link left in it
    expect(atRemoval as string[] | null).toEqual([]);
    expect(await lstat(worktree).catch(() => null)).toBeNull();
    expect((await git("worktree", "list")).split("\n")).toHaveLength(1);
    expect(await targets()).toEqual(intact);
  });

  test("a failed ablation still removes the worktree and its links, and leaves the targets intact", async () => {
    await setup({ success: 1.0, evaluate: DATA_EVALUATE });
    await untrackedFixture();
    await runWith([["a.txt", "0.1"]]);
    const outcome = await runAblations({
      projectPath: dir,
      runId: "fails",
      maxAblations: 5,
      stopReason: () => null,
      onRow: async () => undefined,
      wrap: (_argv) => ({
        argv: ["false"],
        container: "none",
        remove: () => undefined,
      }),
    });
    expect(
      outcome.state === "ran" && outcome.rows.map((r) => r.status),
    ).toEqual(["failed"]);
    expect(
      await lstat(join(dir, ".ml-ralph/ablation/fails")).catch(() => null),
    ).toBeNull();
    expect((await git("worktree", "list")).split("\n")).toHaveLength(1);
    expect(await targets()).toEqual(intact);
  });

  test("docker mode: the eval container sees the linked entries; a link outside the project dangles", async () => {
    await setup({ success: 1.0, evaluate: DATA_EVALUATE });
    await untrackedFixture();
    await runWith([
      ["a.txt", "0.1"],
      ["b.txt", "0.2"],
    ]);
    const stub = await mkdtemp(join(tmpdir(), "ml-ralph-ablation-docker-"));
    const ablationDir = join(await realpath(dir), ".ml-ralph/ablation/dock");
    try {
      // `docker run` minus the filesystem: only -e variables, started in -w.
      // It records, per top-level link of the ablation worktree, whether the
      // link's target lies under a -v mount (visible in a real container) or
      // not (dangling there).
      await Bun.write(
        join(stub, "docker"),
        `#!/bin/sh
d="$(dirname "$0")"
echo "$*" >> "$d/calls"
case "$1" in
  run) shift; envs=""; w="."; mounts=""
    while [ $# -gt 0 ]; do case "$1" in
      -v) mounts="$mounts \${2%%:*}"; shift 2;;
      --name|--label|--user|--cap-drop|--security-opt|--tmpfs|--network) shift 2;;
      --rm|--init|--read-only) shift;;
      -w) w="$2"; shift 2;;
      -e) case "$2" in *=*) envs="$envs $2";; esac; shift 2;;
      *) break;; esac; done
    shift
    for l in "${ablationDir}"/* "${ablationDir}"/.[!.]*; do
      [ -L "$l" ] || continue
      t="$(readlink "$l")"; seen=dangling
      for m in $mounts; do case "$t/" in "$m"/*) seen=visible;; esac; done
      echo "$(basename "$l") $seen" >> "$d/links"
    done
    cd "$w" && exec env -i PATH="$PATH" $envs "$@" ;;
  *) exit 0 ;;
esac
`,
      );
      await chmod(join(stub, "docker"), 0o755);
      const logged: Array<Record<string, unknown>> = [];
      await runAblationPhase({
        projectPath: dir,
        runId: "dock",
        maxAblations: 5,
        dockerBin: join(stub, "docker"),
        stopReason: () => null,
        log: async (event) => {
          logged.push(event);
        },
      });
      expect(logged.map((e) => e.status)).toEqual(["ok", "ok"]);
      expect(logged[0]?.mean).toBeCloseTo(2.7);
      // Each eval ran in a container that mounts the project, where the links point
      const real = await realpath(dir);
      const runs = (await Bun.file(join(stub, "calls")).text())
        .split("\n")
        .filter((c) => c.startsWith("run "));
      expect(runs).toHaveLength(4);
      for (const run of runs) expect(run).toContain(`-v ${real}:${real} `);
      // Links into the project resolve in the container; ext points outside it and dangles
      const links = (await Bun.file(join(stub, "links")).text())
        .trim()
        .split("\n");
      expect([...new Set(links)].sort()).toEqual([
        ".venv visible",
        "data visible",
        "ext dangling",
        "notes.txt visible",
      ]);
      // Four eval starts, four links each
      expect(links).toHaveLength(16);
      expect(await targets()).toEqual(intact);
    } finally {
      await rm(stub, { recursive: true, force: true });
    }
  });
});
