/**
 * Runner records store - incumbent, baseline and every eval's metrics and event, kept outside the project
 *
 * Lives next to the holdout config ($XDG_CONFIG_HOME/ml-ralph/records/<id>/,
 * else ~/.config/ml-ralph/records/<id>/), keyed by the same hash of the
 * project path as the lock store, the run store and the holdout records. The
 * promotion gate reads its inputs only from here, so files the agent writes
 * inside the project cannot forge a promotion. In host mode an agent with full
 * permissions could still write ~/.config; the Docker sandbox, which never
 * mounts it, closes that.
 */

import { mkdir, readdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { holdoutConfigFile } from "./holdout-config.ts";
import { projectKey } from "./lock-store.ts";

type Env = Record<string, string | undefined>;

/** Where the records were kept before the store; never read again, only named once */
export const LEGACY_RECORDS = [
  ".ml-ralph/incumbent.json",
  ".ml-ralph/baseline.json",
  ".ml-ralph/evals",
] as const;

const NOTICE_FILE = "legacy-noted.json";

/** The project's records directory (it need not exist) */
export async function recordsDir(
  projectPath: string,
  env: Env = process.env,
): Promise<string> {
  return join(
    dirname(holdoutConfigFile(env)),
    "records",
    await projectKey(projectPath),
  );
}

/** Pointer to the current incumbent */
export async function incumbentFile(
  projectPath: string,
  env: Env = process.env,
): Promise<string> {
  return join(await recordsDir(projectPath, env), "incumbent.json");
}

/** The commit the project's first run under the store started from */
export async function baselineFile(
  projectPath: string,
  env: Env = process.env,
): Promise<string> {
  return join(await recordsDir(projectPath, env), "baseline.json");
}

/** One directory per eval, holding metrics.json and event.json */
export async function evalsDir(
  projectPath: string,
  env: Env = process.env,
): Promise<string> {
  return join(await recordsDir(projectPath, env), "evals");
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
 * The in-project records from before the store that have not been named yet.
 * Returns them once (marking the store), then an empty list. An empty
 * .ml-ralph/evals directory does not count.
 */
export async function takeIgnoredLegacyRecords(
  projectPath: string,
  env: Env = process.env,
): Promise<string[]> {
  const dir = await recordsDir(projectPath, env);
  if (await exists(join(dir, NOTICE_FILE))) return [];
  const found: string[] = [];
  for (const rel of LEGACY_RECORDS) {
    const path = join(projectPath, rel);
    if (rel.endsWith("evals")) {
      try {
        if ((await readdir(path)).length > 0) found.push(rel);
      } catch {
        // No evals directory
      }
    } else if (await exists(path)) {
      found.push(rel);
    }
  }
  if (found.length === 0) return [];
  await mkdir(dir, { recursive: true });
  await Bun.write(
    join(dir, NOTICE_FILE),
    `${JSON.stringify({ files: found, noted_at: new Date().toISOString() }, null, 2)}\n`,
  );
  return found;
}
