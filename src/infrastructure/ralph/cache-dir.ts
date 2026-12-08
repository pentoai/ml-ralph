/**
 * ML_RALPH_CACHE_DIR: a directory evals and jobs can keep work in between
 * runs (fold predictions of fixed base models, encoded features), so an
 * experiment does not recompute what did not change. Here it is the
 * project's .ml-ralph/cache; on a RunPod pod it is on the pod's volume
 * (ml-ralph-run sets it), kept while the pod exists and never synced.
 */

import { mkdir } from "node:fs/promises";
import { join } from "node:path";

export const CACHE_DIR_ENV = "ML_RALPH_CACHE_DIR";

/** The project's local cache directory, created when missing */
export async function localCacheDir(projectDir: string): Promise<string> {
  const dir = join(projectDir, ".ml-ralph", "cache");
  await mkdir(dir, { recursive: true });
  return dir;
}
