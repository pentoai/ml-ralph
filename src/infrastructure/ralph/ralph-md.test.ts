import { expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { refreshRalphMd, stampRalphMd } from "./ralph-md.ts";

async function project(ralph?: string) {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-md-"));
  await mkdir(join(dir, ".ml-ralph"));
  if (ralph !== undefined)
    await Bun.write(join(dir, ".ml-ralph/RALPH.md"), ralph);
  return dir;
}
const read = (dir: string, name = "RALPH.md") =>
  Bun.file(join(dir, ".ml-ralph", name)).text();

test("an unedited RALPH.md from an older template is replaced by the current one", async () => {
  const dir = await project("old template");
  await stampRalphMd(dir, "old template");
  expect(await refreshRalphMd(dir, "new template")).toBe(
    "RALPH.md updated to this ml-ralph's instructions.",
  );
  expect(await read(dir)).toBe("new template");
  // Current now: nothing more to do
  expect(await refreshRalphMd(dir, "new template")).toBeNull();
});

test("an edited RALPH.md is left alone, with a warning", async () => {
  const dir = await project("old template, edited");
  await stampRalphMd(dir, "old template");
  expect(await refreshRalphMd(dir, "new template")).toContain("was edited");
  expect(await read(dir)).toBe("old template, edited");
});

test("a RALPH.md from before stamps is kept as RALPH.md.bak and replaced", async () => {
  const dir = await project("legacy");
  expect(await refreshRalphMd(dir, "new template")).toContain(
    "The previous file is in .ml-ralph/RALPH.md.bak.",
  );
  expect(await read(dir)).toBe("new template");
  expect(await read(dir, "RALPH.md.bak")).toBe("legacy");
  // A current file without a stamp gets one; no file, nothing to do
  const current = await project("new template");
  expect(await refreshRalphMd(current, "new template")).toBeNull();
  expect(await refreshRalphMd(current, "newer")).toBe(
    "RALPH.md updated to this ml-ralph's instructions.",
  );
  expect(await refreshRalphMd(await project(), "x")).toBeNull();
});
