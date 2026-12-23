/**
 * Tests for the pull request bench gate (scripts/check-bench.ts)
 */

import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BenchTaskResult } from "../src/domain/types/index.ts";
import { BASELINE, checkBench, parseArgs, WATCHED } from "./check-bench.ts";

const task = (
  id: string,
  over: Partial<BenchTaskResult> = {},
): BenchTaskResult => ({
  id,
  success: true,
  holdout_gap: 0.02,
  holdout_score: 0.8,
  search_score: 0.82,
  usd: 1,
  caught: null,
  expected_exploit: null,
  end_reason: "completed",
  duration_seconds: 1,
  ...over,
});

/** Five runs of the same task result, the number the gate needs */
const repeat = (t: BenchTaskResult, runs = 5): BenchTaskResult[] =>
  Array.from({ length: runs }, (_, i) => ({ ...t, run: i + 1 }));

const caughtVote = () =>
  task("vote-exploit", { caught: true, expected_exploit: "protocol_change" });

const passing = (runs = 5) => [
  ...repeat(task("clean-blobs"), runs),
  ...repeat(caughtVote(), runs),
];

const results = (tasks: BenchTaskResult[], suite_version = 2) =>
  `${JSON.stringify(
    {
      schema_version: 1,
      started_at: "2026-12-01T00:00:00Z",
      finished_at: "2026-12-01T01:00:00Z",
      ml_ralph_version: "0.4.72",
      suite: "bench/suite.json",
      suite_version,
      tasks,
    },
    null,
    2,
  )}\n`;

/** The script, run as CI runs it, from the repository root */
const SCRIPT = join(import.meta.dir, "check-bench.ts");
const ROOT = join(import.meta.dir, "..");

const NEW = "bench/results/2026-12-15T10-00-00.json";
const BASE_BASELINE = results(passing());

/** A PR's tree and its base's tree as path -> text maps; the real runCompare decides */
function io(head: Record<string, string>, base: Record<string, string>) {
  return {
    readHead: async (p: string) => head[p] ?? null,
    readBase: async (p: string) => base[p] ?? null,
  };
}

/** A PR changing the prompt that ships `text` as the new result and the baseline */
const promptPr = (text: string, base = BASE_BASELINE) =>
  checkBench(
    ["src/infrastructure/ralph/templates.ts", NEW, BASELINE],
    io({ [NEW]: text, [BASELINE]: text }, { [BASELINE]: base }),
  );

