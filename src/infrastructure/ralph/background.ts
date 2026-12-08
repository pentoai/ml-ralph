/**
 * Background work: `ml-ralph eval|tune|job start --background ...` runs the
 * command as a detached process and returns at once, so an agent never sits
 * in a session waiting for an experiment that takes hours.
 *
 * Each task is a record in .ml-ralph/runs/background/: `<id>.json` when it
 * starts, `<id>.result.json` when it ends (exit code, eval_id), `<id>.log` for
 * its output, and `<id>.seen` once the runner has told the agent the result.
 * The runner reads them to decide when a waiting worker wakes up.
 */

import { randomBytes } from "node:crypto";
import { openSync } from "node:fs";
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_RESULT_ENV } from "./background-env.ts";
import { isPidAlive } from "./jobs.ts";
import { locateProject, WORKER_ENV } from "./log-command.ts";

const DIR = ".ml-ralph/runs/background";
const CLI_ENTRY = join(import.meta.dir, "../../index.tsx");
const LOG_TAIL_LINES = 40;
const LOG_TAIL_CHARS = 4000;
/** How long `--background` waits for a task that fails at once, to report it as if it ran in the foreground */
const EARLY_EXIT_MS = 4000;

type BackgroundKind = "eval" | "tune" | "job";

export interface BackgroundTask {
  id: string;
  kind: BackgroundKind;
  /** The command as typed, for people and prompts */
  command: string;
  cwd: string;
  /** The runner's worker that started it (absent outside a worker) */
  worker?: number;
  pid: number;
  started_at: string;
  log: string;
}

export interface BackgroundResult {
  code: number;
  finished_at: string;
  /** The eval it scored (an eval task that got as far as scoring) */
  eval_id?: string;
}

export type BackgroundState = BackgroundTask & {
  /** running: its process is alive; done: it wrote a result; lost: it died without one */
  state: "running" | "done" | "lost";
  result?: BackgroundResult;
  /** The runner already told the agent how it ended */
  seen: boolean;
};

const dirOf = (projectDir: string) => join(projectDir, DIR);

