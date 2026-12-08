/**
 * `ml-ralph pods [list|stop|reap]`: the project's RunPod pods, for the operator
 * and for a cron job that makes sure none idles
 */

import { readRunId } from "../budget.ts";
import { readGpuSpend } from "../gpu-hours.ts";
import { findProjectDir } from "../log-command.ts";
import { remoteDeps } from "./exec.ts";
import type { PodPool } from "./pool.ts";

export interface PodsCommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

const USAGE = `Usage: ml-ralph pods [list|stop|reap] [--project <dir>]

  list   the project's pods: status, GPU, price, and the command holding each
  stop   stop every pod that is not running a command
  reap   stop the pods idle longer than executor.idle_stop_minutes (for cron)`;

const ok = (stdout: string): PodsCommandResult => ({
  code: 0,
  stdout,
  stderr: "",
});
const fail = (stderr: string): PodsCommandResult => ({
  code: 1,
  stdout: "",
  stderr: `${stderr}\n`,
});

export async function listPods(
  pool: PodPool,
  now = Date.now(),
): Promise<string> {
  const pods = await pool.describe();
  if (pods.length === 0) return "No pods.\n";
  const lines = pods.map((p) => {
    const holder = p.lease
      ? `running a command since ${p.lease.since}`
      : p.status === "RUNNING" && p.freedAt
        ? `idle ${Math.round((now - Date.parse(p.freedAt)) / 60_000)} min`
        : "";
    return `${p.id}  ${p.status.padEnd(8)} ${(p.gpu ?? "-").padEnd(24)} $${p.costPerHr.toFixed(2)}/h  ${holder}`.trimEnd();
  });
  const hourly = pods
    .filter((p) => p.status === "RUNNING")
    .reduce((sum, p) => sum + p.costPerHr, 0);
  return `${lines.join("\n")}\nRunning now: $${hourly.toFixed(2)}/h\n`;
}

/** "This run: 3.20 GPU-hours, $1.89 on pods" while a run is going, else nothing */
export async function runSpend(projectPath: string): Promise<string> {
  const runId = await readRunId(projectPath);
  if (!runId) return "";
  const spend = await readGpuSpend(projectPath, runId);
  return `This run: ${spend.gpuHours.toFixed(2)} GPU-hours, $${spend.podUsd.toFixed(2)} on pods\n`;
}

function parse(args: string[]): { action: string; project?: string } | string {
  let action = "list";
  let project: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as string;
    if (a === "--project") project = args[++i];
    else if (["list", "stop", "reap"].includes(a)) action = a;
    else return a === "--help" || a === "-h" ? "help" : `unknown argument ${a}`;
  }
  return { action, ...(project ? { project } : {}) };
}

export async function runPodsCommand(
  args: string[],
  cwd = process.cwd(),
): Promise<PodsCommandResult> {
  const parsed = parse(args);
  if (parsed === "help") return ok(`${USAGE}\n`);
  if (typeof parsed === "string") return fail(`${parsed}\n${USAGE}`);
  const project = parsed.project ?? (await findProjectDir(cwd));
  if (!project)
    return fail("No .ml-ralph/ directory found; pass --project <dir>.");
  const deps = await remoteDeps(project);
  if (typeof deps === "string") return fail(deps);
  try {
    if (parsed.action === "list") {
      return ok(`${await listPods(deps.pool)}${await runSpend(project)}`);
    }
    const stopped = await deps.pool.reap({ all: parsed.action === "stop" });
    return ok(
      stopped.length === 0
        ? "No pod to stop.\n"
        : `Stopped ${stopped.join(", ")}\n`,
    );
  } catch (error) {
    return fail(error instanceof Error ? error.message : String(error));
  }
}

/** Stop every free pod of a project that uses the executor; for the end of a run. Never throws */
export async function stopIdlePods(projectPath: string): Promise<string[]> {
  try {
    const deps = await remoteDeps(projectPath);
    if (typeof deps === "string") return [];
    return await deps.pool.reap({ all: true });
  } catch {
    return [];
  }
}

type PodsResult<T> = ({ ok: true } & T) | { ok: false; error: string };

/** The project's pods as data (the MCP tool `pods`) */
export async function describePods(projectPath: string): Promise<
  PodsResult<{
    pods: Awaited<ReturnType<PodPool["describe"]>>;
    running_usd_per_hour: number;
  }>
> {
  const deps = await remoteDeps(projectPath);
  if (typeof deps === "string") return { ok: false, error: deps };
  try {
    const pods = await deps.pool.describe();
    const hourly = pods
      .filter((p) => p.status === "RUNNING")
      .reduce((sum, p) => sum + p.costPerHr, 0);
    return { ok: true, pods, running_usd_per_hour: hourly };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/** Stop every pod not running a command (the MCP tool `stop_pods`) */
export async function stopPods(
  projectPath: string,
): Promise<PodsResult<{ stopped: string[] }>> {
  const deps = await remoteDeps(projectPath);
  if (typeof deps === "string") return { ok: false, error: deps };
  try {
    return { ok: true, stopped: await deps.pool.reap({ all: true }) };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
