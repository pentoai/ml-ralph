/**
 * Training jobs: `ml-ralph job start <cmd>` records a job in
 * .ml-ralph/runs/active.json; the TUI lists, stops and tails them.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants as osConstants } from "node:os";
import { dirname, join } from "node:path";
import type { TrainingJob } from "../../domain/types/index.ts";
import { readBudgetCaps, readRunId } from "./budget.ts";
import { CACHE_DIR_ENV, localCacheDir } from "./cache-dir.ts";
import {
  critiqueJob,
  findHypothesis,
  readCritiqueThreshold,
  THRESHOLD_KEY,
} from "./critique.ts";
import { HEARTBEAT_MS, readGpuHours, writeGpuJob } from "./gpu-hours.ts";
import { findProjectDir } from "./log-command.ts";
import { isMissing, mkdirUnder } from "./mkdir-under.ts";
import { executorWrapper } from "./runpod/wrapper.ts";
import type { CommandWrapper } from "./sandbox.ts";

/** Milliseconds between SIGTERM and SIGKILL when stopping a job */
const KILL_GRACE_MS = 10_000;
const LOG_TAIL_LINES = 50;

const activePath = (projectDir: string) =>
  join(projectDir, ".ml-ralph", "runs", "active.json");
const lockPath = (projectDir: string) =>
  join(projectDir, ".ml-ralph", "runs", ".active.lock");

export async function readActiveJobs(
  projectDir: string,
): Promise<TrainingJob[]> {
  try {
    const data = JSON.parse(await readFile(activePath(projectDir), "utf8"));
    return Array.isArray(data?.jobs) ? data.jobs : [];
  } catch {
    return [];
  }
}

/** `.ml-ralph/` must already exist: a removed project fails with ENOENT instead of being recreated */
interface ExistingProject {
  existingProject?: boolean;
}

