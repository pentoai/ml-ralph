/**
 * Run store - what a background run and its controllers share
 *
 * Lives outside the project, in <config dir>/ml-ralph/runs/<project id>/, next
 * to the lock store and for the same reason: the agent has full permissions in
 * the project, and a control queue it could write would let it re-lock an eval
 * file it changed. In host mode it could still write ~/.config; the Docker
 * sandbox, which never mounts it, closes that.
 *
 *   state.json    what the run is doing (written only by the run's process)
 *   output.jsonl  the agent's stream events, one per line (reset at each start)
 *   control/      one JSON file per command for the run to pick up
 *   daemon.log    stdout and stderr of the run's process
 */

import { appendFile, mkdir, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentKind } from "../ralph/agent.ts";
import type { BudgetStatus } from "../ralph/budget.ts";
import { holdoutConfigFile } from "../ralph/holdout-config.ts";
import { isPidAlive } from "../ralph/jobs.ts";
import { projectKey } from "../ralph/lock-store.ts";
import type { StreamEvent } from "../ralph/runner.ts";

type Env = Record<string, string | undefined>;

/** Why a background run ended: the runner's reasons, plus what only the run's process knows */
export type RunEndReason =
  | "completed"
  | "max_iterations"
  | "idle"
  | "contract_changed"
  | "holdout_access"
  | "budget_exhausted"
  | "user_stopped"
  | "error";

export interface RunState {
  project_path: string;
  pid: number;
  /** paused: a locked eval file changed and the run waits for `contract relock|stop` */
  status: "starting" | "running" | "paused" | "ended";
  started_at: string;
  updated_at: string;
  iteration: number;
  max_iterations: number;
  workers: number;
  sandbox: "docker" | "none" | "config";
  /** The agent each iteration runs; absent in states written before --agent (claude) */
  agent?: AgentKind;
  pending_hints: number;
  budget?: BudgetStatus;
  /** Set while paused: what changed, and why the last re-lock failed */
  contract_change?: { changes: string; relock_error?: string };
  /** Set while a Claude usage limit pauses the run: when it carries on (ISO time) */
  waiting_until?: string;
  end_reason?: RunEndReason;
  ended_at?: string;
  /** The last error the runner reported (one line) */
  error?: string;
}

export type ControlCommand =
  | { cmd: "stop" }
  | { cmd: "hint"; text: string }
  | { cmd: "contract"; decision: "relock" | "stop" }
  | { cmd: "stop_job"; job_id: string };

export interface OutputLine extends StreamEvent {
  ts: string;
}

/** Longest content kept per output event; tool results can be whole files */
export const MAX_OUTPUT_CHARS = 4000;

export async function runDir(
  projectPath: string,
  env: Env = process.env,
): Promise<string> {
  return join(
    dirname(holdoutConfigFile(env)),
    "runs",
    await projectKey(projectPath),
  );
}

const statePath = (dir: string) => join(dir, "state.json");
const outputPath = (dir: string) => join(dir, "output.jsonl");
const controlDir = (dir: string) => join(dir, "control");
export const daemonLogPath = (dir: string) => join(dir, "daemon.log");

export async function readRunState(
  projectPath: string,
  env: Env = process.env,
): Promise<RunState | null> {
  try {
    const value = (await Bun.file(
      statePath(await runDir(projectPath, env)),
    ).json()) as Partial<RunState> | null;
    return typeof value?.pid === "number" && typeof value.status === "string"
      ? (value as RunState)
      : null;
  } catch {
    return null;
  }
}

