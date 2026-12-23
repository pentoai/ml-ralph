/**
 * Why an ACP agent's turn failed, in one shape for every agent. The bridge
 * (`acp/bridge.ts`) prints it as its last stdout line; the runner and the
 * reviews read it to tell a usage limit (wait, or use the next agent) from an
 * error that ends the run.
 */

import {
  isUsageLimit,
  UsageLimitError,
  usageLimitResetAt,
} from "./usage-limit.ts";

export interface AgentFailure {
  class: "usage_limit" | "auth" | "error";
  message: string;
  /** usage_limit only: when to try this agent again (epoch ms) */
  reset_at?: number;
}

const FAILURE_TYPE = "agent_failure";
const MINUTE = 60_000;
const MAX_WAIT_MS = 8 * 24 * 60 * MINUTE;

/** JSON-RPC codes: ACP's auth_required, and what codex-acp sends for an exhausted quota */
const AUTH_REQUIRED = -32000;
const QUOTA_EXHAUSTED = -32003;

const LIMIT_RE =
  /usage.?limit|spend.?limit|rate.?limit|quota|too many requests|resource_exhausted|\b429\b/i;

/** The first `resetsAt` / `reset_at` in the error's data, as epoch ms */
function resetIn(value: unknown): number | null {
  if (typeof value !== "object" || value === null) return null;
  for (const [key, v] of Object.entries(value)) {
    if (/^resets?_?at$/i.test(key)) {
      if (typeof v === "number") return v < 1e11 ? v * 1000 : v;
      const parsed = typeof v === "string" ? Date.parse(v) : Number.NaN;
      if (!Number.isNaN(parsed)) return parsed;
    }
    const nested = resetIn(v);
    if (nested !== null) return nested;
  }
  return null;
}

/** Classify the JSON-RPC error an ACP agent answered with */
export function classifyRpcError(
  error: { code?: unknown; message?: unknown; data?: unknown },
  now = Date.now(),
): AgentFailure {
  const data = error.data === undefined ? "" : JSON.stringify(error.data);
  const head = typeof error.message === "string" ? error.message : "error";
  const detail = (data ? `${head} ${data}` : head).slice(0, 500);
  if (error.code === AUTH_REQUIRED) return { class: "auth", message: head };
  if (error.code !== QUOTA_EXHAUSTED && !LIMIT_RE.test(`${head} ${data}`)) {
    return { class: "error", message: detail };
  }
  const reset = resetIn(error.data);
  return {
    class: "usage_limit",
    message: head,
    reset_at:
      reset !== null && reset > now && reset - now < MAX_WAIT_MS
        ? reset + MINUTE
        : usageLimitResetAt(head, now),
  };
}

export const failureLine = (failure: AgentFailure): string =>
  JSON.stringify({ type: FAILURE_TYPE, ...failure });

/** The failure a parsed stream line states, if it is one */
export function failureOf(
  record: Record<string, unknown>,
): AgentFailure | null {
  if (record.type !== FAILURE_TYPE) return null;
  const { class: kind, message, reset_at } = record as Partial<AgentFailure>;
  return {
    class: kind === "usage_limit" || kind === "auth" ? kind : "error",
    message: typeof message === "string" ? message : "the agent failed",
    ...(typeof reset_at === "number" ? { reset_at } : {}),
  };
}

/** The failure in a finished session's stdout, if it printed one */
export function findFailure(stdout: string): AgentFailure | null {
  for (const line of stdout.split("\n")) {
    if (!line.includes(FAILURE_TYPE)) continue;
    try {
      const failure = failureOf(JSON.parse(line) as Record<string, unknown>);
      if (failure) return failure;
    } catch {
      // not a JSON line
    }
  }
  return null;
}

const MAX_DETAIL_CHARS = 300;
const oneLine = (text: string): string =>
  (text.split("\n").find((l) => l.trim()) ?? "")
    .trim()
    .slice(0, MAX_DETAIL_CHARS);

/** What an agent process that exited non-zero left behind */
export interface AgentExit {
  agent: string;
  exitCode: number;
  stderr: string;
  /** The failure an ACP agent's bridge printed */
  failure: AgentFailure | null;
  /** The usage-limit message claude printed on stdout */
  usageLimit: string | null;
}

/** The error for it: a UsageLimitError when the agent can be tried again later */
export function exitError(
  exit: AgentExit,
  resetAt: (message: string) => number = usageLimitResetAt,
): Error {
  const { agent, failure, stderr } = exit;
  if (failure?.class === "usage_limit") {
    const message = oneLine(failure.message);
    return new UsageLimitError(
      failure.reset_at ?? resetAt(message),
      `${agent}: ${message}`,
    );
  }
  const limit = exit.usageLimit ?? (isUsageLimit(stderr) ? stderr : null);
  if (limit) return new UsageLimitError(resetAt(limit), oneLine(limit));
  const name = agent === "claude" ? "Claude" : agent;
  const detail =
    failure?.message ||
    stderr.trim().slice(-500) ||
    `exit code ${exit.exitCode}`;
  return new Error(`${name} process failed: ${detail}`);
}
