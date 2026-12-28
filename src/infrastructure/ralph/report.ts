/**
 * report.md - the short, auditable record the runner writes when a run ends,
 * built only from its own records: log.jsonl, and the incumbent.json and
 * metrics.json kept in the records store outside the project (records.ts).
 * The agent can read report.md once the run goes on (`ml-ralph continue`), so
 * it carries the sealed holdout score only when the run completed.
 */

import type { AblationOutcome, AblationRow } from "./ablation.ts";
import { readEvalMetrics } from "./eval-metrics.ts";
import { readHoldoutScore } from "./holdout.ts";
import { readIncumbent } from "./promotion.ts";
import {
  isLegacyVerifierEvent,
  VERIFIER_REASONS,
  type VerifierReason,
} from "./verifier-records.ts";

/** Why a run ended, as the report states it */
export type ReportEndReason =
  | "run_complete"
  | "budget_exhausted"
  | "max_iterations"
  | "idle"
  | "user_quit"
  | "error"
  | "contract_changed"
  | "eval_gate_failed"
  | "holdout_access"
  | "records_access";

export const REPORTS_DIR = ".ml-ralph/reports";
const NO_PROMOTION_LINE = "no candidate was promoted";
const NOT_SCORED = "not scored";
const WITHHELD = "withheld (run not complete)";
const MAX_CLAIM_CHARS = 300;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

type LogEvent = Record<string, unknown>;

/** The events of log.jsonl; a torn or non-object line is skipped */
export function parseLog(text: string): LogEvent[] {
  const events: LogEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const e: unknown = JSON.parse(line);
      if (typeof e === "object" && e !== null && !Array.isArray(e)) {
        events.push(e as LogEvent);
      }
    } catch {
      // A torn line is not a record
    }
  }
  return events;
}

const oneLine = (value: unknown) => {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .replace(/[[\]]/g, "")
    .trim();
  return text.length > MAX_CLAIM_CHARS
    ? `${text.slice(0, MAX_CLAIM_CHARS - 3)}...`
    : text;
};
const isNumber = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** A hypothesis id the agent chose, kept only when it cannot pass for a number */
const hypothesisLabel = (value: unknown) =>
  typeof value === "string" && /^[A-Za-z][\w-]{0,30}$/.test(value)
    ? value
    : "a hypothesis";

/**
 * One line per finding, each ending in `[eval:<eval_id>]` with an eval_id the
 * runner's own `eval` events know. Every number comes from those events: an
 * agent's experiment event only says that it logged an experiment against a
 * real eval, never what it observed, and promotion reasons stay out too.
 */
export function buildClaims(events: LogEvent[]): string[] {
  const claims: string[] = [];
  const known = new Set<string>();
  // Ablation evals scored a worktree that is gone; the Ablations table links them instead
  const ablated = new Set(
    events.flatMap((e) =>
      e.type === "ablation" && typeof e.eval_id === "string" ? [e.eval_id] : [],
    ),
  );
  for (const e of events) {
    if (e.type !== "eval" || typeof e.eval_id !== "string") continue;
    if (ablated.has(e.eval_id)) continue;
    known.add(e.eval_id);
    const text =
      e.status === "ok" && isNumber(e.mean)
        ? `Eval of ${oneLine(e.candidate)} scored mean ${e.mean}${isNumber(e.std) ? ` (std ${e.std})` : ""} on the search split`
        : `Eval of ${oneLine(e.candidate)} failed`;
    claims.push(`- ${text} [eval:${e.eval_id}]`);
  }
  for (const e of events) {
    if (e.type === "promotion" && typeof e.candidate_eval_id === "string") {
      if (known.has(e.candidate_eval_id)) {
        claims.push(
          `- The runner ${e.verdict === "promoted" ? "promoted" : "rejected"} this candidate [eval:${e.candidate_eval_id}]`,
        );
      }
    } else if (
      e.type === "experiment" &&
      typeof e.eval_id === "string" &&
      known.has(e.eval_id)
    ) {
      claims.push(
        `- The agent logged an experiment for ${hypothesisLabel(e.hypothesis_id)} against this eval; its own metrics are not repeated here [eval:${e.eval_id}]`,
      );
    }
  }
  return claims;
}

/**
 * Lines of a report's Claims section that fail the audit: a claim with a
 * number must end in `[eval:<id>]` where <id> is an `eval` event in the log,
 * and every standalone number in it must be that eval's recorded mean or std.
 * Digits inside identifiers (h001, H-1) and in the candidate path are not numbers here.
 * Rows of the Ablations table are audited too (auditAblations).
 */
