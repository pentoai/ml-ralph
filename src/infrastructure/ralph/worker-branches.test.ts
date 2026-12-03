/**
 * Where a worker's branch starts: a new run merges the incumbent into HEAD,
 * a continued run picks its branch up again (real git, throwaway repositories)
 */

import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BEST_TAG, runGit } from "./git.ts";
import { createWorktree, removeWorktrees } from "./workers.ts";

let dir: string;
const git = async (cwd: string, ...args: string[]) => {
  const r = await runGit(cwd, [
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "-c",
    "commit.gpgsign=false",
    ...args,
  ]);
  expect(r.code).toBe(0);
  return r.out.trim();
};
const commit = async (file: string, text: string, message: string) => {
  await writeFile(join(dir, file), text);
  await git(dir, "add", file);
  await git(dir, "commit", "-q", "-m", message);
};

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-branches-")));
  await git(dir, "init", "-q", "-b", "main");
  await mkdir(join(dir, ".ml-ralph"), { recursive: true });
  await writeFile(join(dir, ".ml-ralph/RALPH.md"), "# ralph\n");
  await writeFile(join(dir, ".gitignore"), ".ml-ralph/\n");
  await commit("train.py", "v1\n", "v1");
});

afterEach(() => rm(dir, { recursive: true, force: true }));

/** An incumbent on a side branch (a worker's, from an earlier run), tagged ralph/best */
async function incumbentOnSideBranch(file: string, text: string) {
  await git(dir, "checkout", "-q", "-b", "ralph/old-worker-1");
  await commit(file, text, "the incumbent");
  await git(dir, "tag", BEST_TAG);
  await git(dir, "checkout", "-q", "main");
}

test("a new branch merges the incumbent of an earlier run into HEAD", async () => {
  await incumbentOnSideBranch("cand.py", "best\n");
  await commit("notes.md", "operator\n", "operator commit after the run");
  const wt = await createWorktree(dir, 1, { runId: "run2", conclusions: "" });
  expect(wt.note).toBeUndefined();
  expect(await readFile(join(wt.dir, "cand.py"), "utf8")).toBe("best\n");
  expect(await readFile(join(wt.dir, "notes.md"), "utf8")).toBe("operator\n");
  await git(wt.dir, "merge-base", "--is-ancestor", BEST_TAG, "HEAD");
});

test("no merge when HEAD already has the incumbent, or there is none", async () => {
  const head = await git(dir, "rev-parse", "HEAD");
  const none = await createWorktree(dir, 1, { runId: "run1", conclusions: "" });
  expect(await git(none.dir, "rev-parse", "HEAD")).toBe(head);
  await removeWorktrees(dir, [none]);
  await git(dir, "tag", BEST_TAG);
  const inHead = await createWorktree(dir, 2, {
    runId: "run1",
    conclusions: "",
  });
  expect(await git(inHead.dir, "rev-parse", "HEAD")).toBe(head);
});

test("a conflicting incumbent is not merged: the branch starts at HEAD and says why", async () => {
  await incumbentOnSideBranch("train.py", "incumbent\n");
  await commit("train.py", "operator\n", "conflicting edit");
  const wt = await createWorktree(dir, 1, { runId: "run2", conclusions: "" });
  expect(wt.note).toContain("could not merge the incumbent");
  expect(await readFile(join(wt.dir, "train.py"), "utf8")).toBe("operator\n");
  expect(
    await git(wt.dir, "status", "--porcelain", "--untracked-files=no"),
  ).toBe("");
});

test("a continued run (same run id) picks its worker branch up again", async () => {
  const first = await createWorktree(dir, 1, {
    runId: "run1",
    conclusions: "",
  });
  await writeFile(join(first.dir, "work.py"), "progress\n");
  await git(first.dir, "add", "work.py");
  await git(first.dir, "commit", "-q", "-m", "worker progress");
  const tip = await git(first.dir, "rev-parse", "HEAD");
  await removeWorktrees(dir, [first]);
  const again = await createWorktree(dir, 1, {
    runId: "run1",
    conclusions: "",
  });
  expect(again.branch).toBe(first.branch);
  expect(await git(again.dir, "rev-parse", "HEAD")).toBe(tip);
});
