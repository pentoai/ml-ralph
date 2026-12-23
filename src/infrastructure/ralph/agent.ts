/**
 * The agents a run can drive: `claude`, or any agent that speaks ACP (Agent
 * Client Protocol). `--agent claude,codex` is an order: the run uses the first
 * one, and the next while the first is at its usage limit.
 *
 * claude is spawned directly. Every other agent is spawned through this CLI's
 * own `_acp` command (`acp/bridge.ts`), which prints claude's stream-json, so
 * nothing after the spawn depends on which agent ran.
 */

import { rmSync } from "node:fs";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeAcp, runAcp } from "./acp/client.ts";
import { isReadKind } from "./acp/events.ts";
import { CLI_ENTRY } from "./agent-bin.ts";
import type { AgentFailure } from "./agent-failure.ts";
import { readBudgetCaps } from "./budget.ts";
import { HOLDOUT_PATH_ENV } from "./eval-command.ts";
import { readSandboxMode } from "./sandbox.ts";

export const DEFAULT_AGENT = "claude";
/** The run's agents in the order to use them, for the critique `ml-ralph job start` runs in the agent's session */
export const AGENTS_ENV = "ML_RALPH_AGENTS";
/** Any other ACP agent, by its command: `acp:my-agent --acp` */
const CUSTOM = "acp:";

type Env = Record<string, string | undefined>;

interface AcpAgent {
  argv: string[];
  /** How to get it, shown when it is missing or not signed in */
  setup: string;
  /** Lets it work without asking, the counterpart of claude's --dangerously-skip-permissions */
  env?: Env;
  /** Makes it read-only for a review, given the environment it would run in */
  reviewEnv?: (env: Env) => Env;
  /** For a review, a script running this command (plus the arguments it is given), named to the agent in `env` */
  reviewScript?: { env: string; command: string };
  /** It gives a command only as its tool call's title */
  titledCommands?: boolean;
  /** Its read-only mode is a sandbox, so commands it runs in a review cannot write */
  reviewSandboxed?: boolean;
}

/**
 * opencode's read-only review: an agent of its own, because the user's own
 * permission rules can come after, and override, any rule set globally
 */
function opencodeReview(env: Env): Env {
  let config: Record<string, unknown> = {};
  try {
    config = JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}");
  } catch {
    // opencode would refuse it too
  }
  const permission = {
    "*": "deny",
    read: "allow",
    grep: "allow",
    glob: "allow",
    list: "allow",
    external_directory: "allow",
  };
  const agent = { mode: "primary", description: "Read-only", permission };
  return {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      ...config,
      agent: { ...(config.agent as object), "ml-ralph-review": agent },
      default_agent: "ml-ralph-review",
    }),
  };
}

const ACP_AGENTS: Record<string, AcpAgent> = {
  codex: {
    argv: ["codex-acp"],
    setup:
      "npm install -g @agentclientprotocol/codex-acp @openai/codex, then `codex login`",
    env: { INITIAL_AGENT_MODE: "agent-full-access" },
    reviewEnv: () => ({ INITIAL_AGENT_MODE: "read-only" }),
    reviewSandboxed: true,
  },
  pi: {
    argv: ["pi-acp"],
    setup:
      "npm install -g pi-acp @earendil-works/pi-coding-agent, then `pi` and /login",
    titledCommands: true,
    reviewScript: {
      env: "PI_ACP_PI_COMMAND",
      command: "pi --tools read,grep,find,ls --no-mcp",
    },
  },
  opencode: {
    argv: ["opencode", "acp"],
    setup: "npm install -g opencode-ai, then `opencode auth login`",
    env: { OPENCODE_PERMISSION: '{"*":"allow"}' },
    reviewEnv: opencodeReview,
  },
  cursor: {
    argv: ["cursor-agent", "acp"],
    setup: "https://cursor.com/cli, then `cursor-agent login`",
  },
};

const CHOICES = ["claude", ...Object.keys(ACP_AGENTS), `${CUSTOM}<command>`];

function acpAgent(name: string): AcpAgent | null {
  if (name.startsWith(CUSTOM)) {
    const argv = name.slice(CUSTOM.length).split(/\s+/).filter(Boolean);
    return argv.length > 0
      ? { argv, setup: "check that the command starts an ACP agent on stdio" }
      : null;
  }
  return Object.hasOwn(ACP_AGENTS, name) ? (ACP_AGENTS[name] ?? null) : null;
}

export type ParsedAgents =
  | { ok: true; agents: string[] }
  | { ok: false; error: string };

/** `--agent a,b`: the agents in the order to use them */
export function parseAgents(value: unknown): ParsedAgents {
  if (value === undefined) return { ok: true, agents: [DEFAULT_AGENT] };
  const names =
    typeof value === "string" ? value.split(",").map((n) => n.trim()) : [""];
  const bad = names.find((n) => n !== DEFAULT_AGENT && !acpAgent(n));
  if (bad !== undefined) {
    return {
      ok: false,
      error: `--agent takes one or more of ${CHOICES.join(", ")}, separated by commas; got ${JSON.stringify(bad)}`,
    };
  }
  return { ok: true, agents: [...new Set(names)] };
}

export interface AgentProcess {
  cmd: string[];
  /** Sent on stdin; claude's iteration takes its prompt as an argument instead */
  stdin: string | null;
}