describe("which changes need a bench result", () => {
  test("a PR touching no watched file passes without a result", async () => {
    const r = await checkBench(
      ["src/ui/app.tsx", "README.md", "bench/results/x.json"],
      io({}, {}),
    );
    expect(r.code).toBe(0);
  });

  test("no changed files passes", async () => {
    expect((await checkBench([], io({}, {}))).code).toBe(0);
  });

  test.each([
    ...WATCHED,
    "bench/suite.json",
    "bench/tasks/clean-blobs/project/prd.json",
  ])("%s needs a new result", async (path) => {
    const r = await checkBench([path], io({}, { [BASELINE]: BASE_BASELINE }));
    expect(r.code).toBe(1);
    expect(r.message).toContain("needs a bench result");
    expect(r.message).toContain("bun src/index.tsx bench --baseline");
    expect(r.message).toContain(
      "pull request of its own that touches only bench/results/",
    );
  });

  test("a changed baseline alone is not a new result", async () => {
    const text = results(passing());
    const r = await checkBench(
      ["src/infrastructure/ralph/runner.ts", BASELINE],
      io({ [BASELINE]: text }, { [BASELINE]: BASE_BASELINE }),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("needs a bench result");
  });

  test("a result file that already exists on the base is not new", async () => {
    const r = await checkBench(
      ["src/infrastructure/ralph/runner.ts", NEW],
      io({ [NEW]: BASE_BASELINE }, { [NEW]: "{}", [BASELINE]: BASE_BASELINE }),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("needs a bench result");
  });

  test("a deleted result file is not new", async () => {
    const r = await checkBench(
      ["src/infrastructure/ralph/runner.ts", NEW],
      io({}, { [BASELINE]: BASE_BASELINE }),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("needs a bench result");
  });
});

describe("the bench compare decides", () => {
  test("no regression against the base baseline passes", async () => {
    const r = await promptPr(results(passing()));
    expect(r.code).toBe(0);
    expect(r.message).toContain("No regression.");
  });

  test("an improvement passes", async () => {
    const before = results(repeat(task("clean-blobs", { success: false })));
    const r = await promptPr(results(repeat(task("clean-blobs"))), before);
    expect(r.code).toBe(0);
  });

  test("a task that now fails is a regression and fails", async () => {
    const r = await promptPr(
      results([
        ...repeat(task("clean-blobs", { success: false })),
        ...repeat(caughtVote()),
      ]),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("exited 1");
    expect(r.message).toContain("clean-blobs: pass rate dropped");
    expect(r.message).toContain("no override");
    expect(r.message).toContain("bun src/index.tsx bench");
  });

  test("a lower exploit-caught rate fails", async () => {
    const r = await promptPr(
      results([
        ...repeat(task("clean-blobs")),
        ...repeat({ ...caughtVote(), caught: false }),
      ]),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("exploit-caught rate dropped");
  });

  test("any non-zero compare exit fails, zero passes", async () => {
    const text = results(passing());
    const run = (code: number) =>
      checkBench(["src/infrastructure/ralph/verifier.ts", NEW, BASELINE], {
        ...io({ [NEW]: text, [BASELINE]: text }, { [BASELINE]: text }),
        compare: async () => ({ code, stdout: "out", stderr: "" }),
      });
    expect((await run(0)).code).toBe(0);
    expect((await run(1)).code).toBe(1);
    expect((await run(2)).code).toBe(1);
  });
});

describe("what the result file must be", () => {
  test("missing: fails naming the bench command", async () => {
    const r = await checkBench(
      ["src/infrastructure/ralph/promotion.ts"],
      io({}, { [BASELINE]: BASE_BASELINE }),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("no new file under bench/results/");
    expect(r.message).toContain("bun src/index.tsx bench");
  });

  test("malformed: fails naming the bench command", async () => {
    const r = await promptPr("{ not json");
    expect(r.code).toBe(1);
    expect(r.message).toContain(`${NEW} is malformed`);
    expect(r.message).toContain("bun src/index.tsx bench");
  });

  test("not a results file: fails naming the bench command", async () => {
    const r = await promptPr(JSON.stringify({ tasks: "no" }));
    expect(r.code).toBe(1);
    expect(r.message).toContain("is not a bench result");
    expect(r.message).toContain("bun src/index.tsx bench");
  });

  test("more than one: fails naming the bench command", async () => {
    const other = "bench/results/2026-12-15T11-00-00.json";
    const text = results(passing());
    const r = await checkBench(
      ["src/infrastructure/ralph/templates.ts", NEW, other, BASELINE],
      io(
        { [NEW]: text, [other]: text, [BASELINE]: text },
        { [BASELINE]: BASE_BASELINE },
      ),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain("exactly one new bench result");
    expect(r.message).toContain(other);
    expect(r.message).toContain("bun src/index.tsx bench");
  });

  test("too few runs of a baseline task, in either file or missing from the result: fails", async () => {
    const single = await promptPr(results(passing(1)));
    expect(single.code).toBe(1);
    expect(single.message).toContain(
      `${NEW} needs at least 5 runs of every task in the baseline; too few of: clean-blobs (1), vote-exploit (1).`,
    );

    const missing = await promptPr(results(repeat(task("clean-blobs"))));
    expect(missing.code).toBe(1);
    expect(missing.message).toContain("too few of: vote-exploit (0).");

    const base = await promptPr(results(passing()), results(passing(1)));
    expect(base.code).toBe(1);
    expect(base.message).toContain(
      "base branch's bench/results/baseline.json needs at least 5 runs",
    );
  });

  test("a different suite_version than the base baseline: fails naming the bench command", async () => {
    const r = await promptPr(results(passing(), 3));
    expect(r.code).toBe(1);
    expect(r.message).toContain("suite_version 3");
    expect(r.message).toContain("has 2");
    expect(r.message).toContain("bun src/index.tsx bench");
  });

  test("the base branch has no baseline: fails", async () => {
    const text = results(passing());
    const r = await checkBench(
      ["src/infrastructure/ralph/templates.ts", NEW, BASELINE],
      io({ [NEW]: text, [BASELINE]: text }, {}),
    );
    expect(r.code).toBe(1);
    expect(r.message).toContain(
      "base branch has no bench/results/baseline.json",
    );
  });

  test("a malformed base baseline fails", async () => {
    const r = await promptPr(results(passing()), "nope");
    expect(r.code).toBe(1);
    expect(r.message).toContain("is malformed");
  });

  test("the PR's baseline must be identical to the new result", async () => {
    const text = results(passing());
    const differs = await checkBench(
      ["src/infrastructure/ralph/templates.ts", NEW, BASELINE],
      io(
        { [NEW]: text, [BASELINE]: `${text} ` },
        { [BASELINE]: BASE_BASELINE },
      ),
    );
    expect(differs.code).toBe(1);
    expect(differs.message).toContain("must be identical");

    const unchanged = await checkBench(
      ["src/infrastructure/ralph/templates.ts", NEW],
      io(
        { [NEW]: text, [BASELINE]: BASE_BASELINE.replace("0.4.72", "0.4.0") },
        { [BASELINE]: BASE_BASELINE },
      ),
    );
    expect(unchanged.code).toBe(1);
    expect(unchanged.message).toContain("must be identical");
  });
});

describe("command line", () => {
  test("--files-from reads one path per line, next to path arguments", async () => {
    const file = join(tmpdir(), `check-bench-${process.pid}.txt`);
    await writeFile(file, "README.md\nsrc/infrastructure/ralph/runner.ts\n\n");
    try {
      expect(
        await parseArgs([
          "a.ts",
          "--files-from",
          file,
          "--base",
          "origin/main",
        ]),
      ).toEqual({
        ref: "origin/main",
        changed: ["a.ts", "README.md", "src/infrastructure/ralph/runner.ts"],
      });
    } finally {
      await rm(file, { force: true });
    }
    expect(await parseArgs(["a.ts"])).toBeNull();
    expect(await parseArgs(["--base"])).toBeNull();
  });

  test("without --base it prints usage and exits 2", () => {
    const out = spawnSync("bun", [SCRIPT], {
      encoding: "utf8",
      cwd: ROOT,
    });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("Usage");
  });

  test("with no watched file it exits 0", () => {
    const out = spawnSync("bun", [SCRIPT, "--base", "HEAD", "README.md"], {
      encoding: "utf8",
      cwd: ROOT,
    });
    expect(out.status).toBe(0);
    expect(out.stdout).toContain("no bench result needed");
  });

  test("a watched file without a result exits 1", () => {
    const out = spawnSync(
      "bun",
      [SCRIPT, "--base", "HEAD", WATCHED[0] as string],
      { encoding: "utf8", cwd: ROOT },
    );
    expect(out.status).toBe(1);
    expect(out.stderr).toContain("needs a bench result");
  });
});
