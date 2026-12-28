/**
 * What the TUI shows, as plain lines - kept apart from the components so it
 * can be tested without a renderer.
 */

import type {
  JobView,
  ResultsReport,
  ScoredEval,
  StatusReport,
} from "../infrastructure/control/ops.ts";
import type { OutputLine } from "../infrastructure/control/run-store.ts";
import { formatBudget } from "../infrastructure/ralph/budget.ts";
import type { VerifierRecord } from "../infrastructure/ralph/index.ts";
import type { RalphEvent } from "../infrastructure/ralph/templates.ts";
import { type ColorName, colors } from "./theme/colors.ts";
import { formatLogActivity } from "./widgets/log-event-formatter.ts";

export interface Line {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
  /** Wrap instead of cutting the line at the panel's edge */
  wrap?: boolean;
}

/**
 * Break a line at word boundaries so it fits `width`; continuation rows are
 * indented under the first. A word longer than a row is cut.
 */
export function wrapText(text: string, width: number): string[] {
  if (width < 8 || text.length <= width) return [text];
  const lead = text.slice(0, text.length - text.trimStart().length);
  const indent = `${lead}  `;
  const rows: string[] = [];
  let row = "";
  for (const word of text.trim().split(/\s+/)) {
    const prefix = rows.length === 0 ? lead : indent;
    const next = row ? `${row} ${word}` : prefix + word;
    if (next.length <= width) {
      row = next;
      continue;
    }
    if (row) rows.push(row);
    let rest = (rows.length === 0 ? lead : indent) + word;
    while (rest.length > width) {
      rows.push(rest.slice(0, width));
      rest = indent + rest.slice(width);
    }
    row = rest;
  }
  if (row) rows.push(row);
  return rows;
}

/** Lines as rows of at most `width`: wrapped where asked, cut with an ellipsis otherwise */
export function layoutLines(lines: Line[], width: number): Line[] {
  return lines.flatMap((l) =>
    l.wrap
      ? wrapText(l.text, width).map((text) => ({ ...l, text }))
      : [
          {
            ...l,
            text:
              l.text.length > width
                ? `${l.text.slice(0, Math.max(1, width - 1))}…`
                : l.text,
          },
        ],
  );
}

const line = (text: string, color?: string, extra: Partial<Line> = {}) => ({
  text,
  ...(color ? { color } : {}),
  ...extra,
});

const score = (e: ScoredEval) =>
  `${e.mean.toPrecision(5)} ± ${e.std.toPrecision(2)}`;
const sha = (e: ScoredEval) => e.sha?.slice(0, 7) ?? "—";

/** The run state as the header shows it */
export function runBadge(status: StatusReport | null): Line {
  if (!status) return line("loading…", colors.textMuted);
  const r = status.run;
  const of = `${r.iteration}/${r.max_iterations ?? "?"}`;
  switch (r.state) {
    case "idle":
      return line("○ idle", colors.textSecondary);
    case "starting":
      return line("◐ starting", colors.accentBlue);
    case "running":
      return line(`● running  iteration ${of}`, colors.accentGreen);
    case "paused":
      return line(`■ paused  iteration ${of}`, colors.accentYellow);
    default:
      return line(
        `○ ended: ${r.end_reason ?? "unknown"}  after iteration ${of}`,
        r.end_reason === "completed" ? colors.accentGreen : colors.accentYellow,
      );
  }
}

export function budgetLine(status: StatusReport | null): string {
  if (!status) return "";
  const b = formatBudget(status.budget);
  return `${b.usd} · ${b.time}${b.gpu ? ` · GPU ${b.gpu}` : ""}`;
}

export const isLive = (status: StatusReport | null) =>
  status !== null &&
  status.run.state !== "idle" &&
  status.run.state !== "ended";

/** Setup checklist, shown until the project is ready: what blocks first, then warnings */
export function setupLines(status: StatusReport): Line[] {
  const { checks } = status.setup;
  const passing = checks.filter((c) => c.status === "ok").length;
  const out: Line[] = [
    line(`${passing} of ${checks.length} checks pass`, colors.textSecondary),
    line(""),
  ];
  for (const wanted of ["missing", "warning"] as const) {
    for (const c of checks.filter((c) => c.status === wanted)) {
      out.push(
        line(
          `${wanted === "missing" ? "✗" : "!"} ${c.id}: ${c.detail}`,
          wanted === "missing" ? colors.accentRed : colors.accentYellow,
          { wrap: true },
        ),
      );
      if (c.fix) {
        out.push(line(`  → ${c.fix}`, colors.textSecondary, { wrap: true }));
      }
    }
  }
  return out;
}

