import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "./git.ts";
import { withSnapshot } from "./snapshot.ts";

async function repo() {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-snap-"));
  const git = (...args: string[]) => runGit(dir, args);
  await git("init", "-q");
  await git("config", "user.email", "t@t");
  await git("config", "user.name", "t");
  await Bun.write(join(dir, ".gitignore"), "data/\n.ml-ralph/\n");
  await Bun.write(join(dir, "train.py"), "v1\n");
  await git("add", ".");
  await git("commit", "-qm", "v1");
  const sha = (await git("rev-parse", "HEAD")).out.trim();
  await mkdir(join(dir, "data"));
  await Bun.write(join(dir, "data/train.csv"), "a,b\n");
  await mkdir(join(dir, ".ml-ralph"));
  return { dir, git, sha };
}

test("scores the commit, not the files as they are now, with the untracked data linked in", async () => {
  const { dir, git, sha } = await repo();
  // The agent moved on after submitting the eval
  await Bun.write(join(dir, "train.py"), "v2\n");
  await git("commit", "-qam", "v2");
  const seen = await withSnapshot(
    { projectDir: dir, workDir: dir, sha, id: "bg-1" },
    async (snap) => ({
      snap,
      code: await Bun.file(join(snap, "train.py")).text(),
      data: await Bun.file(join(snap, "data/train.csv")).text(),
      names: (await readdir(snap)).sort(),
    }),
  );
  expect(seen.snap).toBe(join(dir, ".ml-ralph/snapshots/bg-1"));
  expect(seen.code).toBe("v1\n");
  expect(seen.data).toBe("a,b\n");
  expect(seen.names).toEqual([".git", ".gitignore", "data", "train.py"]);
  // Gone afterwards, from the disk and from git's worktree list
  expect(await Bun.file(join(seen.snap, "train.py")).exists()).toBe(false);
  expect((await git("worktree", "list")).out.trim().split("\n")).toHaveLength(
    1,
  );
});

test("without a usable checkout it runs in the work directory", async () => {
  const { dir } = await repo();
  const where = await withSnapshot(
    { projectDir: dir, workDir: dir, sha: "0".repeat(40), id: "bg-2" },
    async (snap) => snap,
  );
  expect(where).toBe(dir);
});
