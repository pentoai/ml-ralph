/**
 * `ml-ralph board` - one static HTML page with a tab per run
 *
 * Each tab shows the incumbent over time with every runner eval as a dot
 * (coloured by worker) and the Kaggle public scores next to them, every
 * tested idea, the submissions, and one lane per worker with its phases,
 * evals, GPU jobs and the points where the workers' conclusions merged. Long
 * idle stretches are collapsed on both time axes, with a toggle back to real
 * time. The page has no scripts and loads nothing, so it opens anywhere.
 */

import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { formatBudget } from "../ralph/budget.ts";
import {
  elapsed,
  esc,
  fmt,
  laneChart,
  scoreChart,
  workerClass,
} from "./board-charts.ts";
import { type BoardRun, deriveRun, type IdeaRow } from "./board-data.ts";
import {
  collapsedAxis,
  idleGaps,
  idleLabel,
  realAxis,
  type TimeAxis,
} from "./board-time.ts";
import type { OpResult } from "./setup.ts";
import { parseSnapshot, type Snapshot, takeSnapshot } from "./snapshot.ts";

type Env = Record<string, string | undefined>;

const STYLE = `
:root{--bg:#fafaf9;--fg:#1c1917;--muted:#78716c;--line:#e7e5e4;--card:#fff;--w0:#0f766e;--w1:#2563eb;--w2:#ea580c;--kaggle:#9333ea;--inc:#1c1917;
--understand:#c4b5fd;--strategize:#93c5fd;--execute:#6ee7b7;--reflect:#fcd34d;--gpu:#f472b6}
@media (prefers-color-scheme:dark){:root{--bg:#1c1917;--fg:#f5f5f4;--muted:#a8a29e;--line:#44403c;--card:#292524;--inc:#f5f5f4;
--understand:#7c3aed;--strategize:#2563eb;--execute:#059669;--reflect:#d97706;--gpu:#db2777}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,sans-serif}
main{max-width:1040px;margin:0 auto;padding:16px}h1{font-size:20px;margin:0 0 4px}h2{font-size:15px;margin:24px 0 8px}
.sub{color:var(--muted);margin:0 0 12px}.tabs>input{position:absolute;opacity:0}.tabs>label{display:inline-block;padding:6px 12px;margin:0 4px 8px 0;border:1px solid var(--line);border-radius:999px;cursor:pointer}
.panel{display:none}.tiles{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:8px}
.tile{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 10px}.tile b{display:block;font-size:17px}.tile span{color:var(--muted);font-size:12px}
.chart{width:100%;height:auto;background:var(--card);border:1px solid var(--line);border-radius:8px}
.grid{stroke:var(--line)}.tick,.lane-label,.ref-label{fill:var(--muted);font-size:11px}
.baseline,.target{stroke:var(--muted);stroke-dasharray:4 4}.target{stroke-dasharray:1 3}
.incumbent{fill:none;stroke:var(--inc);stroke-width:2}.kaggle{fill:var(--kaggle)}
.dot,.tick-dot{stroke:var(--card);stroke-width:1}.w0{fill:var(--w0)}.w1{fill:var(--w1)}.w2{fill:var(--w2)}
.phase.understand{fill:var(--understand)}.phase.strategize{fill:var(--strategize)}.phase.execute{fill:var(--execute)}.phase.reflect{fill:var(--reflect)}
.gpu{fill:var(--gpu)}.merge{stroke:var(--fg);stroke-dasharray:2 3;opacity:.6}
.gap rect{fill:var(--line);opacity:.55}.gap line{stroke:var(--muted);stroke-dasharray:3 2}.gap-label{fill:var(--muted);font-size:11px}
.collapse{position:absolute;opacity:0}.collapse+label{display:inline-block;margin:8px 0 0;padding:4px 10px;border:1px solid var(--line);border-radius:999px;cursor:pointer;color:var(--muted);font-size:12px}
.collapse+label::before{content:"☐ "}.collapse:checked+label::before{content:"☑ "}.collapse:focus-visible+label{outline:2px solid var(--w1)}
.collapse:checked~.t-real,.collapse:not(:checked)~.t-compact{display:none}
.legend{display:flex;flex-wrap:wrap;gap:12px;color:var(--muted);font-size:12px;margin:6px 0}.legend i{display:inline-block;width:10px;height:10px;border-radius:50%;margin-right:4px;vertical-align:-1px}
.scroll{overflow-x:auto}table{border-collapse:collapse;width:100%;font-size:13px}th,td{text-align:left;padding:5px 8px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--muted);font-weight:600}td.num{font-variant-numeric:tabular-nums;white-space:nowrap}code{font-size:12px}.empty{color:var(--muted)}
`;