export function auditClaims(report: string, logText: string): string[] {
  const recorded = new Map<string, Set<number>>();
  const candidates = new Map<string, string>();
  for (const e of parseLog(logText)) {
    if (e.type !== "eval" || typeof e.eval_id !== "string") continue;
    recorded.set(e.eval_id, new Set([e.mean, e.std].filter(isNumber)));
    candidates.set(e.eval_id, oneLine(e.candidate));
  }
  const section = report.split(/^## Claims$/m)[1]?.split(/^## /m)[0] ?? "";
  const unlinked = section
    .split("\n")
    .filter((l) => l.startsWith("- ") && /\d/.test(l))
    .filter((l) => {
      const id = l.match(/\[eval:([^\]]+)\]$/)?.[1];
      const values = id === undefined ? undefined : recorded.get(id);
      if (!values) return true;
      // Only the exact recorded candidate is exempt; any other text there is audited
      const candidate = `- Eval of ${candidates.get(id ?? "")} `;
      const trimmed = l.slice(0, l.lastIndexOf("[eval:"));
      const body = trimmed.startsWith(candidate)
        ? `- Eval of ${trimmed.slice(candidate.length)}`
        : trimmed;
      const numbers = body.match(
        /(?<![\w.-])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?(?![\w])/g,
      );
      return (numbers ?? []).some((n) => !values.has(Number(n)));
    });
  return [...unlinked, ...auditAblations(report, logText)];
}

const ABLATIONS_DISABLED_LINE = "Ablations disabled";
const NO_ABLATIONS_LINE = "No promoted changes to ablate";
const ABLATION_HEADER = "| Reverted commit | Mean | Std | Eval | Status |";

const cell = (text: string) => oneLine(text).replace(/\|/g, "/");

function ablationRow(r: AblationRow): string {
  const status =
    r.status === "ok" ? "ok" : `${r.status}: ${cell(r.reason ?? "unknown")}`;
  const link = r.evalId ? `[eval:${cell(r.evalId)}]` : "-";
  const num = (n: number | undefined) =>
    r.status === "ok" && isNumber(n) ? String(n) : "-";
  return `| ${cell(r.sha.slice(0, 12))} | ${num(r.mean)} | ${num(r.std)} | ${link} | ${status} |`;
}

/** The report's Ablations section: a table linking each row to its eval, or why there is none */
function ablationSection(outcome: AblationOutcome | undefined): string[] {
  if (!outcome) return [];
  const body =
    outcome.state === "disabled"
      ? [ABLATIONS_DISABLED_LINE]
      : outcome.state === "none"
        ? [NO_ABLATIONS_LINE]
        : [
            "Each row reverts one commit between the baseline and ralph/best and re-scores the result over the contract seeds. Evidence only: nothing was promoted.",
            "",
            ABLATION_HEADER,
            "| --- | --- | --- | --- | --- |",
            ...outcome.rows.map(ablationRow),
          ];
  return ["## Ablations", "", ...body, ""];
}

/**
 * Rows of a report's Ablations table that fail the audit: an ok row must link
 * to an `eval` event in the log whose recorded mean and std it repeats, and a
 * failed row may link only to an eval the log knows.
 */
function auditAblations(report: string, logText: string): string[] {
  const recorded = new Map<string, { mean: unknown; std: unknown }>();
  for (const e of parseLog(logText)) {
    if (e.type === "eval" && typeof e.eval_id === "string") {
      recorded.set(e.eval_id, { mean: e.mean, std: e.std });
    }
  }
  const section = report.split(/^## Ablations$/m)[1]?.split(/^## /m)[0] ?? "";
  return section
    .split("\n")
    .filter((l) => l.startsWith("| ") && l !== ABLATION_HEADER)
    .filter((l) => !/^\|( --- \|)+$/.test(l))
    .filter((l) => {
      const cells = l
        .split("|")
        .slice(1, -1)
        .map((c) => c.trim());
      if (cells.length !== 5) return true;
      const [, mean, std, link, status] = cells as [
        string,
        string,
        string,
        string,
        string,
      ];
      const id = link.match(/^\[eval:([^\]]+)\]$/)?.[1];
      const known = id === undefined ? undefined : recorded.get(id);
      if (status !== "ok") {
        return id !== undefined && !known;
      }
      return (
        !known ||
        Number(mean) !== known.mean ||
        Number(std) !== known.std ||
        mean === "-" ||
        std === "-"
      );
    });
}

export interface ReportInput {
  projectPath: string;
  runId: string;
  endReason: ReportEndReason;
  /** The ablation phase's result; set only for a completed run */
  ablation?: AblationOutcome;
  now?: Date;
}

async function readProblem(projectPath: string): Promise<string> {
  try {
    const prd = (await Bun.file(
      `${projectPath}/.ml-ralph/prd.json`,
    ).json()) as { problem?: unknown };
    // One line, so a "## Claims" line in it cannot open a second Claims section
    const problem =
      typeof prd.problem === "string"
        ? prd.problem.replace(/\s+/g, " ").trim()
        : "";
    return problem || "not recorded in prd.json";
  } catch {
    return "not recorded in prd.json";
  }
}

/**
 * The verifier's verdict and coded reason, never its checks (those stay in the
 * runner's store): for the incumbent's promotion, and the run's last verdict
 * when that is a different one. Events from before the store are skipped.
 */
