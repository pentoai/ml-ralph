/**
 * Board charts - inline SVG, no scripts: the score over time and the worker lanes
 */

import type { BoardRun, Lane } from "./board-data.ts";
import { idleLabel, type TimeAxis } from "./board-time.ts";

export const esc = (value: unknown): string =>
  String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

const WIDTH = 960;
const LEFT = 64;
const RIGHT = 16;
const HOUR = 3_600_000;
const TICK_HOURS = [0.25, 0.5, 1, 2, 3, 6, 12, 24, 48, 96, 168];

export const fmt = (n: number | null | undefined, digits = 5): string =>
  typeof n === "number" && Number.isFinite(n) ? n.toPrecision(digits) : "—";

/** Hours since the run's first event, as the axis shows them */
export const elapsed = (t: number, t0: number): string => {
  const h = (t - t0) / HOUR;
  return h < 1 ? `+${Math.round(h * 60)}m` : `+${h.toFixed(1)}h`;
};

export const workerClass = (w: number | null) => (w === null ? "w0" : `w${w}`);

interface XScale {
  x: (t: number) => number;
  ticks: string;
}

/** Hour ticks at a step that suits the active time, kept apart so their labels never overlap */
function hourTicks(
  run: BoardRun,
  axis: TimeAxis,
  x: (t: number) => number,
): Array<{ px: number; label: string }> {
  const active = axis.spans.reduce((sum, s) => sum + (s.end - s.start), 0);
  const step =
    TICK_HOURS.find((h) => active / (h * HOUR) <= 8) ??
    (TICK_HOURS.at(-1) as number);
  const ticks: Array<{ px: number; label: string }> = [];
  const add = (px: number, label: string) => {
    const last = ticks.at(-1);
    if (!last || px - last.px >= 36) ticks.push({ px, label });
  };
  axis.spans.forEach((span, i) => {
    // After a break, the span's own start time says where the axis picks up again
    if (i > 0) add(x(span.start), elapsed(span.start, run.t0));
    const first = Math.ceil((span.start - run.t0) / (step * HOUR));
    for (let k = first; run.t0 + k * step * HOUR <= span.end; k++) {
      add(x(run.t0 + k * step * HOUR), `+${k * step}h`);
    }
  });
  return ticks;
}

/** A collapsed gap: a shaded band with the idle time written along it */
function breaks(
  axis: TimeAxis,
  x: (t: number) => number,
  top: number,
  bottom: number,
  labelled: boolean,
  t0: number,
): string {
  return axis.gaps
    .map((g) => {
      const x0 = x(g.start);
      const x1 = x(g.end);
      const cx = (x0 + x1) / 2;
      const cy = (top + bottom) / 2;
      const label = labelled
        ? `<text class="gap-label" x="${cx}" y="${cy}" text-anchor="middle" dominant-baseline="middle" transform="rotate(-90 ${cx} ${cy})">${esc(idleLabel(g))}</text>`
        : "";
      return `<g class="gap"><rect x="${x0}" y="${top}" width="${Math.max(1, x1 - x0)}" height="${bottom - top}"><title>${esc(`${idleLabel(g)}: nothing happened from ${elapsed(g.start, t0)} to ${elapsed(g.end, t0)}`)}</title></rect><line x1="${x0}" x2="${x0}" y1="${top}" y2="${bottom}"/><line x1="${x1}" x2="${x1}" y1="${top}" y2="${bottom}"/>${label}</g>`;
    })
    .join("");
}

function xScale(
  run: BoardRun,
  axis: TimeAxis,
  top: number,
  bottom: number,
  labelGaps: boolean,
): XScale {
  const x = (t: number) => LEFT + axis.pos(t) * (WIDTH - LEFT - RIGHT);
  const grid = hourTicks(run, axis, x)
    .map(
      ({ px, label }) =>
        `<line class="grid" x1="${px}" x2="${px}" y1="${top}" y2="${bottom}"/><text class="tick" x="${px}" y="${bottom + 16}" text-anchor="middle">${label}</text>`,
    )
    .join("");
  return { x, ticks: grid + breaks(axis, x, top, bottom, labelGaps, run.t0) };
}

function yDomain(values: number[]): [number, number] {
  const lo = Math.min(...values);
  const hi = Math.max(...values);
  const pad = hi > lo ? (hi - lo) * 0.08 : Math.abs(hi) * 0.01 || 1;
  return [lo - pad, hi + pad];
}

function hline(y: number, cls: string, label: string): string {
  return `<line class="${cls}" x1="${LEFT}" x2="${WIDTH - RIGHT}" y1="${y}" y2="${y}"/><text class="ref-label" x="${WIDTH - RIGHT - 4}" y="${y - 4}" text-anchor="end">${esc(label)}</text>`;
}

/** The incumbent as a step line held until the end of the chart */
function stepPath(
  points: BoardRun["promoted"],
  x: (t: number) => number,
  y: (v: number) => number,
  end: number,
): string {
  if (points.length === 0) return "";
  const d = points
    .map((p, i) => {
      const prev = points[i - 1];
      const head = i === 0 ? `M${x(p.t)},${y(p.score)}` : `H${x(p.t)}`;
      return prev ? `${head}V${y(p.score)}` : head;
    })
    .join("");
  return `<path class="incumbent" d="${d}H${x(end)}"/>`;
}

