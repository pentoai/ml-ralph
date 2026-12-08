/**
 * Commit snapshots for background evals: the candidate is scored from a
 * detached checkout of the commit it was submitted at, so the agent can keep
 * editing and committing in its worktree while the eval runs for hours.
 */

import { readdir, realpath, rm, symlink } from "node:fs/promises";
import { join } from "node:path";
import { runGit } from "./git.ts";

const SNAPSHOTS_DIR = ".ml-ralph/snapshots";

/** Never linked into a snapshot: git's own entry and the runner's state */
const SKIP = new Set([".git", ".ml-ralph"]);

/**
 * Check out `sha` of `workDir` into a fresh directory under the project's
 * state, with the untracked top-level entries of `workDir` (data, cached
 * artifacts, a virtualenv) linked in, run `fn` there, and remove it. Without
 * a usable checkout `fn` runs in `workDir` itself.
 */
export async function withSnapshot<T>(
  options: { projectDir: string; workDir: string; sha: string; id: string },
  fn: (dir: string) => Promise<T>,
): Promise<T> {
  const dir = join(options.projectDir, SNAPSHOTS_DIR, options.id);
  const added = await runGit(options.workDir, [
    "worktree",
    "add",
    "--detach",
    dir,
    options.sha,
  ]);
  if (added.code !== 0) return fn(options.workDir);
  try {
    const present = new Set(await readdir(dir));
    for (const name of await readdir(options.workDir)) {
      if (SKIP.has(name) || present.has(name)) continue;
      // Resolve first: a worker's data is itself a link to the project's
      const target = await realpath(join(options.workDir, name)).catch(
        () => null,
      );
      if (target) await symlink(target, join(dir, name));
    }
    return await fn(dir);
  } finally {
    await runGit(options.workDir, ["worktree", "remove", "--force", dir]);
    await rm(dir, { recursive: true, force: true });
    await runGit(options.workDir, ["worktree", "prune"]);
  }
}
