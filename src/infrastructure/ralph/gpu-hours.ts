/**
 * GPU-hours ledger: one record per `ml-ralph job start --gpus N` job, and one
 * per command run on a RunPod pod (an eval seed, a holdout score, a job),
 * under .ml-ralph/budget/gpu-jobs/, so the run's usage survives job ends and
 * restarts
 */

import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mkdirUnder } from "./mkdir-under.ts";

const LEDGER_DIR = ".ml-ralph/budget/gpu-jobs";
const MS_PER_HOUR = 3_600_000;

/** Milliseconds between heartbeats of a running job's ledger record */
export const HEARTBEAT_MS = 30_000;

export interface GpuJobRecord {
  job_id: string;
  run_id: string;
  gpus: number;
  pid: number;
  started_at: number;
  /** Last time the job's `job start` process confirmed the job was alive */
  last_seen: number;
  ended_at?: number;
  /** A RunPod lease: what the pod costs per hour */
  usd_per_hr?: number;
  /** A RunPod lease: eval, holdout or job */
  kind?: string;
}

const recordPath = (projectDir: string, jobId: string) =>
  join(projectDir, LEDGER_DIR, `${jobId}.json`);

/**
 * Write (or replace) a job's record atomically, so a reader never sees half of it.
 * With `existingProject`, `.ml-ralph/` must exist: a removed project fails with
 * ENOENT instead of being recreated (a job's late heartbeat or end record).
 */
export async function writeGpuJob(
  projectDir: string,
  record: GpuJobRecord,
  options: { existingProject?: boolean } = {},
): Promise<void> {
  const ledger = join(projectDir, LEDGER_DIR);
  if (options.existingProject)
    await mkdirUnder(join(projectDir, ".ml-ralph"), ledger);
  else await mkdir(ledger, { recursive: true });
  const tmp = `${recordPath(projectDir, record.job_id)}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(record)}\n`);
  await rename(tmp, recordPath(projectDir, record.job_id));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Every record in the ledger, in no particular order; torn or foreign files are skipped */
export async function readGpuJobs(projectDir: string): Promise<GpuJobRecord[]> {
  let names: string[];
  try {
    names = await readdir(join(projectDir, LEDGER_DIR));
  } catch {
    return [];
  }
  const records: GpuJobRecord[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    try {
      const r = (await Bun.file(
        join(projectDir, LEDGER_DIR, name),
      ).json()) as GpuJobRecord | null;
      if (
        typeof r?.job_id === "string" &&
        typeof r.gpus === "number" &&
        typeof r.started_at === "number"
      ) {
        records.push(r);
      }
    } catch {
      // A torn or foreign file is not a record
    }
  }
  return records;
}

/**
 * GPU-hours of `runId`: gpus × runtime over its finished and running jobs.
 * A record with no end time counts up to now while its process is alive and up
 * to its last heartbeat once it is gone, so a killed wrapper stops accruing.
 */
export async function readGpuHours(
  projectDir: string,
  runId: string | null,
  now = Date.now(),
  alive: (pid: number) => boolean = pidAlive,
): Promise<number> {
  return (await readGpuSpend(projectDir, runId, now, alive)).gpuHours;
}

/** GPU-hours of `runId` (as readGpuHours) and what its RunPod leases cost in USD */
export async function readGpuSpend(
  projectDir: string,
  runId: string | null,
  now = Date.now(),
  alive: (pid: number) => boolean = pidAlive,
): Promise<{ gpuHours: number; podUsd: number }> {
  const spend = { gpuHours: 0, podUsd: 0 };
  if (!runId) return spend;
  for (const r of await readGpuJobs(projectDir)) {
    if (r.run_id !== runId) continue;
    const end = r.ended_at ?? (alive(r.pid) ? now : r.last_seen);
    const hours = Math.max(0, end - r.started_at) / MS_PER_HOUR;
    spend.gpuHours += r.gpus * hours;
    spend.podUsd += (r.usd_per_hr ?? 0) * hours;
  }
  return spend;
}
