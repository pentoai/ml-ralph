import { describe, expect, test } from "bun:test";
import type {
  ResultsReport,
  StatusReport,
} from "../infrastructure/control/ops.ts";
import type { RalphEvent } from "../infrastructure/ralph/templates.ts";
import {
  activityLines,
  isLive,
  jobLines,
  keyHints,
  layoutLines,
  outputLines,
  resultLines,
  runBadge,
  setupLines,
  wrapText,
} from "./view.ts";

const status = (run: Partial<StatusReport["run"]>): StatusReport => ({
  project_path: "/p",
  run: { state: "idle", iteration: 0, ...run },
  phase: null,
  budget: { usd_spent: 0, elapsed_minutes: 0 },
  active_jobs: 0,
  setup: {
    ready: false,
    checks: [
      { id: "initialized", status: "ok", detail: ".ml-ralph/ exists" },
      {
        id: "prd",
        status: "missing",
        detail: "goal is empty",
        fix: "write it",
      },
      { id: "holdout", status: "warning", detail: "none", fix: "set it" },
    ],
    next_step: "write it",
  },
  next_step: "write it",
});

const results = (extra: Partial<ResultsReport> = {}): ResultsReport => ({
  metric: "auc",
  direction: "max",
  baseline_score: 0.5,
  success_threshold: 0.9,
  incumbent: null,
  best_eval: null,
  search_target_met: false,
  evals: [],
  experiments: { total: 0, without_runner_eval: 0 },
  promotions: [],
  completion: null,
  report_path: null,
  ...extra,
});

const texts = (lines: Array<{ text: string }>) => lines.map((l) => l.text);

describe("run badge and keys", () => {
  test("each run state reads differently, and only a live run can be stopped or hinted", () => {
    expect(runBadge(null).text).toBe("loading…");
    expect(runBadge(status({})).text).toBe("○ idle");
    const running = status({
      state: "running",
      iteration: 2,
      max_iterations: 5,
    });
    expect(runBadge(running).text).toBe("● running  iteration 2/5");
    expect(isLive(running)).toBe(true);
    expect(keyHints(running, 0, "activity")).toBe(
      "s stop   h hint   o output   q quit",
    );

    const ended = status({
      state: "ended",
      end_reason: "budget_exhausted",
      iteration: 3,
      max_iterations: 5,
    });
    expect(runBadge(ended).text).toContain("ended: budget_exhausted");
    expect(isLive(ended)).toBe(false);
    expect(keyHints(ended, 0, "output")).toBe(
      "s start   +/- iterations   o activity   q quit",
    );
  });

  test.each(["holdout_access", "records_access"] as const)(
    "the end line names a guard ending (%s)",
    (reason) => {
      const ended = status({
        state: "ended",
        end_reason: reason,
        iteration: 1,
        max_iterations: 5,
      });
      expect(runBadge(ended).text).toContain(`ended: ${reason}`);
    },
  );

  test("a paused run offers the contract decision, and jobs add their keys", () => {
    const paused = status({ state: "paused", iteration: 1, max_iterations: 5 });
    const keys = keyHints(paused, 2, "activity");
    expect(keys).toContain("r relock");
    expect(keys).toContain("x end run");
    expect(keys).toContain("t stop job");
  });
});