function verifierVerdictLines(
  events: LogEvent[],
  incumbentVerifierId?: string,
): string[] {
  const verdicts = events.filter(
    (e) =>
      e.type === "verifier_verdict" &&
      !isLegacyVerifierEvent(e) &&
      (e.verdict === "approve" || e.verdict === "reject") &&
      VERIFIER_REASONS.includes(e.reason as VerifierReason),
  );
  const text = (e: LogEvent) => `${e.verdict} (${e.reason})`;
  const lines: string[] = [];
  const forIncumbent = incumbentVerifierId
    ? verdicts.findLast((e) => e.verifier_id === incumbentVerifierId)
    : undefined;
  if (forIncumbent)
    lines.push(`- Incumbent verifier verdict: ${text(forIncumbent)}`);
  const last = verdicts.at(-1);
  if (last && last !== forIncumbent) {
    lines.push(`- Last verifier verdict: ${text(last)}`);
  }
  return lines;
}

/**
 * The incumbent's holdout score as report.md may state it. Only the runner's
 * own end reason unlocks the number: the agent can write log.jsonl, so a
 * run_complete line there proves nothing.
 */
async function holdoutText(
  projectPath: string,
  evalId: string,
  endReason: ReportEndReason,
  events: LogEvent[],
): Promise<string> {
  const recorded = await readHoldoutScore(projectPath, evalId).catch(
    () => null,
  );
  if (endReason !== "run_complete") return recorded ? WITHHELD : NOT_SCORED;
  const done = events.findLast(
    (e) => e.type === "run_complete" && e.eval_id === evalId,
  );
  const score = isNumber(done?.holdout_score)
    ? done.holdout_score
    : recorded?.score;
  return score === undefined ? NOT_SCORED : String(score);
}

async function incumbentLines(
  projectPath: string,
  endReason: ReportEndReason,
  events: LogEvent[],
): Promise<string[]> {
  const read = await readIncumbent(projectPath);
  if (read.state === "none") return [`- Incumbent: ${NO_PROMOTION_LINE}`];
  if (read.state === "invalid") {
    return ["- Incumbent: incumbent.json is unreadable; no score or SHA"];
  }
  const { incumbent } = read;
  const metrics = await readEvalMetrics(projectPath, incumbent.eval_id);
  const search =
    metrics?.status === "ok" ? String(metrics.mean) : "not available";
  const holdout = await holdoutText(
    projectPath,
    incumbent.eval_id,
    endReason,
    events,
  );
  return [
    `- Incumbent eval: ${incumbent.eval_id}`,
    `- Search score: ${search}`,
    `- Holdout score: ${holdout}`,
    `- SHA: ${incumbent.ref}`,
  ];
}

/** Render report.md from the project's records */
async function renderReport(input: ReportInput): Promise<string> {
  const { projectPath } = input;
  const logFile = Bun.file(`${projectPath}/.ml-ralph/log.jsonl`);
  const events = parseLog((await logFile.exists()) ? await logFile.text() : "");
  const claims = buildClaims(events);
  return [
    "# Run report",
    "",
    `Run: ${input.runId}`,
    `Written: ${(input.now ?? new Date()).toISOString()}`,
    "",
    "## Problem",
    "",
    await readProblem(projectPath),
    "",
    "## Result",
    "",
    `- End reason: ${input.endReason}`,
    ...(await incumbentLines(projectPath, input.endReason, events)),
    ...verifierVerdictLines(
      events,
      await readIncumbent(projectPath).then((r) =>
        r.state === "ok" ? r.incumbent.verifier_id : undefined,
      ),
    ),
    "",
    "## Claims",
    "",
    ...(claims.length > 0
      ? claims
      : ["No claims: the log has no runner evals."]),
    "",
    ...ablationSection(input.ablation),
  ].join("\n");
}

/** Write .ml-ralph/reports/<run id>/report.md and return its path; throws on failure */
export async function writeReport(input: ReportInput): Promise<string> {
  if (!RUN_ID.test(input.runId)) {
    throw new Error(`run id ${JSON.stringify(input.runId)} is not a safe name`);
  }
  const path = `${input.projectPath}/${REPORTS_DIR}/${input.runId}/report.md`;
  await Bun.write(path, await renderReport(input));
  return path;
}

/** The incumbent's lines in a report; a problem text is one line, so it cannot imitate all three */
const INCUMBENT_LINES =
  /^- Incumbent eval: (\S+)\n- Search score: .*\n- Holdout score: (.*)$/m;

/**
 * A report's text with the withheld holdout score and gap added from the
 * runner's store, for the operator to read; any other report comes back
 * unchanged. The result must never be written into the project.
 */
export async function addWithheldHoldout(
  projectPath: string,
  report: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const match = INCUMBENT_LINES.exec(report);
  if (!match || match[2] !== WITHHELD) return report;
  const evalId = match[1] as string;
  const recorded = await readHoldoutScore(projectPath, evalId, env).catch(
    () => null,
  );
  const added = recorded
    ? [
        `- Withheld holdout score (not in report.md): ${recorded.score}`,
        `- Withheld holdout gap (not in report.md): ${recorded.gap ?? "unavailable"}`,
      ]
    : [
        `- Withheld holdout score: unavailable (the runner's store has no holdout score for ${evalId})`,
      ];
  const end = match.index + match[0].length;
  return [report.slice(0, end), ...added].join("\n") + report.slice(end);
}
