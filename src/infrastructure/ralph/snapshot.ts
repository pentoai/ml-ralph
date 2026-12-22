/**
 * Commit snapshots for background evals: the candidate is scored from a
 * detached checkout of the commit it was submitted at, so the agent can keep
 * editing and committing in its worktree while the eval runs for hours.
 */

import {
  mkdir,
  readdir,
  realpath,
  rm,
  symlink,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { runGit } from "./git.ts";

export const SNAPSHOTS_DIR = ".ml-ralph/snapshots";

/**
 * Never linked, at any depth: git's own entry, the runner's state and Python's
 * bytecode cache (shared between checkouts, it would run one version's
 * bytecode for another's source).
 */
const SKIP = new Set([".git", ".ml-ralph", "__pycache__"]);

/**
 * Link what `workDir` has and the checkout in `dir` lacks (data, cached
 * artifacts, a virtualenv) into `dir`, so code checked out at an older commit
 * finds the same untracked files the candidate was scored with.
 *
 * A top-level entry the checkout lacks is linked whole. A directory both sides
 * have (a tracked `data/`) is entered, and what is missing inside it is linked
 * at the level where it is missing. Below the top level only untracked entries
 * are linked: a file committed since the checkout's commit is not part of that
 * commit's candidate. Nothing the checkout has is replaced.
 *
 * `onLink` gets the path (relative to `dir`) of every link as soon as it
 * exists, so a caller knows them all even when this throws partway.
 */
export async function linkUntracked(
  workDir: string,
  dir: string,
  onLink: (path: string) => void = () => undefined,
): Promise<void> {
  const tracked = await trackedPaths(workDir);
  const fill = async (parent: string) => {
    // The checkout may lack `parent`: a directory whose tracked files are all newer than its commit
    const present = new Map(
      (await entries(join(dir, parent)).catch(() => [])).map((e) => [
        e.name,
        e,
      ]),
    );
    for (const entry of await entries(join(workDir, parent))) {
      if (SKIP.has(entry.name)) continue;
      const path = join(parent, entry.name);
      const there = present.get(entry.name);
      const nested = parent !== "";
      // Git tracks this very path: a file, or a submodule (its contents are versioned by its own repository)
      if (tracked.files.has(path) && (there || nested)) continue;
      const shared = there
        ? there.isDirectory()
        : nested && tracked.dirs.has(path);
      if (entry.isDirectory() && shared) {
        await fill(path);
        continue;
      }
      if (there) continue;
      // Resolve first: a worker's data is itself a link to the project's
      const target = await realpath(join(workDir, path)).catch(() => null);
      if (!target) continue;
      await mkdir(join(dir, parent), { recursive: true });
      await symlink(target, join(dir, path));
      onLink(path);
    }
  };
  await fill("");
}

const entries = (dir: string) => readdir(dir, { withFileTypes: true });

/** The paths tracked at HEAD of `workDir` (files and submodules) and the directories that hold them */
async function trackedPaths(workDir: string) {
  const tree = await runGit(workDir, [
    "ls-tree",
    "-r",
    "-z",
    "--name-only",
    "HEAD",
  ]);
  const files = new Set(
    tree.code === 0 ? tree.out.split("\0").filter(Boolean) : [],
  );
  const dirs = new Set<string>();
  for (const file of files) {
    let parent = dirname(file);
    while (parent !== "." && !dirs.has(parent)) {
      dirs.add(parent);
      parent = dirname(parent);
    }
  }
  return { files, dirs };
}

/** A gitignore pattern that matches exactly `path`, relative to the checkout's root */
export const ignorePattern = (path: string) =>
  `/${path.replace(/[\\*?[\] ]/g, "\\$&").replace(/[\r\n]/g, "?")}`;

/**
 * Remove every symlink under `dir`, never following one, so whatever deletes
 * the checkout afterwards cannot reach a link's target. Never throws.
 */
export async function unlinkLinks(dir: string): Promise<void> {
  for (const entry of await entries(dir).catch(() => [])) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await unlinkLinks(path);
    else if (entry.isSymbolicLink()) {
      await unlink(path).catch(() => {
        // Already gone; removing the checkout takes the rest
      });
    }
  }
}

/**
 * Check out `sha` of `workDir` into a fresh directory under the project's
 * state, with the untracked entries of `workDir` linked in (see
 * linkUntracked), run `fn` there, and remove it. Without a usable checkout
 * `fn` runs in `workDir` itself.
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
    await linkUntracked(options.workDir, dir);
    return await fn(dir);
  } finally {
    await runGit(options.workDir, ["worktree", "remove", "--force", dir]);
    await rm(dir, { recursive: true, force: true });
    await runGit(options.workDir, ["worktree", "prune"]);
  }
}
