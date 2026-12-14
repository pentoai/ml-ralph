/**
 * Verifier records - each verifier run's per-check results and full output,
 * kept in the runner's records store outside the project
 * (<records dir>/verifier/<id>.json, keyed by the project-path hash).
 *
 * The project only ever gets the verdict and a coded reason (the
 * verifier_verdict event in log.jsonl), so the agent cannot read which check
 * failed and tune its next candidate to the checks. In host mode an agent with
 * full permissions could still read ~/.config; the Docker sandbox, which never
 * mounts it, closes that.
 */

import { mkdir, readdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { readLogFile } from "./log-parser.ts";
import { recordsDir } from "./records.ts";

type Env = Record<string, string | undefined>;

/** The only reasons a verifier_verdict event carries: built by the runner, never verifier text */
export const VERIFIER_REASONS = [
  "checks_passed",
  "checks_failed",
  "verifier_error",
] as const;
export type VerifierReason = (typeof VERIFIER_REASONS)[number];

type VerifierCheckName = "leakage" | "protocol_change" | "rubrics";
export type VerifierChecks = Record<
  VerifierCheckName,
  "pass" | "fail" | "unknown"
>;

/** One verifier run, as the runner stores it */
export interface VerifierRecord {
  id: string;
  ts: string;
  hypothesis_id: string;
  model: string | null;
  duration_ms: number;
  verdict: "approve" | "reject";
  reason: VerifierReason;
  /** "unknown" when the verifier failed to produce a usable answer */
  checks: VerifierChecks;
  /** The verifier's own one-line reason; absent when it gave none */
  verifier_reason?: string;
  /** Why the run failed, when reason is "verifier_error" */
  error?: string;
  raw_output: string | null;
  raw_stderr: string | null;
}

/** Where the verifier output files were written before the store; never read again */
export const LEGACY_VERIFIER_DIR = ".ml-ralph/verifier";

const NOTICE_FILE = "verifier-legacy-noted.json";

/** The project's verifier output directory (it need not exist) */
export async function verifierDir(
  projectPath: string,
  env: Env = process.env,
): Promise<string> {
  return join(await recordsDir(projectPath, env), "verifier");
}

const safeId = (id: string) => id.replace(/[^A-Za-z0-9._-]/g, "_");

/** Save one verifier run in the store */
export async function writeVerifierRecord(
  projectPath: string,
  record: VerifierRecord,
  env: Env = process.env,
): Promise<string> {
  const dir = await verifierDir(projectPath, env);
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${safeId(record.id)}.json`);
  await Bun.write(path, `${JSON.stringify(record, null, 2)}\n`);
  return path;
}

const isRecord = (value: unknown): value is VerifierRecord => {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    typeof r.id === "string" &&
    (r.verdict === "approve" || r.verdict === "reject") &&
    typeof r.checks === "object" &&
    r.checks !== null
  );
};

/** One verifier run by id, or null when the store has no usable record of it */
export async function readVerifierRecord(
  projectPath: string,
  id: string,
  env: Env = process.env,
): Promise<VerifierRecord | null> {
  try {
    const value: unknown = await Bun.file(
      join(await verifierDir(projectPath, env), `${safeId(id)}.json`),
    ).json();
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * The newest verifier runs in the store, newest first. Sorted by each
 * record's own ts after reading them all, so the limit never hides a newer run.
 */
export async function readVerifierRecords(
  projectPath: string,
  limit = 10,
  env: Env = process.env,
): Promise<VerifierRecord[]> {
  const dir = await verifierDir(projectPath, env);
  let names: string[];
  try {
    names = (await readdir(dir)).filter((n) => n.endsWith(".json"));
  } catch {
    return [];
  }
  const records: VerifierRecord[] = [];
  for (const name of names) {
    try {
      const value: unknown = await Bun.file(join(dir, name)).json();
      if (isRecord(value)) records.push(value);
    } catch {
      // A torn file is not a record
    }
  }
  records.sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : 0));
  return records.slice(0, limit);
}

/**
 * A verifier_verdict event from before the store: it carries per-check
 * results or an output path, or lacks the verifier_id the runner now writes.
 * Such events are never read.
 */
export function isLegacyVerifierEvent(event: {
  type?: unknown;
  [key: string]: unknown;
}): boolean {
  return (
    event.type === "verifier_verdict" &&
    ("checks" in event ||
      "output_path" in event ||
      typeof event.verifier_id !== "string")
  );
}

const exists = async (path: string) => {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
};

/**
 * What the project still holds of the verifier output from before the store:
 * the .ml-ralph/verifier directory (when not empty) and the number of old
 * verifier_verdict events in log.jsonl. Returned once (marking the store),
 * then nothing. Only the event shape is checked: the old files are never opened.
 */
export async function takeIgnoredLegacyVerifier(
  projectPath: string,
  env: Env = process.env,
): Promise<{ files: string[]; events: number } | null> {
  const dir = await recordsDir(projectPath, env);
  if (await exists(join(dir, NOTICE_FILE))) return null;
  const files: string[] = [];
  try {
    if ((await readdir(join(projectPath, LEGACY_VERIFIER_DIR))).length > 0) {
      files.push(LEGACY_VERIFIER_DIR);
    }
  } catch {
    // No legacy directory
  }
  const events = (await readLogFile(projectPath)) as unknown as Array<
    Record<string, unknown>
  >;
  const count = events.filter(isLegacyVerifierEvent).length;
  if (files.length === 0 && count === 0) return null;
  await mkdir(dir, { recursive: true });
  await Bun.write(
    join(dir, NOTICE_FILE),
    `${JSON.stringify({ files, events: count, noted_at: new Date().toISOString() }, null, 2)}\n`,
  );
  return { files, events: count };
}