export function scoreChart(run: BoardRun, axis: TimeAxis): string {
  const results = run.snapshot.results;
  const height = 300;
  const top = 12;
  const bottom = height - 28;
  const values = [
    ...run.evals.map((e) => e.mean),
    ...run.promoted.map((p) => p.score),
    ...run.submissions.flatMap((s) =>
      s.public_score === null ? [] : [s.public_score],
    ),
    ...[results.baseline_score, results.success_threshold].filter(
      (v): v is number => typeof v === "number",
    ),
  ];
  if (values.length === 0) {
    return `<p class="empty">No runner-scored eval yet.</p>`;
  }
  const [lo, hi] = yDomain(values);
  const y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);
  const { x, ticks } = xScale(run, axis, top, bottom, true);
  const yTicks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * i) / 4)
    .map(
      (v) =>
        `<line class="grid" x1="${LEFT}" x2="${WIDTH - RIGHT}" y1="${y(v)}" y2="${y(v)}"/><text class="tick" x="${LEFT - 6}" y="${y(v) + 4}" text-anchor="end">${fmt(v, 4)}</text>`,
    )
    .join("");
  const refs = [
    results.baseline_score !== null
      ? hline(y(results.baseline_score), "baseline", "baseline")
      : "",
    results.success_threshold !== null
      ? hline(y(results.success_threshold), "target", "target")
      : "",
  ].join("");
  const dots = run.evals
    .map(
      (e) =>
        `<circle class="dot ${workerClass(e.worker)}" cx="${x(e.t)}" cy="${y(e.mean)}" r="4"><title>${esc(`${e.eval_id} · ${fmt(e.mean)} ± ${fmt(e.std, 2)} · ${e.sha?.slice(0, 7) ?? "no commit"}${e.worker ? ` · worker ${e.worker}` : ""}`)}</title></circle>`,
    )
    .join("");
  const kaggle = run.submissions
    .filter((s) => s.public_score !== null)
    .map((s) => {
      const cx = x(s.t);
      const cy = y(s.public_score as number);
      return `<path class="kaggle" d="M${cx},${cy - 6}L${cx + 6},${cy}L${cx},${cy + 6}L${cx - 6},${cy}Z"><title>${esc(`Kaggle public ${fmt(s.public_score)} · ${s.eval_id}`)}</title></path>`;
    })
    .join("");
  return `<svg class="chart" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="Score over time">${yTicks}${ticks}${refs}${stepPath(run.promoted, x, y, run.t1)}${dots}${kaggle}</svg>`;
}

const LANE_HEIGHT = 30;

function laneRow(
  lane: Lane,
  row: number,
  x: (t: number) => number,
  top: number,
): string {
  const y = top + row * LANE_HEIGHT;
  const label = lane.worker === null ? "run" : `worker ${lane.worker}`;
  const segments = lane.segments
    .map(
      (s) =>
        `<rect class="phase ${esc(s.phase.toLowerCase())}" x="${x(s.start)}" y="${y + 4}" width="${Math.max(1.5, x(s.end) - x(s.start))}" height="${LANE_HEIGHT - 8}"><title>${esc(`${s.phase}: ${s.summary}`)}</title></rect>`,
    )
    .join("");
  const evals = lane.evals
    .map(
      (e) =>
        `<circle class="tick-dot ${workerClass(e.worker)}" cx="${x(e.t)}" cy="${y + LANE_HEIGHT / 2}" r="3.5"><title>${esc(`${e.eval_id} · ${fmt(e.mean)}`)}</title></circle>`,
    )
    .join("");
  return `<text class="lane-label" x="${LEFT - 6}" y="${y + LANE_HEIGHT / 2 + 4}" text-anchor="end">${label}</text>${segments}${evals}`;
}

function gpuRow(
  run: BoardRun,
  row: number,
  x: (t: number) => number,
  top: number,
) {
  const y = top + row * LANE_HEIGHT;
  const bars = run.gpu_jobs
    .map(
      (j, i) =>
        `<rect class="gpu" x="${x(j.start)}" y="${y + 4 + (i % 2) * 11}" width="${Math.max(1.5, x(j.end) - x(j.start))}" height="10"><title>${esc(`${j.job_id} · ${j.gpus} GPU${j.gpus === 1 ? "" : "s"} · ${((j.end - j.start) / HOUR).toFixed(2)}h`)}</title></rect>`,
    )
    .join("");
  return `<text class="lane-label" x="${LEFT - 6}" y="${y + LANE_HEIGHT / 2 + 4}" text-anchor="end">GPU jobs</text>${bars}`;
}

export function laneChart(run: BoardRun, axis: TimeAxis): string {
  const rows = run.lanes.length + (run.gpu_jobs.length > 0 ? 1 : 0);
  const top = 8;
  const bottom = top + rows * LANE_HEIGHT;
  const height = bottom + 28;
  const { x, ticks } = xScale(run, axis, top, bottom, false);
  const lanes = run.lanes.map((lane, i) => laneRow(lane, i, x, top)).join("");
  const gpu =
    run.gpu_jobs.length > 0 ? gpuRow(run, run.lanes.length, x, top) : "";
  const merges = run.merges
    .map(
      (m) =>
        `<line class="merge" x1="${x(m.t)}" x2="${x(m.t)}" y1="${top}" y2="${bottom}"><title>${esc(`iteration ${m.iteration} ends: conclusions merged`)}</title></line>`,
    )
    .join("");
  return `<svg class="chart" viewBox="0 0 ${WIDTH} ${height}" role="img" aria-label="Worker lanes">${ticks}${lanes}${gpu}${merges}</svg>`;
}
