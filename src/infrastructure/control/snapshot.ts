/**
 * Snapshot - one JSON document with everything the board shows about a run
 *
 * Status, the runner-verified results, the whole research log, the GPU job
 * ledger and the Kaggle submissions. A pod writes one with
 * `ml-ralph snapshot`, and `ml-ralph board` turns any number of them into one
 * page. It carries leaderboard scores, so the research agent may not take one.
 */

import { basename, join } from "node:path";
import { type GpuJobRecord, readGpuJobs } from "../ralph/gpu-hours.ts";
import { readLogFile } from "../ralph/log-parser.ts";
import type { RalphEvent } from "../ralph/templates.ts";
import {
  getResults,
  getStatus,
  INSIDE_RUN,
  insideRunSession,
  type ResultsReport,
  type StatusReport,
} from "./ops.ts";
import type { OpResult } from "./setup.ts";
import { readSubmissions, type Submission } from "./submissions.ts";

type Env = Record<string, string | undefined>;

const SNAPSHOT_VERSION = 1;

export interface Snapshot {
  version: typeof SNAPSHOT_VERSION;
  taken_at: string;
  /** The PRD's project name, else the directory name */
  name: string;
  project_path: string;
  status: StatusReport;
  /** Every runner-scored eval and promotion decision, newest first */
  results: ResultsReport;
  events: RalphEvent[];
  gpu_jobs: GpuJobRecord[];
  submissions: Submission[];
}

async function projectName(projectPath: string): Promise<string> {
  try {
    const prd = (await Bun.file(
      join(projectPath, ".ml-ralph/prd.json"),
    ).json()) as { project?: unknown } | null;
    if (typeof prd?.project === "string" && prd.project.trim()) {
      return prd.project.trim();
    }
  } catch {
    // No PRD yet: the directory names the run
  }
  return basename(projectPath);
}

export async function takeSnapshot(
  projectPath: string,
  env: Env = process.env,
  now = new Date(),
): Promise<OpResult<{ snapshot: Snapshot }>> {
  if (insideRunSession(env)) return INSIDE_RUN;
  const [name, status, results, events, gpuJobs, submissions] =
    await Promise.all([
      projectName(projectPath),
      getStatus(projectPath, env),
      getResults(projectPath, Number.MAX_SAFE_INTEGER),
      readLogFile(projectPath),
      readGpuJobs(projectPath),
      readSubmissions(projectPath, env),
    ]);
  return {
    ok: true,
    snapshot: {
      version: SNAPSHOT_VERSION,
      taken_at: now.toISOString(),
      name,
      project_path: projectPath,
      status,
      results,
      events,
      gpu_jobs: gpuJobs.sort((a, b) => a.started_at - b.started_at),
      submissions,
    },
  };
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Check a parsed snapshot file just enough that the board can trust its shape */
export function parseSnapshot(
  value: unknown,
): OpResult<{ snapshot: Snapshot }> {
  if (!isObject(value) || value.version !== SNAPSHOT_VERSION) {
    return {
      ok: false,
      error: `not an ml-ralph snapshot (version ${SNAPSHOT_VERSION}); write one with \`ml-ralph snapshot\``,
    };
  }
  const missing = [
    ["name", typeof value.name === "string"],
    ["status", isObject(value.status)],
    ["results", isObject(value.results)],
    ["events", Array.isArray(value.events)],
    ["gpu_jobs", Array.isArray(value.gpu_jobs)],
    ["submissions", Array.isArray(value.submissions)],
  ]
    .filter(([, ok]) => !ok)
    .map(([key]) => key);
  if (missing.length > 0) {
    return {
      ok: false,
      error: `the snapshot is missing or has a malformed ${missing.join(", ")}`,
    };
  }
  return { ok: true, snapshot: value as unknown as Snapshot };
}