function tabCss(count: number): string {
  return Array.from(
    { length: count },
    (_, i) =>
      `#tab${i}:checked~.panels #panel${i}{display:block}#tab${i}:checked+label{background:var(--fg);color:var(--bg)}`,
  ).join("");
}

function tiles(run: BoardRun): string {
  const s = run.snapshot;
  const r = s.results;
  const budget = formatBudget(s.status.budget);
  const publicScores = run.submissions.flatMap((x) =>
    x.public_score === null ? [] : [x.public_score],
  );
  const bestPublic =
    publicScores.length === 0
      ? null
      : r.direction === "min"
        ? Math.min(...publicScores)
        : Math.max(...publicScores);
  const items: Array<[string, string]> = [
    [
      `${esc(s.status.run.state)}${s.status.run.end_reason ? ` (${esc(s.status.run.end_reason)})` : ""}`,
      `run · iteration ${s.status.run.iteration}/${s.status.run.max_iterations ?? "?"}`,
    ],
    [
      fmt(r.incumbent?.mean),
      `incumbent ${esc(r.metric ?? "")} (${esc(r.direction ?? "?")})`,
    ],
    [fmt(r.baseline_score), "baseline"],
    [fmt(bestPublic), "best Kaggle public"],
    [String(run.evals.length), "runner evals"],
    [String(run.ideas.length), "ideas tested"],
    [esc(budget.usd), "spend"],
    [esc(budget.time), "time"],
  ];
  return `<div class="tiles">${items.map(([v, l]) => `<div class="tile"><b>${v}</b><span>${l}</span></div>`).join("")}</div>`;
}

const legend = (run: BoardRun) => {
  const workers = run.lanes.map((l) => l.worker);
  const dots = workers
    .map(
      (w) =>
        `<span><i class="${workerClass(w)}" style="background:var(--${workerClass(w)})"></i>${w === null ? "eval" : `worker ${w} eval`}</span>`,
    )
    .join("");
  return `<div class="legend">${dots}<span><i style="background:var(--inc);border-radius:0;height:2px"></i>incumbent (promoted, runner-scored)</span><span><i style="background:var(--kaggle)"></i>Kaggle public score</span><span>dashed: baseline · dotted: target</span></div>`;
};

const laneLegend = `<div class="legend">${["understand", "strategize", "execute", "reflect"].map((p) => `<span><i style="background:var(--${p});border-radius:2px"></i>${p.toUpperCase()}</span>`).join("")}<span><i style="background:var(--gpu);border-radius:2px"></i>GPU job</span><span>dashed line: iteration end, conclusions merged</span></div>`;

function ideaCells(row: IdeaRow, t0: number): string {
  const e = row.eval;
  return [
    `<td class="num">${elapsed(row.t, t0)}</td>`,
    `<td>${row.worker ?? "—"}</td>`,
    `<td><code>${esc(row.hypothesis_id ?? "—")}</code></td>`,
    `<td>${esc(row.idea)}</td>`,
    `<td><code>${esc(e?.eval_id ?? "—")}</code></td>`,
    `<td class="num">${e ? `${fmt(e.mean)} ± ${fmt(e.std, 2)}` : "—"}</td>`,
    `<td><code>${esc(e?.sha?.slice(0, 7) ?? "—")}</code></td>`,
    `<td>${esc(row.runner ?? "—")}</td>`,
    `<td>${esc(row.agent ?? "—")}</td>`,
  ].join("");
}

