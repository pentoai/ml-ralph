import { expect, test } from "bun:test";
import type { BoardRun } from "./board-data.ts";
import { collapsedAxis, idleGaps, idleLabel, realAxis } from "./board-time.ts";

const H = 3_600_000;

/** A run with work in [0, 2h] and [26h, 28h] (an eval, a phase, a GPU job), and nothing between */
function twoBursts(): BoardRun {
  return {
    t0: 0,
    t1: 28 * H,
    evals: [{ eval_id: "e1", t: H, mean: 0.9, std: 0, worker: 1, sha: null }],
    promoted: [],
    submissions: [],
    merges: [{ t: 2 * H, iteration: 1 }],
    gpu_jobs: [{ job_id: "j", start: 26 * H, end: 27 * H, gpus: 1 }],
    lanes: [
      {
        worker: 1,
        evals: [],
        segments: [
          { start: 0, end: 2 * H, phase: "EXECUTE", summary: "" },
          { start: 27 * H, end: 28 * H, phase: "EXECUTE", summary: "" },
        ],
      },
    ],
  } as unknown as BoardRun;
}

test("idleGaps finds the stretch with nothing in it", () => {
  expect(idleGaps(twoBursts())).toEqual([{ start: 2 * H, end: 26 * H }]);
});

test("short pauses, below an hour or 5% of the run, are not gaps", () => {
  const run = twoBursts();
  run.gpu_jobs = [{ job_id: "j", start: 2.5 * H, end: 26 * H, gpus: 1 }];
  expect(idleGaps(run)).toEqual([]);
});

test("a gap at the end of a live run counts too", () => {
  const run = twoBursts();
  run.t1 = 40 * H;
  expect(idleGaps(run).at(-1)).toEqual({ start: 28 * H, end: 40 * H });
});

test("the collapsed axis gives a gap a narrow break and the work the rest", () => {
  const gaps = idleGaps(twoBursts());
  const axis = collapsedAxis(0, 28 * H, gaps);
  const real = realAxis(0, 28 * H);
  // In real time the first burst takes 2/28 of the width; collapsed, almost half
  expect(real.pos(2 * H)).toBeCloseTo(2 / 28, 6);
  expect(axis.pos(2 * H)).toBeCloseTo(0.4825, 4);
  expect(axis.pos(26 * H) - axis.pos(2 * H)).toBeCloseTo(0.035, 6);
  expect(axis.pos(0)).toBe(0);
  expect(axis.pos(28 * H)).toBeCloseTo(1, 6);
  expect(axis.spans).toEqual([
    { start: 0, end: 2 * H },
    { start: 26 * H, end: 28 * H },
  ]);
  // Monotone across the whole run
  let last = -1;
  for (let t = 0; t <= 28 * H; t += H / 4) {
    expect(axis.pos(t)).toBeGreaterThanOrEqual(last);
    last = axis.pos(t);
  }
  expect(collapsedAxis(0, H, [])).toMatchObject({ gaps: [] });
});

test("idleLabel: hours, then days", () => {
  expect(idleLabel({ start: 0, end: 23.9 * H })).toBe("23.9h idle");
  expect(idleLabel({ start: 0, end: 60 * H })).toBe("2.5d idle");
});
