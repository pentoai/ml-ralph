/**
 * One read-only session that judges the agent's work and answers in JSON: the
 * verifier and the critique. Runs on the run's agents in order, moving to the
 * next while one is at its usage limit.
 */

import { bridgeCommand, DEFAULT_AGENT } from "./agent.ts";
import { findFailure } from "./agent-failure.ts";
import { HOLDOUT_PATH_ENV } from "./eval-command.ts";
import { isUsageLimit } from "./usage-limit.ts";

/** Tools a review may use: reading only */
const ALLOWED_TOOLS = "Read,Grep,Glob";
/** Write and shell tools, denied explicitly on top of the allow-list */
const DENIED_TOOLS = "Write,Edit,MultiEdit,NotebookEdit,Bash";

/**
 * Build the argv for the claude session. The prompt is sent on stdin because
 * a diff can exceed the OS argument size limit.
 *
 * The agent can edit the project's CLAUDE.md, .claude/settings.json and
 * .mcp.json, so the session must not load them: it runs from a neutral
 * working directory (`cwd`), loads only user settings and
 * ignores project MCP servers. The project is made readable with --add-dir.
 */
export function buildVerifierArgs(
  model?: string,
  claudeBin = "claude",
  projectPath?: string,
): string[] {
  return [
    claudeBin,
    "-p",
    "--setting-sources",
    "user",
    "--strict-mcp-config",
    ...(projectPath ? ["--add-dir", projectPath] : []),
    "--output-format",
    "json",
    "--tools",
    ALLOWED_TOOLS,
    "--disallowedTools",
    DENIED_TOOLS,
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
    ...(model ? ["--model", model] : []),
  ];
}

interface SessionOutput {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
}

async function runSession(
  args: string[],
  prompt: string,
  cwd: string,
  timeoutMs: number,
  killGraceMs: number,
): Promise<SessionOutput> {
  // The session never gets the holdout path, even if the user exported it
  const { [HOLDOUT_PATH_ENV]: _holdout, ...env } = process.env;
  const proc = Bun.spawn(args, {
    cwd,
    env,
    stdin: new Response(prompt),
    stdout: "pipe",
    stderr: "pipe",
  });
  const collect = Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  // Losing the race below leaves `collect` pending; it must not reject unhandled
  collect.catch(() => {
    // nothing to do: this only marks a late rejection as handled
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    const winner = await Promise.race([collect, timeout]);
    if (winner !== "timeout") {
      const [stdout, stderr, exitCode] = winner;
      return { stdout, stderr, exitCode, timedOut: false };
    }
  } finally {
    clearTimeout(timer);
  }

  // Timed out: SIGTERM, then SIGKILL if it lingers. Do not wait for the pipes,
  // a grandchild process may keep them open after the session dies.
  proc.kill("SIGTERM");
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const exited = await Promise.race([
    proc.exited.then(() => true),
    new Promise<false>((resolve) => {
      killTimer = setTimeout(() => resolve(false), killGraceMs);
    }),
  ]);
  clearTimeout(killTimer);
  if (!exited) proc.kill("SIGKILL");
  return { stdout: "", stderr: "", exitCode: null, timedOut: true };
}

export interface ReviewOptions {
  /** The agents to try, in order (default claude) */
  agents?: string[];
  prompt: string;
  /** Absolute path of the project, readable to the session */
  projectPath: string;
  /** A neutral directory: the project's CLAUDE.md and .claude/ must not be discovered */
  cwd: string;
  /** claude's model; other agents use the one they are configured with */
  model?: string;
  claudeBin?: string;
  timeoutMs: number;
  killGraceMs: number;
}

const atLimit = (out: SessionOutput): boolean =>
  !out.timedOut &&
  out.exitCode !== 0 &&
  (findFailure(out.stdout)?.class === "usage_limit" ||
    isUsageLimit(`${out.stdout}\n${out.stderr}`));

/** Run the review; the output is `claude --output-format json`'s envelope whichever agent answered */
export async function runReview(
  options: ReviewOptions,
): Promise<SessionOutput & { agent: string }> {
  const [first = DEFAULT_AGENT, ...rest] = options.agents ?? [];
  const run = async (agent: string) => ({
    ...(await runSession(
      agent === DEFAULT_AGENT
        ? buildVerifierArgs(
            options.model,
            options.claudeBin,
            options.projectPath,
          )
        : bridgeCommand("review", agent),
      options.prompt,
      options.cwd,
      options.timeoutMs,
      options.killGraceMs,
    )),
    agent,
  });
  let out = await run(first);
  for (const agent of rest) {
    if (!atLimit(out)) break;
    out = await run(agent);
  }
  return out;
}
