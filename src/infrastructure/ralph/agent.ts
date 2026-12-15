/**
 * The research agent a run drives: `claude` (default) or `codex`
 *
 * Each iteration spawns one agent process with the same prompt. claude runs
 * as `claude -p --output-format stream-json`; codex as `codex exec --json`,
 * whose events codex-stream.ts rewrites into claude's stream-json, so the
 * rest of the runner does not know which agent ran. Codex reports no cost,
 * has no Docker sandbox image, and none of claude's flags (agent teams) apply.
 */

import { readBudgetCaps } from "./budget.ts";
import {
  claudeLines,
  codexLines,
  type LineTranslator,
} from "./codex-stream.ts";
import { readSandboxMode } from "./sandbox.ts";

const AGENTS = ["claude", "codex"] as const;
export type AgentKind = (typeof AGENTS)[number];
export const DEFAULT_AGENT: AgentKind = "claude";

type Env = Record<string, string | undefined>;

/** Codex accepts this key for `codex exec` without a stored login */
const CODEX_KEY_ENV = "CODEX_API_KEY";

/** `--agent <value>`: claude or codex, anything else refused with the choices */
export function parseAgent(
  value: unknown,
): { ok: true; agent: AgentKind } | { ok: false; error: string } {
  if (value === undefined) return { ok: true, agent: DEFAULT_AGENT };
  if ((AGENTS as readonly unknown[]).includes(value)) {
    return { ok: true, agent: value as AgentKind };
  }
  const got = typeof value === "string" ? value : "";
  return {
    ok: false,
    error: `--agent must be "claude" or "codex", got ${JSON.stringify(got)}`,
  };
}

/** The command for one iteration; its cwd is the project (or the worker's worktree) */
export function agentCommand(agent: AgentKind, prompt: string): string[] {
  if (agent === "codex") {
    return [
      "codex",
      "exec",
      "--json",
      // Codex's no-approval, no-sandbox mode, the counterpart of claude's
      // --dangerously-skip-permissions: --full-auto's workspace sandbox would
      // block the network and the runner's records store `ml-ralph eval` writes
      "--dangerously-bypass-approvals-and-sandbox",
      // A project need not be a git repository for the agent to run in it
      "--skip-git-repo-check",
      prompt,
    ];
  }
  return [
    "claude",
    "--dangerously-skip-permissions",
    "--verbose",
    "-p",
    prompt,
    "--output-format",
    "stream-json",
  ];
}

/** A fresh stdout translator for one agent process */
export const agentLines = (agent: AgentKind): LineTranslator =>
  agent === "codex" ? codexLines() : claudeLines();

/** Only what says the request was not authenticated: a 401, or the CLI saying it has no login */
const AUTH_ERROR = /\b401\b|\bunauthori[sz]ed\b|\bnot (?:logged|signed) in\b/i;

/** The error for an agent process that exited non-zero */
export function agentFailure(agent: AgentKind, detail: string): string {
  if (agent === "claude") return `Claude process failed: ${detail}`;
  return AUTH_ERROR.test(detail)
    ? `Codex process failed: codex is not authenticated (run \`codex login\` or export ${CODEX_KEY_ENV}): ${detail}`
    : `Codex process failed: ${detail}`;
}

/** Why an iteration counted as $0 when the agent reported no cost */
export const noCostReason = (agent: AgentKind): string =>
  agent === "codex"
    ? "codex reports no cost; this iteration counted as $0"
    : "no result event with total_cost_usd; this iteration counted as $0";

export interface AgentCheckOptions {
  projectPath: string;
  /** The --sandbox flag of the start, when given; else config.json decides */
  sandbox?: "docker" | "none";
  env?: Env;
  /** How long `codex login status` may take (default 20 s; tests) */
  loginTimeoutMs?: number;
}

const LOGIN_TIMEOUT_MS = 20_000;

/** `codex login status`: its exit code and output, or why it gave none (it could not start, or hung) */
async function codexLoginStatus(
  bin: string,
  env: Env,
  timeoutMs = LOGIN_TIMEOUT_MS,
): Promise<{ code: number; out: string } | { failed: string }> {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([bin, "login", "status"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: env as Record<string, string>,
    });
  } catch (error) {
    return { failed: `could not run \`codex login status\`: ${String(error)}` };
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Raced, not awaited after a kill: a child that keeps the pipe open must not hold the start
  const hung = new Promise<null>((resolve) => {
    timer = setTimeout(() => {
      proc.kill("SIGKILL");
      resolve(null);
    }, timeoutMs);
  });
  const answered = Promise.all([
    new Response(proc.stdout as ReadableStream).text(),
    new Response(proc.stderr as ReadableStream).text(),
    proc.exited,
  ]);
  try {
    const result = await Promise.race([answered, hung]);
    if (!result) {
      return {
        failed: `\`codex login status\` did not answer within ${timeoutMs / 1000} s`,
      };
    }
    const [out, err, code] = result;
    return { code, out: `${out}\n${err}` };
  } finally {
    clearTimeout(timer);
  }
}

const firstLine = (text: string) =>
  (text.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 200);

/** Settings a codex run cannot honour: a USD cap and the Docker sandbox */
async function codexSettingsProblem(
  options: AgentCheckOptions,
): Promise<string | null> {
  const caps = await readBudgetCaps(options.projectPath);
  if (caps.ok && caps.caps.max_usd !== undefined) {
    return `--agent codex cannot run with max_usd set: Codex reports no cost, so the runner cannot count spend against the cap. Remove max_usd from .ml-ralph/config.json (max_wall_clock_minutes and max_gpu_hours still apply) or use --agent claude.`;
  }
  const sandbox =
    options.sandbox ??
    (await readSandboxMode(options.projectPath).then((m) =>
      m.ok ? m.mode : undefined,
    ));
  if (sandbox === "docker") {
    return "--agent codex cannot run with --sandbox docker: the sandbox image has only the claude CLI. Run codex on the host (--sandbox none) or use --agent claude.";
  }
  return null;
}

/**
 * Refuse a start the agent cannot run, naming the cause: for codex, a USD
 * cap, the Docker sandbox, a missing binary or a missing login. null when it
 * can start (always for claude, whose setup check covers it).
 */
export async function checkAgentStart(
  agent: AgentKind,
  options: AgentCheckOptions,
): Promise<string | null> {
  if (agent === "claude") return null;
  const settings = await codexSettingsProblem(options);
  if (settings) return settings;
  const env = options.env ?? process.env;
  const bin = Bun.which("codex", { PATH: env.PATH ?? "" });
  if (!bin) {
    return "--agent codex: the codex CLI is not on PATH. Install it (npm install -g @openai/codex) and sign in with `codex login`.";
  }
  if (env[CODEX_KEY_ENV]) return null;
  const status = await codexLoginStatus(bin, env, options.loginTimeoutMs);
  // Only an answer from codex says whether it is signed in; a hang or a failed spawn is named as such
  if ("failed" in status) return `--agent codex: ${status.failed}.`;
  if (status.code !== 0) {
    const said = firstLine(status.out);
    return `--agent codex: codex is not signed in${said ? ` (\`codex login status\`: ${said})` : ""}. Run \`codex login\`, or export ${CODEX_KEY_ENV}.`;
  }
  return null;
}