async function writeJson(path: string, value: unknown): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(value, null, 2)}\n`);
  await rename(tmp, path);
}

async function readJson<T>(path: string): Promise<T | null> {
  try {
    return (await Bun.file(path).json()) as T;
  } catch {
    return null;
  }
}

/** Every task in the project, oldest first */
export async function readBackground(
  projectDir: string,
  alive: (pid: number) => boolean = isPidAlive,
): Promise<BackgroundState[]> {
  let names: string[];
  try {
    names = await readdir(dirOf(projectDir));
  } catch {
    return [];
  }
  const tasks: BackgroundState[] = [];
  for (const name of names) {
    const match = /^(bg-[a-z0-9-]+)\.json$/.exec(name);
    if (!match) continue;
    const base = join(dirOf(projectDir), match[1] as string);
    const task = await readJson<BackgroundTask>(`${base}.json`);
    if (!task || typeof task.pid !== "number") continue;
    const result = await readJson<BackgroundResult>(`${base}.result.json`);
    const seen = await Bun.file(`${base}.seen`).exists();
    const state = result ? "done" : alive(task.pid) ? "running" : "lost";
    tasks.push({ ...task, state, ...(result ? { result } : {}), seen });
  }
  return tasks.sort((a, b) => a.started_at.localeCompare(b.started_at));
}

/** Remember that the agent was told how these tasks ended */
export async function markSeen(
  projectDir: string,
  ids: string[],
): Promise<void> {
  await Promise.all(
    ids.map((id) =>
      writeFile(join(dirOf(projectDir), `${id}.seen`), "").catch(() => {
        // the agent may hear about it twice; nothing worse
      }),
    ),
  );
}

/** The last lines of a task's output */
export async function tailBackgroundLog(task: BackgroundTask): Promise<string> {
  const text = await Bun.file(task.log)
    .text()
    .catch(() => "");
  return text
    .split("\n")
    .slice(-LOG_TAIL_LINES)
    .join("\n")
    .slice(-LOG_TAIL_CHARS)
    .trim();
}

/** SIGTERM every running task's process group (the run is over) */
export async function stopBackground(
  projectDir: string,
  kill: (pid: number, signal: NodeJS.Signals) => void = (pid, signal) =>
    process.kill(-pid, signal),
): Promise<string[]> {
  const stopped: string[] = [];
  for (const task of await readBackground(projectDir)) {
    if (task.state !== "running") continue;
    try {
      kill(task.pid, "SIGTERM");
      stopped.push(task.id);
    } catch {
      // already gone
    }
  }
  return stopped;
}

/** Called by the task's own process as it ends; a no-op outside a background task */
export async function finishBackground(
  result: Omit<BackgroundResult, "finished_at">,
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  const path = env[BACKGROUND_RESULT_ENV];
  if (!path) return;
  await writeJson(path, {
    ...result,
    finished_at: new Date().toISOString(),
  }).catch(() => {
    // the runner sees the process gone without a result: "lost"
  });
}

export interface StartBackgroundOptions {
  kind: BackgroundKind;
  /** The CLI arguments of the command, without --background (e.g. ["eval", "candidates/x"]) */
  args: string[];
  cwd?: string;
  env?: Record<string, string | undefined>;
  /** The CLI to run (default: this one, under the running bun) */
  cli?: string[];
  earlyExitMs?: number;
}

export interface StartBackgroundResult {
  code: number;
  stdout: string;
  stderr: string;
}

const USAGE_NOTE =
  "--background goes right after the command: ml-ralph eval --background <path>, ml-ralph tune --background ..., ml-ralph job start --background ...";

/**
 * Start the command detached and return. A task that ends within a few
 * seconds (a usage error, a dirty tree, a refused job) is reported as if it
 * ran in the foreground: its output and exit code.
 */
export async function startBackground(
  options: StartBackgroundOptions,
): Promise<StartBackgroundResult> {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const located = await locateProject(cwd);
  if (!located) {
    return {
      code: 1,
      stdout: "",
      stderr: `No .ml-ralph/ directory here or in any parent; nothing was started.\n${USAGE_NOTE}\n`,
    };
  }
  const dir = dirOf(located.projectDir);
  await mkdir(dir, { recursive: true });
  const id = `bg-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`;
  const base = join(dir, id);
  const log = `${base}.log`;
  const fd = openSync(log, "a");
  const proc = Bun.spawn(
    [...(options.cli ?? [process.execPath, CLI_ENTRY]), ...options.args],
    {
      cwd,
      env: { ...env, [BACKGROUND_RESULT_ENV]: `${base}.result.json` },
      stdin: "ignore",
      stdout: fd,
      stderr: fd,
      detached: true,
    },
  );
  proc.unref();
  const worker = Number(env[WORKER_ENV]);
  const task: BackgroundTask = {
    id,
    kind: options.kind,
    command: `ml-ralph ${options.args.join(" ")}`,
    cwd,
    ...(Number.isInteger(worker) && worker > 0 ? { worker } : {}),
    pid: proc.pid,
    started_at: new Date().toISOString(),
    log,
  };
  await writeJson(`${base}.json`, task);

  const early = await Promise.race([
    proc.exited,
    Bun.sleep(options.earlyExitMs ?? EARLY_EXIT_MS).then(() => null),
  ]);
  if (early !== null) {
    // Ended at once: the caller gets the outcome now, and the runner need not report it again
    await markSeen(located.projectDir, [id]);
    const output = await tailBackgroundLog(task);
    return {
      code: early,
      stdout: early === 0 ? `${output}\n` : "",
      stderr: early === 0 ? "" : `${output}\n`,
    };
  }
  return {
    code: 0,
    stdout: [
      `background_id: ${id}`,
      `command: ${task.command}`,
      `log: ${log}`,
      "It runs on its own. Do not wait or poll for it: when you have nothing else to do, end the iteration, and the runner starts your next one when this task ends, with its result.",
      "",
    ].join("\n"),
    stderr: "",
  };
}

/** `eval --background ...`, `tune --background ...` or `job start --background ...` as a request; null for anything else */
export function backgroundRequest(
  argv: string[],
): StartBackgroundOptions | null {
  const [command, ...rest] = argv;
  if (command === "eval" || command === "tune") {
    // Anywhere: eval's path and tune's flag values never are the bare word
    const i = rest.indexOf("--background");
    return i < 0
      ? null
      : { kind: command, args: [command, ...without(rest, i)] };
  }
  if (command === "job" && rest[0] === "start") {
    // Only among the options before the job's own command, which may take a --background of its own
    const i = jobOptionIndex(rest.slice(1));
    return i < 0
      ? null
      : { kind: "job", args: ["job", "start", ...without(rest.slice(1), i)] };
  }
  return null;
}

const without = (args: string[], i: number) => [
  ...args.slice(0, i),
  ...args.slice(i + 1),
];

/** Index of --background among `job start`'s leading options, else -1 */
function jobOptionIndex(args: string[]): number {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--background") return i;
    if (!a.startsWith("--")) return -1;
    if (!a.includes("=")) i++; // the option's value
  }
  return -1;
}