export async function writeRunState(
  projectPath: string,
  state: RunState,
  env: Env = process.env,
): Promise<void> {
  const dir = await runDir(projectPath, env);
  await mkdir(dir, { recursive: true });
  const tmp = `${statePath(dir)}.${process.pid}.tmp`;
  await Bun.write(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await rename(tmp, statePath(dir));
}

/** A run is live while its state is not ended and its process exists */
export function isRunLive(
  state: RunState | null,
  alive: (pid: number) => boolean = isPidAlive,
): state is RunState {
  return state !== null && state.status !== "ended" && alive(state.pid);
}

let controlSeq = 0;

/** Queue a command for the run's process; it is picked up within a poll interval */
export async function enqueueControl(
  projectPath: string,
  command: ControlCommand,
  env: Env = process.env,
): Promise<void> {
  const dir = controlDir(await runDir(projectPath, env));
  await mkdir(dir, { recursive: true });
  // Zero-padded time, pid and a counter: commands are read back in the order they were sent
  const name = `${String(Date.now()).padStart(15, "0")}-${process.pid}-${String(controlSeq++).padStart(6, "0")}`;
  const tmp = join(dir, `.${name}.tmp`);
  await Bun.write(tmp, JSON.stringify(command));
  await rename(tmp, join(dir, `${name}.json`));
}

function parseControl(value: unknown): ControlCommand | null {
  const v = value as Record<string, unknown> | null;
  if (typeof v !== "object" || v === null) return null;
  if (v.cmd === "stop") return { cmd: "stop" };
  if (v.cmd === "hint" && typeof v.text === "string" && v.text.trim()) {
    return { cmd: "hint", text: v.text };
  }
  if (
    v.cmd === "contract" &&
    (v.decision === "relock" || v.decision === "stop")
  ) {
    return { cmd: "contract", decision: v.decision };
  }
  if (v.cmd === "stop_job" && typeof v.job_id === "string") {
    return { cmd: "stop_job", job_id: v.job_id };
  }
  return null;
}

/** Take every queued command, oldest first; malformed files are dropped */
export async function drainControl(
  projectPath: string,
  env: Env = process.env,
): Promise<ControlCommand[]> {
  const dir = controlDir(await runDir(projectPath, env));
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const commands: ControlCommand[] = [];
  for (const name of names) {
    const file = join(dir, name);
    try {
      const command = parseControl(await Bun.file(file).json());
      if (command) commands.push(command);
    } catch {
      // A file that is not a command is not one
    }
    await rm(file, { force: true });
  }
  return commands;
}

/** Drop commands left by an earlier run, and its output */
export async function resetRunFiles(
  projectPath: string,
  env: Env = process.env,
): Promise<void> {
  const dir = await runDir(projectPath, env);
  await rm(controlDir(dir), { recursive: true, force: true });
  await mkdir(controlDir(dir), { recursive: true });
  await Bun.write(outputPath(dir), "");
}

export async function appendOutput(
  projectPath: string,
  event: StreamEvent,
  env: Env = process.env,
): Promise<void> {
  const content =
    event.content.length > MAX_OUTPUT_CHARS
      ? `${event.content.slice(0, MAX_OUTPUT_CHARS)}… [truncated]`
      : event.content;
  // toolInput can carry whole files; the content line already names the call
  const { toolInput: _toolInput, ...rest } = event;
  const line: OutputLine = {
    ...rest,
    content,
    ts: new Date().toISOString(),
  };
  const dir = await runDir(projectPath, env);
  await mkdir(dir, { recursive: true });
  await appendFile(outputPath(dir), `${JSON.stringify(line)}\n`);
}

/**
 * Output events from line `from` on, and the line count now. A count below
 * `from` means a new run reset the file: everything is returned.
 */
export async function readOutputFrom(
  projectPath: string,
  from: number,
  env: Env = process.env,
): Promise<{ lines: OutputLine[]; total: number }> {
  let text: string;
  try {
    text = await Bun.file(outputPath(await runDir(projectPath, env))).text();
  } catch {
    return { lines: [], total: 0 };
  }
  const raw = text.split("\n").filter((l) => l.trim());
  const start = from > raw.length ? 0 : Math.max(0, from);
  const lines: OutputLine[] = [];
  for (const line of raw.slice(start)) {
    try {
      lines.push(JSON.parse(line) as OutputLine);
    } catch {
      // A torn line is not an event
    }
  }
  return { lines, total: raw.length };
}

/** The last `limit` output events of the current (or last) run */
export async function readOutputTail(
  projectPath: string,
  limit = 50,
  env: Env = process.env,
): Promise<OutputLine[]> {
  const { lines } = await readOutputFrom(projectPath, 0, env);
  return lines.slice(-Math.max(1, limit));
}