/** The `_acp` command that runs one prompt from stdin on an ACP agent */
export const bridgeCommand = (mode: "run" | "review", agent: string) => [
  process.execPath,
  CLI_ENTRY,
  "_acp",
  mode,
  agent,
];

/** The process for one iteration; its cwd is the project or the worker's worktree */
export function agentProcess(agent: string, prompt: string): AgentProcess {
  if (agent !== DEFAULT_AGENT)
    return { cmd: bridgeCommand("run", agent), stdin: prompt };
  return {
    cmd: [
      "claude",
      "--dangerously-skip-permissions",
      "--verbose",
      "-p",
      prompt,
      "--output-format",
      "stream-json",
    ],
    stdin: null,
  };
}

export const noCostReason = (agent: string): string =>
  agent === DEFAULT_AGENT
    ? "no result event with total_cost_usd; this iteration counted as $0"
    : `${agent} reported no cost; this iteration counted as $0`;

function launch(agent: string, mode: "run" | "review", env: Env) {
  const spec = acpAgent(agent);
  if (!spec) throw new Error(`${agent} is not an ACP agent`);
  const { [HOLDOUT_PATH_ENV]: _holdout, ...clean } = env;
  const full: Env = {
    ...clean,
    ...(mode === "run" ? spec.env : spec.reviewEnv?.(clean)),
  };
  return { spec, env: full };
}

/** A script that runs `command` with the arguments it is given; removed when this process exits */
async function writeScript(command: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-review-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "agent");
  await writeFile(path, `#!/bin/sh\nexec ${command} "$@"\n`);
  await chmod(path, 0o755);
  return path;
}

/** Run one prompt on an ACP agent in this process, printing stream-json lines; the failure, or null */
export async function runAcpAgent(
  agent: string,
  mode: "run" | "review",
  prompt: string,
  options: {
    cwd: string;
    env: Env;
    onLine: (line: string) => void;
    onKill?: (kill: () => void) => void;
  },
): Promise<AgentFailure | null> {
  const { spec, env } = launch(agent, mode, options.env);
  const script = mode === "review" ? spec.reviewScript : undefined;
  if (script) env[script.env] = await writeScript(script.command);
  const result = await runAcp(
    {
      argv: spec.argv,
      cwd: options.cwd,
      env,
      allow: (kind) => mode === "run" || isReadKind(kind),
      titledCommands: spec.titledCommands,
      onLine: options.onLine,
      veto: (events) => {
        if (mode === "run")
          return events.unseen
            ? `${agent} ran a tool without reporting its input, ${events.unseen}, so the holdout and records guards could not check it`
            : null;
        return events.wrote && !spec.reviewSandboxed
          ? `${agent} used a tool that is not read-only in a review: ${events.wrote}`
          : null;
      },
    },
    prompt,
    (session) => options.onKill?.(() => session.kill()),
  );
  return result.ok ? null : result.failure;
}

export interface AgentCheckOptions {
  projectPath: string;
  /** The --sandbox flag of the start, when given; else config.json decides */
  sandbox?: "docker" | "none";
  env?: Env;
  /** How long an agent may take to open a session (tests) */
  startMs?: number;
}

/** Settings an ACP agent cannot honour: a USD cap and the Docker sandbox */
async function settingsProblem(
  agent: string,
  options: AgentCheckOptions,
): Promise<string | null> {
  const caps = await readBudgetCaps(options.projectPath);
  if (caps.ok && caps.caps.max_usd !== undefined) {
    return `--agent ${agent} cannot run with max_usd set: ACP agents may report no cost, so the runner cannot hold them to a USD cap. Remove max_usd from .ml-ralph/config.json (max_wall_clock_minutes and max_gpu_hours still apply) or use --agent claude.`;
  }
  const mode = await readSandboxMode(options.projectPath);
  const sandbox = options.sandbox ?? (mode.ok ? mode.mode : undefined);
  return sandbox === "docker"
    ? `--agent ${agent} cannot run with --sandbox docker: the sandbox image has only the claude CLI. Use --sandbox none or --agent claude.`
    : null;
}

async function checkAcpAgent(
  agent: string,
  options: AgentCheckOptions,
): Promise<string | null> {
  const settings = await settingsProblem(agent, options);
  if (settings) return settings;
  const { spec, env } = launch(agent, "run", options.env ?? process.env);
  const bin = spec.argv[0] ?? "";
  if (!Bun.which(bin, { PATH: env.PATH ?? "" })) {
    return `--agent ${agent}: \`${bin}\` is not on PATH. Set it up: ${spec.setup}`;
  }
  const probe = await probeAcp({
    argv: spec.argv,
    cwd: options.projectPath,
    env,
    allow: () => false,
    ...(options.startMs ? { startMs: options.startMs } : {}),
  });
  if (probe.ok) return null;
  return probe.failure.class === "auth"
    ? `--agent ${agent}: not signed in (${probe.failure.message}). Set it up: ${spec.setup}`
    : `--agent ${agent}: ${probe.failure.message}`;
}

/**
 * Refuse a start one of the agents cannot run, naming the cause. Each ACP
 * agent opens a session to prove it is signed in, which calls no model.
 * claude is left to the setup checklist.
 */
export async function checkAgents(
  agents: string[],
  options: AgentCheckOptions,
): Promise<string | null> {
  const problems = await Promise.all(
    agents
      .filter((a) => a !== DEFAULT_AGENT)
      .map((a) => checkAcpAgent(a, options)),
  );
  return problems.find((p) => p !== null) ?? null;
}
