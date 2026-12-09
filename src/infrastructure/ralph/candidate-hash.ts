/**
 * Candidate hash - binds an eval to the exact bytes it scored
 *
 * `ml-ralph eval` records the hash; the promotion gate and holdout scoring
 * hash the candidate again and refuse it when the bytes changed after the eval.
 */

import { createHash } from "node:crypto";
import { readdir, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

/** Never part of a candidate: git's own data, the runner's state and Python's bytecode cache */
const SKIP_DIRS = new Set([".git", ".ml-ralph", "__pycache__"]);

/** Why a candidate is refused when its hash does not bind it to its eval */
export type CandidateHashReason =
  | "candidate_hash_missing"
  | "candidate_hash_mismatch";

/** Every file under `dir`, as sorted relative paths (with `/`), following symlinks once per real directory */
async function listFiles(dir: string): Promise<string[]> {
  const out: string[] = [];
  const seen = new Set<string>();
  const walk = async (abs: string, rel: string) => {
    const real = await realpath(abs);
    if (seen.has(real)) return;
    seen.add(real);
    for (const name of await readdir(abs)) {
      const childAbs = join(abs, name);
      const childRel = rel ? `${rel}/${name}` : name;
      const info = await stat(childAbs).catch(() => null);
      if (!info) continue;
      if (info.isDirectory()) {
        if (!SKIP_DIRS.has(name)) await walk(childAbs, childRel);
      } else if (info.isFile()) {
        out.push(childRel);
      }
    }
  };
  await walk(dir, "");
  return out.sort();
}

/**
 * sha256 of a candidate: a file's bytes, or for a directory every file under
 * it (`.git`, `.ml-ralph` and `__pycache__` excepted) as its relative path and
 * bytes, in sorted path order. Null when the path does not exist.
 */
export async function hashCandidate(path: string): Promise<string | null> {
  const info = await stat(path).catch(() => null);
  if (!info) return null;
  const hash = createHash("sha256");
  if (info.isFile()) {
    hash.update(new Uint8Array(await Bun.file(path).arrayBuffer()));
    return hash.digest("hex");
  }
  if (!info.isDirectory()) return null;
  for (const rel of await listFiles(path)) {
    const bytes = new Uint8Array(await Bun.file(join(path, rel)).arrayBuffer());
    // Path and length first, so moving bytes between files changes the hash
    hash.update(`${rel}\0${bytes.length}\0`);
    hash.update(bytes);
  }
  return hash.digest("hex");
}

/** Null when `path` still hashes to `recorded`, otherwise why it does not */
export async function checkCandidateHash(
  path: string,
  recorded: string | undefined,
): Promise<CandidateHashReason | null> {
  if (!recorded) return "candidate_hash_missing";
  return (await hashCandidate(path)) === recorded
    ? null
    : "candidate_hash_mismatch";
}
