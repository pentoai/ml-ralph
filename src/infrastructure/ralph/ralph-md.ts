/**
 * Keep a project's RALPH.md current. It is written from the template at
 * init and the agents read it every iteration, so a project made by an older
 * ml-ralph would otherwise run new versions with old instructions (no
 * background work, no cache, an old CLI pin). The hash of the template last
 * written is kept beside it: a file that still has that hash is replaced by
 * the current template; a file someone edited is left alone with a warning.
 */

import { createHash } from "node:crypto";
import { copyFile } from "node:fs/promises";
import { join } from "node:path";
import { RALPH_MD } from "./templates.ts";

const RALPH_MD_PATH = ".ml-ralph/RALPH.md";
/** sha256 of the template text last written to RALPH.md */
const STAMP_PATH = ".ml-ralph/RALPH.md.sha256";

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** Record that RALPH.md holds `text` as written by ml-ralph (init calls this) */
export async function stampRalphMd(
  projectPath: string,
  text = RALPH_MD,
): Promise<void> {
  await Bun.write(join(projectPath, STAMP_PATH), `${sha256(text)}\n`);
}

/**
 * Bring RALPH.md up to the current template. Returns what to tell the
 * operator, or null when nothing changed. A file from before stamps existed
 * is kept as RALPH.md.bak before it is replaced, in case it was edited.
 */
export async function refreshRalphMd(
  projectPath: string,
  template = RALPH_MD,
): Promise<string | null> {
  const file = Bun.file(join(projectPath, RALPH_MD_PATH));
  if (!(await file.exists())) return null;
  const text = await file.text();
  const stamp = Bun.file(join(projectPath, STAMP_PATH));
  const stamped = (await stamp.exists()) ? (await stamp.text()).trim() : null;
  if (text === template) {
    if (stamped !== sha256(template)) await stampRalphMd(projectPath, template);
    return null;
  }
  if (stamped !== null && stamped !== sha256(text)) {
    return "RALPH.md was edited, so it was not updated to this ml-ralph's instructions; run `ml-ralph init --force` to replace it.";
  }
  let note = "RALPH.md updated to this ml-ralph's instructions.";
  if (stamped === null) {
    await copyFile(file.name as string, `${file.name}.bak`);
    note = `${note} The previous file is in ${RALPH_MD_PATH}.bak.`;
  }
  await Bun.write(file, template);
  await stampRalphMd(projectPath, template);
  return note;
}