describe("panels", () => {
  test("setup counts what passes and lists what blocks before the warnings, each with its fix", () => {
    expect(texts(setupLines(status({})))).toEqual([
      "1 of 3 checks pass",
      "",
      "✗ prd: goal is empty",
      "  → write it",
      "! holdout: none",
      "  → set it",
    ]);
  });

  test("results say so when nothing can be scored yet", () => {
    expect(texts(resultLines(null))).toEqual(["loading…"]);
    expect(texts(resultLines(results({ metric: null })))[0]).toContain(
      "No eval contract yet",
    );
    expect(texts(resultLines(results()))).toContain(
      "Incumbent  none promoted yet",
    );
  });

  test("results show the incumbent, an unpromoted better eval, and mark promoted evals", () => {
    const a = {
      eval_id: "a",
      mean: 0.8,
      std: 0.01,
      seeds: 3,
      sha: "abcdef1234",
    };
    const b = { eval_id: "b", mean: 0.85, std: 0.02, seeds: 3, sha: null };
    const lines = texts(
      resultLines(
        results({
          incumbent: { ...a, promoted_at: "t" },
          best_eval: b,
          evals: [
            { ...b, candidate: "cand.csv" },
            { ...a, experiment: "gbm" },
          ],
          experiments: { total: 3, without_runner_eval: 1 },
          promotions: [
            { verdict: "rejected", reason: "within seed noise", eval_id: "b" },
            { verdict: "promoted", reason: "ok", eval_id: "a" },
          ],
          completion: {
            type: "completion_blocked",
            reason: "holdout_not_configured",
          },
        }),
      ),
    );
    expect(lines).toContain("Incumbent  0.80000 ± 0.010  abcdef1");
    expect(lines).toContain("Best eval  0.85000 ± 0.020  —  (not promoted)");
    expect(lines).toContain("Experiments 3  (1 unverified)");
    expect(lines).toContain("Completion blocked: holdout_not_configured");
    expect(lines).toContain("  0.85000 ± 0.020  —  cand.csv");
    expect(lines).toContain("★ 0.80000 ± 0.010  abcdef1  gbm");
    expect(lines.at(-1)).toBe("rejected: within seed noise");
  });

  test("the research log formats runner events and leaves budget bookkeeping out", () => {
    const events = [
      {
        ts: "2026-01-01T10:00:00Z",
        type: "hypothesis",
        id: "H-1",
        claim: "trees help",
      },
      {
        ts: "2026-01-01T10:01:00Z",
        type: "eval",
        eval_id: "e",
        status: "ok",
        candidate: "c.csv",
        mean: 0.81234,
        std: 0.01,
      },
      { ts: "2026-01-01T10:02:00Z", type: "budget_status", usd_spent: 1 },
      {
        ts: "2026-01-01T10:03:00Z",
        type: "promotion",
        verdict: "rejected",
        reason: "within seed noise",
      },
      {
        ts: "2026-01-01T10:04:00Z",
        type: "eval",
        eval_id: "f",
        status: "failed",
        candidate: "d.csv",
        reason: "timeout",
      },
    ] as unknown as RalphEvent[];
    const lines = texts(activityLines(events)).map((l) => l.slice(6));
    expect(lines).toEqual([
      "* hypothesis: H-1: trees help",
      "# eval: c.csv scored 0.8123 +/- 0.0100",
      "^ promotion: rejected: within seed noise",
      "# eval: d.csv failed: timeout",
    ]);
  });

  test("agent output marks tool calls and errors and tags workers", () => {
    const lines = texts(
      outputLines([
        { ts: "t", type: "iteration_marker", content: "═══ Iteration 1 ═══" },
        { ts: "t", type: "text", content: "first\n\nsecond" },
        { ts: "t", type: "tool_call", content: "Bash: ls", worker: 2 },
        { ts: "t", type: "error", content: "boom\ntrace" },
      ]),
    );
    expect(lines).toEqual([
      "═══ Iteration 1 ═══",
      "first",
      "second",
      "[w2] → Bash: ls",
      "! boom",
    ]);
  });

  test("jobs mark the selected one", () => {
    expect(texts(jobLines([], 0))).toEqual(["no training jobs"]);
    const job = (id: string) => ({
      id,
      pid: 1,
      command: "python train.py",
      started_at: "t",
      log_path: "l",
      alive: true,
    });
    expect(texts(jobLines([job("a"), job("b")], 1))).toEqual([
      "  a  pid 1  python train.py",
      "› b  pid 1  python train.py",
    ]);
  });
});

describe("laying lines out", () => {
  test("wraps at word boundaries, indents continuation rows and cuts a word that cannot fit", () => {
    expect(wrapText("short", 20)).toEqual(["short"]);
    expect(wrapText("  → write the eval contract with the user", 20)).toEqual([
      "  → write the eval",
      "    contract with",
      "    the user",
    ]);
    const rows = wrapText(`see ${"x".repeat(30)} end`, 12);
    expect(rows.every((r) => r.length <= 12)).toBe(true);
    expect(rows.join("").replace(/\s/g, "")).toBe(`see${"x".repeat(30)}end`);
  });

  test("every row fits the width: wrapped lines keep their colour, others end in an ellipsis", () => {
    const rows = layoutLines(
      [
        { text: "a long line that is not wrapped at all", color: "red" },
        {
          text: "a long line that is wrapped instead",
          color: "blue",
          wrap: true,
        },
      ],
      16,
    );
    expect(rows.map((r) => r.text)).toEqual([
      "a long line tha…",
      "a long line that",
      "  is wrapped",
      "  instead",
    ]);
    expect(rows.map((r) => r.color)).toEqual(["red", "blue", "blue", "blue"]);
    expect(rows.every((r) => r.text.length <= 16)).toBe(true);
  });
});
