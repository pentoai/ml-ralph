/**
 * Board time axis - real time, or with the idle stretches collapsed
 *
 * A run that is stopped and started again a day later leaves a long stretch
 * with nothing in it, and on a linear axis the work squeezes into slivers at
 * both ends. The collapsed axis gives every idle gap the same narrow break
 * and shares the rest of the width among the active stretches in proportion
 * to their length.
 */

import type { BoardRun } from "./board-data.ts";

const HOUR = 3_600_000;
/** The share of the plot width one collapsed gap takes */
const BREAK = 0.035;
/** A gap is idle when nothing happens for this long, and for this share of the run */
const MIN_GAP_MS = HOUR;
const MIN_GAP_SHARE = 0.05;

export interface Gap {
  start: number;
  end: number;
}

export interface TimeAxis {
  /** Where `t` falls, as a share of the plot width (0..1) */
  pos: (t: number) => number;
  /** The collapsed gaps (none on a real-time axis) */
  gaps: Gap[];
  /** The active stretches, in order */
  spans: Gap[];
}

/** Everything the charts draw, as time intervals */
function activity(run: BoardRun): Gap[] {
  const point = (t: number) => ({ start: t, end: t });
  return [
    ...run.evals.map((e) => point(e.t)),
    ...run.promoted.map((p) => point(p.t)),
    ...run.submissions.map((s) => point(s.t)),
    ...run.merges.map((m) => point(m.t)),
    ...run.gpu_jobs.map((j) => ({ start: j.start, end: j.end })),
    ...run.lanes.flatMap((l) =>
      l.segments.map((s) => ({ start: s.start, end: s.end })),
    ),
  ].sort((a, b) => a.start - b.start);
}

/** The stretches of the run in which nothing happened for at least an hour (and 5% of the run) */
export function idleGaps(run: BoardRun): Gap[] {
  const minGap = Math.max(MIN_GAP_MS, (run.t1 - run.t0) * MIN_GAP_SHARE);
  const gaps: Gap[] = [];
  let covered = run.t0;
  for (const a of activity(run)) {
    if (a.start - covered >= minGap)
      gaps.push({ start: covered, end: a.start });
    covered = Math.max(covered, a.end);
  }
  if (run.t1 - covered >= minGap) gaps.push({ start: covered, end: run.t1 });
  return gaps;
}

export function realAxis(t0: number, t1: number): TimeAxis {
  return {
    pos: (t) => (t - t0) / (t1 - t0),
    gaps: [],
    spans: [{ start: t0, end: t1 }],
  };
}

/** The active stretches between the gaps */
function spansBetween(t0: number, t1: number, gaps: Gap[]): Gap[] {
  const spans: Gap[] = [];
  let from = t0;
  for (const g of gaps) {
    if (g.start > from) spans.push({ start: from, end: g.start });
    from = g.end;
  }
  if (t1 > from) spans.push({ start: from, end: t1 });
  return spans;
}

export function collapsedAxis(t0: number, t1: number, gaps: Gap[]): TimeAxis {
  if (gaps.length === 0) return realAxis(t0, t1);
  const spans = spansBetween(t0, t1, gaps);
  const active = spans.reduce((sum, s) => sum + (s.end - s.start), 0) || 1;
  const share = 1 - gaps.length * BREAK;
  // Each piece of the axis, in order: an active span or a break
  const pieces = [...spans, ...gaps]
    .sort((a, b) => a.start - b.start)
    .map((p) => ({
      ...p,
      width: gaps.includes(p) ? BREAK : ((p.end - p.start) / active) * share,
    }));
  return {
    pos: (t) => {
      let left = 0;
      for (const p of pieces) {
        if (t <= p.end) {
          const within =
            p.end > p.start ? (t - p.start) / (p.end - p.start) : 0;
          return left + Math.max(0, within) * p.width;
        }
        left += p.width;
      }
      return 1;
    },
    gaps,
    spans,
  };
}

/** How long a gap was, as its label shows it */
export const idleLabel = (g: Gap): string => {
  const h = (g.end - g.start) / HOUR;
  return h >= 48 ? `${(h / 24).toFixed(1)}d idle` : `${h.toFixed(1)}h idle`;
};
