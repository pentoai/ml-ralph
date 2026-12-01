/**
 * Board data - what one tab of the board shows, derived from a snapshot
 *
 * Scores come only from the runner: its scored evals (results), the means it
 * wrote into promotion events, and the Kaggle scores `submit` recorded.
 * Numbers the research agent put in its own events are never read.
 */

import type { ScoredEval } from "./ops.ts";
import type { Snapshot } from "./snapshot.ts";

type Event = Record<string, unknown>;

interface BoardEval {
  eval_id: string;
  t: number;
  mean: number;
  std: number;
  /** null: a single-worker run, or an eval the runner ran itself (ablations) */
  worker: number | null;
  sha: string | null;
}

interface BoardPoint {
  t: number;
  score: number;
  eval_id: string;
}

interface BoardSubmission {
  t: number;
  eval_id: string;
  sha: string;
  search_score: number | null;
  public_score: number | null;
  private_score: number | null;
  status: string;
}

export interface IdeaRow {
  t: number;
  worker: number | null;
  hypothesis_id: string | null;
  idea: string;
  eval: ScoredEval | null;
  /** The runner's promotion verdict on this eval */
  runner: string | null;
  /** The agent's last decision on the hypothesis (a claim, not a verified result) */
  agent: string | null;
}

interface PhaseSegment {
  start: number;
  end: number;
  phase: string;
  summary: string;
}

export interface Lane {
  worker: number | null;
  segments: PhaseSegment[];
  evals: BoardEval[];
}

interface GpuJobBar {
  job_id: string;
  start: number;
  end: number;
  gpus: number;
}

export interface BoardRun {
  name: string;
  taken_at: string;
  snapshot: Snapshot;
  t0: number;
  t1: number;
  evals: BoardEval[];
  /** The incumbent over time: each promotion and the runner's mean of the promoted eval */
  promoted: BoardPoint[];
  submissions: BoardSubmission[];
  ideas: IdeaRow[];
  lanes: Lane[];
  gpu_jobs: GpuJobBar[];
  /** When the workers' conclusions were merged (each iteration's end, with 2 workers) */
  merges: Array<{ t: number; iteration: number }>;
}

const time = (value: unknown): number | null => {
  if (typeof value !== "string") return null;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : null;
};
const str = (value: unknown): string | null =>
  typeof value === "string" ? value : null;
const workerOf = (e: Event): number | null =>
  typeof e.worker === "number" ? e.worker : null;
const ofType = (events: Event[], type: string) =>
  events.filter((e) => e.type === type);

/** The last event of each key, in log order */
function lastBy(events: Event[], key: string): Map<string, Event> {
  const map = new Map<string, Event>();
  for (const e of events) {
    const k = str(e[key]);
    if (k) map.set(k, e);
  }
  return map;
}

function deriveEvals(s: Snapshot, events: Event[]): BoardEval[] {
  const evalEvents = lastBy(ofType(events, "eval"), "eval_id");
  const rows: BoardEval[] = [];
  for (const row of s.results.evals) {
    const event = evalEvents.get(row.eval_id);
    const t = time(row.ts) ?? time(event?.ts);
    if (t === null) continue;
    rows.push({
      eval_id: row.eval_id,
      t,
      mean: row.mean,
      std: row.std,
      worker: event ? workerOf(event) : null,
      sha: row.sha,
    });
  }
  return rows.sort((a, b) => a.t - b.t);
}

function derivePromoted(s: Snapshot, events: Event[]): BoardPoint[] {
  const means = new Map(s.results.evals.map((e) => [e.eval_id, e.mean]));
  const points: BoardPoint[] = [];
  for (const e of ofType(events, "promotion")) {
    const id = str(e.candidate_eval_id);
    const t = time(e.ts);
    if (e.verdict !== "promoted" || !id || t === null) continue;
    const score =
      means.get(id) ??
      (typeof e.candidate_mean === "number" ? e.candidate_mean : null);
    if (score !== null) points.push({ t, score, eval_id: id });
  }
  return points;
}

function deriveSubmissions(s: Snapshot): BoardSubmission[] {
  return s.submissions
    .flatMap((r) => {
      const t = time(r.ts);
      return t === null
        ? []
        : [
            {
              t,
              eval_id: r.eval_id,
              sha: r.sha,
              search_score: r.search_score,
              public_score: r.public_score,
              private_score: r.private_score,
              status: r.status,
            },
          ];
    })
    .sort((a, b) => a.t - b.t);
}