/** Verified results: only runner-scored numbers */
export function resultLines(results: ResultsReport | null): Line[] {
  if (!results) return [line("loading…", colors.textMuted)];
  if (!results.metric) {
    return [
      line("No eval contract yet: nothing has been scored.", colors.textMuted),
    ];
  }
  const out: Line[] = [
    line(
      `${results.metric} (${results.direction})   baseline ${results.baseline_score ?? "?"}   target ${results.success_threshold ?? "?"}`,
      colors.textSecondary,
    ),
    results.incumbent
      ? line(
          `Incumbent  ${score(results.incumbent)}  ${sha(results.incumbent)}${results.search_target_met ? "  meets target (search)" : ""}`,
          colors.accentGreen,
          { bold: true },
        )
      : line("Incumbent  none promoted yet", colors.textSecondary),
  ];
  if (
    results.best_eval &&
    results.best_eval.eval_id !== results.incumbent?.eval_id
  ) {
    out.push(
      line(
        `Best eval  ${score(results.best_eval)}  ${sha(results.best_eval)}  (not promoted)`,
        colors.accentBlue,
      ),
    );
  }
  const exp = results.experiments;
  out.push(
    line(
      `Experiments ${exp.total}${exp.without_runner_eval ? `  (${exp.without_runner_eval} unverified)` : ""}`,
      colors.textSecondary,
    ),
  );
  if (results.completion) {
    const c = results.completion;
    out.push(
      line(
        `Completion ${c.type.replace("completion_", "")}${c.type !== "run_complete" && c.reason ? `: ${c.reason}` : ""}`,
        c.type === "run_complete" ? colors.accentGreen : colors.accentYellow,
      ),
    );
  }
  if (results.evals.length > 0) {
    out.push(line(""), line("Evals (newest first)", colors.textMuted));
    const promoted = new Set(
      results.promotions
        .filter((p) => p.verdict === "promoted")
        .map((p) => p.eval_id),
    );
    for (const e of results.evals) {
      out.push(
        line(
          `${promoted.has(e.eval_id) ? "★" : " "} ${score(e)}  ${sha(e)}  ${e.experiment ?? e.candidate ?? ""}${e.reported_mismatch ? "  ≠ agent's number" : ""}`,
          e.reported_mismatch
            ? colors.accentYellow
            : promoted.has(e.eval_id)
              ? colors.accentGreen
              : colors.text,
        ),
      );
    }
  }
  const last = results.promotions[0];
  if (last) {
    out.push(
      line(""),
      line("Last decision", colors.textMuted),
      line(
        `${last.verdict}: ${last.reason}`,
        last.verdict === "promoted" ? colors.accentGreen : colors.accentYellow,
        { wrap: true },
      ),
    );
  }
  return out;
}

const CHECK_MARK = { pass: "✓", fail: "✗", unknown: "?" } as const;

/**
 * The verifier's per-check results, newest first. They come from the runner's
 * store outside the project; the log only has the verdict and a coded reason.
 */
export function verifierLines(records: VerifierRecord[]): Line[] {
  if (records.length === 0) return [];
  const out: Line[] = [
    line(""),
    line("Verifier checks (newest first)", colors.textMuted),
  ];
  for (const r of records) {
    const checks = (["leakage", "protocol_change", "rubrics"] as const)
      .map((c) => `${c} ${CHECK_MARK[r.checks[c]] ?? "?"}`)
      .join("  ");
    out.push(
      line(
        `${r.verdict.padEnd(7)} ${r.hypothesis_id}  ${checks}`,
        r.verdict === "approve" ? colors.accentGreen : colors.accentYellow,
      ),
    );
    if (r.verifier_reason) {
      out.push(
        line(`  ${r.verifier_reason}`, colors.textSecondary, { wrap: true }),
      );
    }
  }
  return out;
}

const time = (ts: string | undefined) => {
  const d = ts ? new Date(ts) : null;
  return d && !Number.isNaN(d.getTime())
    ? d.toTimeString().slice(0, 5)
    : "     ";
};

/** Bookkeeping events that would drown the log; the header already shows the budget */
const QUIET = new Set(["budget_status", "budget_warning", "lock_migrated"]);

/** The research log, oldest first: what the agent says it is doing and what the runner decided */
export function activityLines(events: RalphEvent[]): Line[] {
  return events
    .filter((event) => !QUIET.has(event.type))
    .map((event, i) => {
      const a = formatLogActivity(event, i);
      const color = a.logEventDim
        ? colors.textMuted
        : (colors[a.logEventColor as ColorName] ?? colors.text);
      return line(
        `${time(event.ts)} ${a.logEventIcon ?? "."} ${event.type}: ${a.content.split("\n")[0] ?? ""}`,
        color,
      );
    });
}

/** The agent's raw output, oldest first */
export function outputLines(output: OutputLine[]): Line[] {
  const out: Line[] = [];
  for (const o of output) {
    const worker = o.worker ? `[w${o.worker}] ` : "";
    const first = (o.content.split("\n").find((l) => l.trim()) ?? "").trim();
    if (o.type === "iteration_marker") {
      out.push(line(first, colors.accentPurple, { bold: true }));
    } else if (o.type === "tool_call") {
      out.push(line(`${worker}→ ${first}`, colors.accentBlue));
    } else if (o.type === "tool_result") {
      out.push(line(`${worker}  ${first}`, colors.textMuted));
    } else if (o.type === "error") {
      out.push(line(`${worker}! ${first}`, colors.accentRed));
    } else {
      for (const l of o.content.split("\n")) {
        if (l.trim()) out.push(line(`${worker}${l.trimEnd()}`));
      }
    }
  }
  return out;
}

export function jobLines(jobs: JobView[], selected: number): Line[] {
  if (jobs.length === 0) return [line("no training jobs", colors.textMuted)];
  return jobs.map((j, i) =>
    line(
      `${i === selected ? "›" : " "} ${j.id}  pid ${j.pid}${j.alive ? "" : " (gone)"}  ${j.command}`,
      i === selected ? colors.accentCyan : colors.text,
    ),
  );
}

/** The keys that do something right now */
export function keyHints(
  status: StatusReport | null,
  jobs: number,
  view: "activity" | "output" | "job",
): string {
  const live = isLive(status);
  const keys = [
    live ? "s stop" : "s start",
    ...(live ? ["h hint"] : ["+/- iterations"]),
    ...(status?.run.state === "paused" ? ["r relock", "x end run"] : []),
    view === "activity" ? "o output" : "o activity",
    ...(jobs > 0 ? ["↑↓ job", "t stop job", "w job log"] : []),
    "q quit",
  ];
  return keys.join("   ");
}