function ideasTable(run: BoardRun): string {
  if (run.ideas.length === 0) {
    return `<p class="empty">No hypothesis or eval yet.</p>`;
  }
  const head = [
    "When",
    "Worker",
    "Hypothesis",
    "Idea",
    "Eval",
    "Score (runner)",
    "Commit",
    "Runner decision",
    "Agent decision (claim)",
  ]
    .map((h) => `<th>${h}</th>`)
    .join("");
  const rows = run.ideas
    .map((row) => `<tr>${ideaCells(row, run.t0)}</tr>`)
    .join("");
  return `<div class="scroll"><table><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}

function submissionsTable(run: BoardRun): string {
  if (run.submissions.length === 0) {
    return `<p class="empty">Nothing submitted to Kaggle yet (\`ml-ralph submit\`).</p>`;
  }
  const rows = run.submissions
    .map(
      (s) =>
        `<tr><td class="num">${elapsed(s.t, run.t0)}</td><td><code>${esc(s.eval_id)}</code></td><td><code>${esc(s.sha.slice(0, 7))}</code></td><td class="num">${fmt(s.search_score)}</td><td class="num">${fmt(s.public_score)}</td><td class="num">${fmt(s.private_score)}</td><td>${esc(s.status)}</td></tr>`,
    )
    .join("");
  return `<div class="scroll"><table><thead><tr><th>When</th><th>Eval</th><th>Commit</th><th>Search score</th><th>Public</th><th>Private</th><th>Status</th></tr></thead><tbody>${rows}</tbody></table></div>`;
}

/** The score chart and the worker lanes on one time axis */
const charts = (run: BoardRun, axis: TimeAxis) =>
  `<h2>Score over time</h2>${scoreChart(run, axis)}${legend(run)}
<h2>Workers</h2>${laneChart(run, axis)}${laneLegend}`;

/**
 * With idle stretches (a run stopped and started again later), the charts
 * come twice: collapsed by default, and in real time behind a toggle. CSS
 * only, so the page still has no scripts.
 */
function timeline(run: BoardRun, i: number): string {
  const real = realAxis(run.t0, run.t1);
  const gaps = idleGaps(run);
  if (gaps.length === 0) return charts(run, real);
  const idle = gaps.map(idleLabel).join(", ");
  return `<input type="checkbox" class="collapse" id="collapse${i}" checked><label for="collapse${i}">Collapse idle periods (${esc(idle)})</label>
<div class="t-compact">${charts(run, collapsedAxis(run.t0, run.t1, gaps))}</div>
<div class="t-real">${charts(run, real)}</div>`;
}

function panel(run: BoardRun, i: number): string {
  const s = run.snapshot;
  return `<section class="panel" id="panel${i}">
<h1>${esc(run.name)}</h1>
<p class="sub">${esc(s.project_path)} · snapshot ${esc(s.taken_at)} · started ${esc(new Date(run.t0).toISOString())}</p>
${tiles(run)}
${timeline(run, i)}
<h2>Every tested idea</h2>${ideasTable(run)}
<h2>Kaggle submissions</h2>${submissionsTable(run)}
</section>`;
}

export function renderBoard(snapshots: Snapshot[], now = new Date()): string {
  const runs = snapshots.map(deriveRun);
  const tabs = runs
    .map(
      (run, i) =>
        `<input type="radio" name="tab" id="tab${i}"${i === 0 ? " checked" : ""}><label for="tab${i}">${esc(run.name)}</label>`,
    )
    .join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>ml-ralph board</title><style>${STYLE}${tabCss(runs.length)}</style></head>
<body><main><p class="sub">ml-ralph board · built ${esc(now.toISOString())} · every score is the runner's own or Kaggle's</p>
<div class="tabs">${tabs}<div class="panels">${runs.map(panel).join("")}</div></div>
</main></body></html>
`;
}

/** A snapshot from a file `ml-ralph snapshot` wrote, or taken now from a project directory */
async function loadSource(
  source: string,
  env: Env,
): Promise<OpResult<{ snapshot: Snapshot }>> {
  const isDir = await stat(source)
    .then((s) => s.isDirectory())
    .catch(() => false);
  if (isDir) return takeSnapshot(source, env);
  let value: unknown;
  try {
    value = await Bun.file(source).json();
  } catch {
    return { ok: false, error: `${source}: not a readable JSON file` };
  }
  const parsed = parseSnapshot(value);
  return parsed.ok
    ? parsed
    : { ok: false, error: `${source}: ${parsed.error}` };
}

export async function buildBoard(
  sources: string[],
  out: string,
  env: Env = process.env,
): Promise<OpResult<{ path: string; runs: string[] }>> {
  if (sources.length === 0) {
    return { ok: false, error: "name at least one snapshot file or project" };
  }
  const snapshots: Snapshot[] = [];
  for (const source of sources) {
    const loaded = await loadSource(resolve(source), env);
    if (!loaded.ok) return loaded;
    snapshots.push(loaded.snapshot);
  }
  const path = resolve(out);
  await Bun.write(path, renderBoard(snapshots));
  return { ok: true, path, runs: snapshots.map((s) => s.name) };
}