function deriveIdeas(s: Snapshot, events: Event[]): IdeaRow[] {
  const verdicts = lastBy(ofType(events, "promotion"), "candidate_eval_id");
  const decisions = lastBy(ofType(events, "decision"), "hypothesis_id");
  const evalTimes = new Map(
    ofType(events, "eval").map((e) => [str(e.eval_id), e]),
  );
  const byHypothesis = new Map<string, ScoredEval[]>();
  const loose: ScoredEval[] = [];
  for (const row of s.results.evals) {
    const id = row.hypothesis_id;
    if (!id) loose.push(row);
    else byHypothesis.set(id, [...(byHypothesis.get(id) ?? []), row]);
  }
  const runnerVerdict = (evalId: string) => {
    const p = verdicts.get(evalId);
    return p ? `${String(p.verdict)}: ${String(p.reason ?? "")}` : null;
  };
  const evalRow = (row: ScoredEval, base: Omit<IdeaRow, "eval" | "runner">) => {
    const event = evalTimes.get(row.eval_id);
    return {
      ...base,
      t: time(row.ts) ?? time(event?.ts) ?? base.t,
      worker: event ? workerOf(event) : base.worker,
      eval: row,
      runner: runnerVerdict(row.eval_id),
    };
  };

  const rows: IdeaRow[] = [];
  for (const h of ofType(events, "hypothesis")) {
    const id = str(h.id);
    if (!id) continue;
    const decision = decisions.get(id);
    const base = {
      t: time(h.ts) ?? 0,
      worker: workerOf(h),
      hypothesis_id: id,
      idea: str(h.claim) ?? str(h.hypothesis) ?? "",
      agent: decision
        ? `${String(decision.action)}: ${String(decision.reason ?? "")}`
        : null,
    };
    const scored = byHypothesis.get(id) ?? [];
    if (scored.length === 0) rows.push({ ...base, eval: null, runner: null });
    for (const row of scored) rows.push(evalRow(row, base));
  }
  for (const row of loose) {
    rows.push(
      evalRow(row, {
        t: 0,
        worker: null,
        hypothesis_id: null,
        idea: row.experiment ?? row.candidate ?? "",
        agent: null,
      }),
    );
  }
  return rows.sort((a, b) => a.t - b.t);
}

/**
 * One lane per worker. A phase event opens a segment; the worker's next phase
 * event or the budget_status it logs at the end of its iteration closes it.
 */
function deriveLanes(events: Event[], evals: BoardEval[], end: number): Lane[] {
  const workers = [
    ...new Set(
      ofType(events, "phase")
        .map(workerOf)
        .filter((w) => w !== null),
    ),
  ].sort((a, b) => (a as number) - (b as number));
  const ids: Array<number | null> = workers.length > 0 ? workers : [null];
  return ids.map((worker) => {
    const marks = events.filter(
      (e) =>
        (e.type === "phase" || e.type === "budget_status") &&
        workerOf(e) === worker &&
        time(e.ts) !== null,
    );
    const segments: PhaseSegment[] = [];
    marks.forEach((e, i) => {
      if (e.type !== "phase") return;
      const next = marks[i + 1];
      segments.push({
        start: time(e.ts) as number,
        end: next ? (time(next.ts) as number) : end,
        phase: String(e.phase),
        summary: String(e.summary ?? ""),
      });
    });
    return {
      worker,
      segments,
      evals: evals.filter((e) => e.worker === worker),
    };
  });
}

function deriveMerges(events: Event[]): BoardRun["merges"] {
  const ends = new Map<number, number>();
  const workers = new Set<number>();
  for (const e of ofType(events, "budget_status")) {
    const w = workerOf(e);
    const t = time(e.ts);
    if (w === null || t === null || typeof e.iteration !== "number") continue;
    workers.add(w);
    ends.set(e.iteration, Math.max(ends.get(e.iteration) ?? t, t));
  }
  if (workers.size < 2) return [];
  return [...ends].map(([iteration, t]) => ({ t, iteration }));
}

function timeSpan(s: Snapshot, events: Event[]): { t0: number; t1: number } {
  const times = [
    ...events.map((e) => time(e.ts)),
    ...s.submissions.map((r) => time(r.ts)),
  ].filter((t): t is number => t !== null);
  const taken = time(s.taken_at) ?? Date.now();
  const live = s.status.run.state !== "idle" && s.status.run.state !== "ended";
  const t0 = times.length > 0 ? Math.min(...times) : taken;
  const last = times.length > 0 ? Math.max(...times) : taken;
  const t1 = live ? Math.max(last, taken) : last;
  return { t0, t1: t1 > t0 ? t1 : t0 + 60_000 };
}

export function deriveRun(s: Snapshot): BoardRun {
  const events = s.events as unknown as Event[];
  const { t0, t1 } = timeSpan(s, events);
  const evals = deriveEvals(s, events);
  return {
    name: s.name,
    taken_at: s.taken_at,
    snapshot: s,
    t0,
    t1,
    evals,
    promoted: derivePromoted(s, events),
    submissions: deriveSubmissions(s),
    ideas: deriveIdeas(s, events),
    lanes: deriveLanes(events, evals, t1),
    gpu_jobs: s.gpu_jobs.map((j) => ({
      job_id: j.job_id,
      start: j.started_at,
      end: j.ended_at ?? j.last_seen,
      gpus: j.gpus,
    })),
    merges: deriveMerges(events),
  };
}
