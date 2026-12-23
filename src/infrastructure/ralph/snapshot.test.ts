import { expect, test } from "bun:test";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "./git.ts";
import { linkUntracked, unlinkLinks, withSnapshot } from "./snapshot.ts";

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

/** A project that tracks `data/` and `feat/`, with untracked and ignored files inside and beside them */
async function nestedRepo() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-nest-")));
  const dir = join(root, "project");
  const write = (path: string, text: string) =>
    Bun.write(join(dir, path), text);
  await mkdir(dir);
  const git = (...args: string[]) => runGit(dir, args);
  await git("init", "-q");
  await git("config", "user.email", "t@t");
  await git("config", "user.name", "t");
  await write(".gitignore", "data/*\n!data/.gitkeep\n.ml-ralph/\n");
  await write("data/.gitkeep", "");
  await write("feat/a.txt", "a1\n");
  await write("feat/deep/b.txt", "b1\n");
  await git("add", ".");
  await git("commit", "-qm", "v1");
  const sha = (await git("rev-parse", "HEAD")).out.trim();
  await write("data/train.csv", "a,b\n");
  await write("data/raw/x.csv", "x\n");
  await write("feat/deep/cache.bin", "cache\n");
  await write("models/m.bin", "m\n");
  /** The checkout of `sha` that linkUntracked fills, and the links it reports */
  const checkout = async () => {
    const out = join(root, "checkout");
    expect((await git("worktree", "add", "--detach", out, sha)).code).toBe(0);
    const links: string[] = [];
    await linkUntracked(dir, out, (path) => links.push(path));
    return { out, links: links.sort() };
  };
  return { root, dir, git, write, sha, checkout };
}

test("links an untracked file inside a tracked directory, at the level where it is missing", async () => {
  const { dir, checkout } = await nestedRepo();
  const { out, links } = await checkout();
  // Untracked directories are one link each, at the top level (models) and below it (data/raw)
  expect(links).toEqual([
    "data/raw",
    "data/train.csv",
    "feat/deep/cache.bin",
    "models",
  ]);
  for (const path of links) {
    expect(await readlink(join(out, path))).toBe(join(dir, path));
  }
  expect(await Bun.file(join(out, "data/train.csv")).text()).toBe("a,b\n");
  expect((await lstat(join(out, "data"))).isSymbolicLink()).toBe(false);
});

test("withSnapshot shows the nested untracked files to the code it runs", async () => {
  const { dir, sha } = await nestedRepo();
  const seen = await withSnapshot(
    { projectDir: dir, workDir: dir, sha, id: "nested" },
    (snap) => Bun.file(join(snap, "data/train.csv")).text(),
  );
  expect(seen).toBe("a,b\n");
  expect(await Bun.file(join(dir, "data/train.csv")).text()).toBe("a,b\n");
});

test("never links .git, .ml-ralph or a bytecode cache, at any depth", async () => {
  const { write, checkout } = await nestedRepo();
  await write(".ml-ralph/log.jsonl", "");
  await write("feat/.ml-ralph/state.json", "{}");
  await write("feat/.git/config", "");
  await write("feat/deep/.git", "gitdir: elsewhere\n");
  await write("feat/__pycache__/a.pyc", "bytes");
  const { out, links } = await checkout();
  expect(links).toEqual([
    "data/raw",
    "data/train.csv",
    "feat/deep/cache.bin",
    "models",
  ]);
  expect((await readdir(join(out, "feat"))).sort()).toEqual(["a.txt", "deep"]);
  expect((await readdir(out)).includes(".ml-ralph")).toBe(false);
});

test("never replaces what the checkout has, nor adds files committed after it below the top level", async () => {
  const { git, write, checkout } = await nestedRepo();
  await write("feat/a.txt", "a2\n");
  await write("feat/later.txt", "later\n");
  await write("feat/new/c.txt", "c\n");
  await write("feat/only-tracked/d.txt", "d\n");
  await git("add", "feat/a.txt", "feat/later.txt", "feat/new/c.txt");
  await git("add", "feat/only-tracked");
  await git("commit", "-qm", "v2");
  await write("feat/new/untracked.bin", "u\n");
  const { out, links } = await checkout();
  expect((await lstat(join(out, "feat/a.txt"))).isSymbolicLink()).toBe(false);
  expect(await Bun.file(join(out, "feat/a.txt")).text()).toBe("a1\n");
  // A candidate `feat/` at v1 must stay what v1 was: only the untracked file joins it
  expect(links).toContain("feat/new/untracked.bin");
  expect(await readdir(join(out, "feat/new"))).toEqual(["untracked.bin"]);
  expect((await readdir(join(out, "feat"))).sort()).toEqual([
    "a.txt",
    "deep",
    "new",
  ]);
});

test("does not enter a tracked link to a directory, on either side", async () => {
  const { root, dir, git, checkout } = await nestedRepo();
  await Bun.write(join(root, "ext/big.bin"), "big\n");
  await symlink(join(root, "ext"), join(dir, "feat/ext"));
  await git("add", "feat/ext");
  await git("commit", "-qm", "tracked link");
  const { links } = await checkout();
  expect(links.filter((l) => l.startsWith("feat/ext"))).toEqual([]);
  expect(await readdir(join(root, "ext"))).toEqual(["big.bin"]);
});

test("unlinkLinks removes every link and nothing behind one", async () => {
  const { dir, checkout } = await nestedRepo();
  const { out } = await checkout();
  await unlinkLinks(out);
  expect(await readdir(join(out, "data"))).toEqual([".gitkeep"]);
  expect(await readdir(join(out, "feat/deep"))).toEqual(["b.txt"]);
  expect(await Bun.file(join(dir, "data/raw/x.csv")).text()).toBe("x\n");
  expect(await Bun.file(join(dir, "models/m.bin")).text()).toBe("m\n");
});

test("does not fill a submodule's directory with the files of another version", async () => {
  const { dir, git, write, sha } = await nestedRepo();
  await git("update-index", "--add", "--cacheinfo", `160000,${sha},feat/lib`);
  await git("commit", "-qm", "add submodule");
  await write("feat/lib/code.py", "current\n");
  const head = (await git("rev-parse", "HEAD")).out.trim();
  const names = await withSnapshot(
    { projectDir: dir, workDir: dir, sha: head, id: "sub" },
    (snap) => readdir(join(snap, "feat/lib")),
  );
  expect(names).toEqual([]);
});
