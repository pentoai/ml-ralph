/**
 * `mkdir -p` that never creates the root it starts from. A detached job's
 * bookkeeping writes under `.ml-ralph/` after the job ends; if the project was
 * removed meanwhile, a recursive mkdir would recreate it. Each level here is a
 * plain mkdir, which fails with ENOENT once its parent is gone, so there is no
 * window between a check and the write.
 */

import { mkdir } from "node:fs/promises";
import { join, relative, sep } from "node:path";

/** Create `dir` and the levels between it and `root` (which must exist); ENOENT when `root` is gone */
export async function mkdirUnder(root: string, dir: string): Promise<void> {
  const rel = relative(root, dir);
  if (rel.startsWith("..")) throw new Error(`${dir} is not under ${root}`);
  let current = root;
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part);
    try {
      await mkdir(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
}

export const isMissing = (error: unknown) =>
  (error as NodeJS.ErrnoException)?.code === "ENOENT";