/** Read-modify-write active.json under a lock, so concurrent jobs do not drop each other's entries */
async function updateActiveJobs(
  projectDir: string,
  change: (jobs: TrainingJob[]) => TrainingJob[],
  options: ExistingProject = {},
): Promise<void> {
  const runsDir = dirname(activePath(projectDir));
  if (options.existingProject)
    await mkdirUnder(join(projectDir, ".ml-ralph"), runsDir);
  else await mkdir(runsDir, { recursive: true });
  const lock = lockPath(projectDir);
  const deadline = Date.now() + 5000;
  while (true) {
    try {
      await mkdir(lock);
      break;
    } catch (error) {
      // The runs directory went away: no lock can ever be taken
      if (isMissing(error)) throw error;
      if (Date.now() > deadline)
        await rm(lock, { recursive: true, force: true });
      else await new Promise((r) => setTimeout(r, 20));
    }
  }
  try {
    const jobs = change(await readActiveJobs(projectDir));
    const tmp = `${activePath(projectDir)}.${process.pid}.tmp`;
    await writeFile(tmp, `${JSON.stringify({ jobs }, null, 2)}\n`);
    await rename(tmp, activePath(projectDir));
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

async function removeActiveJob(
  projectDir: string,
  id: string,
  options: ExistingProject = {},
): Promise<void> {
  await updateActiveJobs(
    projectDir,
    (jobs) => jobs.filter((j) => j.id !== id),
    options,
  );
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Drop entries whose process is gone (a wrapper killed with SIGKILL, a reboot); returns what was removed */
export async function pruneStaleJobs(
  projectDir: string,
  alive: (pid: number) => boolean = isPidAlive,
  removeContainer?: (name: string) => void,
): Promise<TrainingJob[]> {
  const removed: TrainingJob[] = [];
  await updateActiveJobs(projectDir, (jobs) =>
    jobs.filter((job) => {
      if (alive(job.pid)) return true;
      removed.push(job);
      return false;
    }),
  );
  // A sandbox job whose wrapper died may have left its container running
  for (const job of removed) {
    if (job.container) removeContainer?.(job.container);
  }
  return removed;
}

export interface StopJobResult {
  /** stopped: SIGTERM sent; not_running: pid already gone; error: the kill failed */
  outcome: "stopped" | "not_running" | "error";
  message: string;
}

export interface StopJobOptions {
  graceMs?: number;
  /** Signal sender (default: the job's process group, then the pid) */
  kill?: (pid: number, signal: NodeJS.Signals | 0) => void;
  /** Removes a sandbox job's container (killing the `docker run` client does not stop it) */
  removeContainer?: (name: string) => void;
}

function killJob(pid: number, signal: NodeJS.Signals | 0): void {
  try {
    process.kill(-pid, signal); // jobs run as their own process group
  } catch {
    process.kill(pid, signal);
  }
}

/**
 * SIGTERM the job, SIGKILL it after the grace period if it is still alive,
 * and remove its entry from active.json either way.
 */
export async function stopJob(
  projectDir: string,
  job: TrainingJob,
  options: StopJobOptions = {},
): Promise<StopJobResult> {
  const kill = options.kill ?? killJob;
  const graceMs = options.graceMs ?? KILL_GRACE_MS;
  let result: StopJobResult;
  try {
    kill(job.pid, "SIGTERM");
    result = { outcome: "stopped", message: `stopping ${job.id}` };
    const timer = setTimeout(() => {
      try {
        kill(job.pid, "SIGKILL");
      } catch {
        // already exited
      }
      if (job.container) options.removeContainer?.(job.container);
    }, graceMs);
    timer.unref?.();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    result =
      code === "ESRCH"
        ? { outcome: "not_running", message: "job not running" }
        : { outcome: "error", message: (error as Error).message };
    if (job.container) options.removeContainer?.(job.container);
  }
  await removeActiveJob(projectDir, job.id);
  return result;
}

/** The last `lines` lines of the job's log, or null when the file is missing */
export async function tailJobLog(
  logPath: string,
  lines = LOG_TAIL_LINES,
): Promise<string[] | null> {
  let text: string;
  try {
    text = await readFile(logPath, "utf8");
  } catch {
    return null;
  }
  const all = text.split("\n");
  if (all[all.length - 1] === "") all.pop();
  return all.slice(-lines);
}

export interface JobCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const USAGE = `Usage: ml-ralph job start [--gpus <n>] [--est-minutes <n>] [--hypothesis-id <id>] <cmd> [args...]

Runs the command, writes its pid, command, start time and log path to
.ml-ralph/runs/active.json, and removes the entry when it exits. Output goes
to the log file and to this terminal. A single argument runs through the shell.

When config.json sets ${THRESHOLD_KEY}, both flags are required, and a job
estimated above it is critiqued against conclusions.md and kanban.json first;
a rejected job does not start.

--gpus <n> declares how many GPUs the job uses (0 for none); the run's GPU-hours
are gpus x runtime. When config.json sets max_gpu_hours, --gpus is required and
a job is refused once the run has used the cap.`;

/** Leading `--gpus` / `--est-minutes` / `--hypothesis-id` flags (space or `=` form), then the command */
function parseJobArgs(args: string[]):
  | {
      cmd: string[];
      estMinutes?: number;
      hypothesisId?: string;
      gpus?: number;
    }
  | { error: string } {
  let estMinutes: number | undefined;
  let hypothesisId: string | undefined;
  let gpus: number | undefined;
  let i = 0;
  for (; i < args.length; i++) {
    const m = /^(--gpus|--est-minutes|--hypothesis-id)(?:=(.*))?$/.exec(
      args[i] as string,
    );
    if (!m) break;
    const value = m[2] ?? args[++i];
    if (value === undefined || value === "") {
      return { error: `${m[1]} needs a value\n${USAGE}` };
    }
    if (m[1] === "--hypothesis-id") {
      hypothesisId = value;
      continue;
    }
    const n = Number(value);
    if (m[1] === "--gpus") {
      if (!/^\d+$/.test(value) || !Number.isSafeInteger(n)) {
        return {
          error: `--gpus must be a non-negative whole number of GPUs (got ${JSON.stringify(value)})`,
        };
      }
      gpus = n;
      continue;
    }
    if (!Number.isFinite(n) || n <= 0) {
      return {
        error: `--est-minutes must be a positive number of minutes (got ${JSON.stringify(value)})`,
      };
    }
    estMinutes = n;
  }
  return {
    cmd: args.slice(i),
    ...(estMinutes !== undefined ? { estMinutes } : {}),
    ...(hypothesisId !== undefined ? { hypothesisId } : {}),
    ...(gpus !== undefined ? { gpus } : {}),
  };
}

/** `ml-ralph job start <cmd>`: run the command as a recorded job; resolves when it exits */
export async function runJobCommand(
  args: string[],
  options: {
    cwd?: string;
    claudeBin?: string;
    critiqueTimeoutMs?: number;
    /**
     * Return as soon as the job is recorded (the sandbox forwarder: a job can
     * outlive the agent's tool timeout). Output goes only to the job log, and
     * the exit code to `<log>.exit`.
     */
    detach?: boolean;
    /** Sandbox mode: run the command in a container instead of on the host */
    wrap?: CommandWrapper;
  } = {},
): Promise<JobCommandResult> {
  const fail = (stderr: string): JobCommandResult => ({
    code: 1,
    stdout: "",
    stderr: `${stderr}\n`,
  });
  if (args[0] !== "start" || args.length < 2) return fail(USAGE);
  // Help is not a command to run as a job
  if (args[1] === "--help" || args[1] === "-h") {
    return { code: 0, stdout: `${USAGE}\n`, stderr: "" };
  }
  const parsed = parseJobArgs(args.slice(1));
  if ("error" in parsed) return fail(parsed.error);
  const { cmd, estMinutes, hypothesisId, gpus } = parsed;
  if (cmd.length === 0) return fail(USAGE);

  const cwd = options.cwd ?? process.cwd();
  const projectDir = await findProjectDir(cwd);
  if (!projectDir)
    return fail("No .ml-ralph/ directory found; run init first.");

  const caps = await readBudgetCaps(projectDir);
  if (!caps.ok) return fail(caps.error);
  // No sandbox: the project's executor decides where the job runs (here, or on a RunPod pod)
  const executor = options.wrap
    ? { ok: true as const, wrap: options.wrap }
    : await executorWrapper(projectDir);
  if (!executor.ok) return fail(executor.error);
  // A RunPod lease counts its own GPU-hours; --gpus only matters for local jobs
  const remote = !options.wrap && executor.wrap !== undefined;
  const gpuCap = caps.caps.max_gpu_hours;
  const runId = await readRunId(projectDir);
  if (gpuCap !== undefined) {
    if (gpus === undefined && !remote) {
      return fail(
        `config.json sets max_gpu_hours (${gpuCap}), so job start needs --gpus <n> (how many GPUs the job uses; 0 for none).`,
      );
    }
    const used = await readGpuHours(projectDir, runId);
    if (used >= gpuCap) {
      return fail(
        `max_gpu_hours (${gpuCap}) is used up (${used.toFixed(2)} GPU-hours); no job can start.`,
      );
    }
  }

  const threshold = await readCritiqueThreshold(projectDir);
  if (!threshold.ok) return fail(threshold.error);
  if (threshold.threshold !== undefined) {
    if (estMinutes === undefined || hypothesisId === undefined) {
      return fail(
        `config.json sets ${THRESHOLD_KEY} (${threshold.threshold}), so job start needs both --est-minutes <n> and --hypothesis-id <id> (the id of a logged hypothesis).`,
      );
    }
    const hypothesis = await findHypothesis(projectDir, hypothesisId);
    if (!hypothesis) {
      return fail(
        `--hypothesis-id ${hypothesisId}: no hypothesis with that id in .ml-ralph/log.jsonl; log it first with \`ml-ralph log hypothesis\`.`,
      );
    }
    if (estMinutes > threshold.threshold) {
      const critique = await critiqueJob({
        projectPath: projectDir,
        hypothesisId,
        hypothesis,
        estMinutes,
        command: cmd.join(" "),
        ...(options.claudeBin ? { claudeBin: options.claudeBin } : {}),
        ...(options.critiqueTimeoutMs
          ? { timeoutMs: options.critiqueTimeoutMs }
          : {}),
      });
      if (critique.verdict === "reject") return fail(critique.reason);
    }
  }

  const id = `job_${Date.now()}_${process.pid}_${randomBytes(2).toString("hex")}`;
  const logPath = join(projectDir, ".ml-ralph", "runs", "logs", `${id}.log`);
  await mkdir(dirname(logPath), { recursive: true });
  const log = createWriteStream(logPath, { flags: "a" });

  const argv = cmd.length === 1 ? ["sh", "-c", cmd[0] as string] : cmd;
  const wrapped = executor.wrap?.(argv, { kind: "job", cwd });
  const [bin, ...binArgs] = wrapped?.argv ?? argv;
  const child = spawn(bin as string, binArgs, {
    cwd,
    detached: true,
    env: { ...process.env, [CACHE_DIR_ENV]: await localCacheDir(projectDir) },
  });

  const exit = new Promise<number>((resolve) => {
    child.on("error", (error) => {
      process.stderr.write(`${error.message}\n`);
      resolve(127);
    });
    child.on("close", (code, signal) =>
      resolve(code ?? (signal ? 128 + (osConstants.signals[signal] ?? 15) : 1)),
    );
  });
  for (const [stream, sink] of [
    [child.stdout, process.stdout],
    [child.stderr, process.stderr],
  ] as const) {
    stream?.on("data", (chunk: Buffer) => {
      log.write(chunk);
      if (!options.detach) sink.write(chunk);
    });
  }

  if (child.pid === undefined) {
    log.end();
    return { code: await exit, stdout: "", stderr: "" };
  }
  const pid = child.pid;
  const startedAt = Date.now();
  const ledger =
    gpus !== undefined && gpus > 0 && !remote
      ? {
          job_id: id,
          run_id: runId ?? "",
          gpus,
          pid,
          started_at: startedAt,
          last_seen: startedAt,
        }
      : null;
  // A detached job can outlive its project directory (removed by the user or a
  // test). Every write below needs `.ml-ralph/` to exist and never creates it,
  // so a late write fails with ENOENT rather than recreating the project
  const existing = { existingProject: true };
  if (ledger) await writeGpuJob(projectDir, ledger, existing);
  const projectGone = () => !existsSync(join(projectDir, ".ml-ralph"));
  const heartbeat = ledger
    ? setInterval(() => {
        ledger.last_seen = Date.now();
        void writeGpuJob(projectDir, ledger, existing).catch(() => {
          // best effort: the next heartbeat writes the ledger again
        });
      }, HEARTBEAT_MS)
    : null;
  await updateActiveJobs(
    projectDir,
    (jobs) => [
      ...jobs.filter((j) => j.id !== id),
      {
        id,
        storyId: "",
        experimentId: "",
        pid,
        command: cmd.join(" "),
        logPath,
        ...(wrapped ? { container: wrapped.container } : {}),
        ...(gpus !== undefined ? { gpus } : {}),
        startedAt: new Date(startedAt).toISOString(),
        status: "running",
      },
    ],
    existing,
  );

  const finish = async (code: number) => {
    if (heartbeat) clearInterval(heartbeat);
    await new Promise<void>((resolve) => log.end(resolve));
    if (ledger) {
      const endedAt = Date.now();
      await writeGpuJob(
        projectDir,
        { ...ledger, last_seen: endedAt, ended_at: endedAt },
        existing,
      ).catch(() => {
        // best effort: a stale ledger entry is pruned later
      });
    }
    if (options.detach) {
      await writeFile(`${logPath}.exit`, `${code}\n`).catch(() => {
        // best effort: the logs directory went away while the job ran
      });
    }
    await removeActiveJob(projectDir, id, existing).catch((error) => {
      // The project went away while the job ran: nothing left to update
      if (!(isMissing(error) && projectGone())) throw error;
    });
  };

  if (options.detach) {
    // The runner (the TUI process) outlives the job, so it must not take SIGTERM/SIGINT for the job
    void exit.then(finish).catch((error: unknown) => {
      // best effort: nobody awaits a detached job's bookkeeping
      process.stderr.write(
        `ml-ralph job ${id}: could not record the exit: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    });
    return {
      code: 0,
      stdout: `job_id: ${id}\nlog: ${logPath}\nexit code: ${logPath}.exit (written when the job ends)\nThe job keeps running after this command returns; follow it with: tail -f ${logPath}\n`,
      stderr: "",
    };
  }

  const forward = (signal: NodeJS.Signals) => () => {
    try {
      killJob(pid, signal);
    } catch {
      // already gone
    }
  };
  const onTerm = forward("SIGTERM");
  const onInt = forward("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);

  const code = await exit;
  process.off("SIGTERM", onTerm);
  process.off("SIGINT", onInt);
  await finish(code);
  return { code, stdout: "", stderr: "" };
}
