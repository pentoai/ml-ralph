/**
 * The agent's `ml-ralph` - the runner's own CLI, first on the agent's PATH
 *
 * RALPH.md tells the agent to run `ml-ralph log|eval|job|tune`. In host mode
 * the runner puts a directory first on the agent's PATH holding an `ml-ralph`
 * script that runs this same installation, so the agent's commands always
 * match the runner, with no global install and no npm download. A `bunx`
 * script beside it sends `bunx @pentoai/ml-ralph@<any version> ...` (what
 * RALPH.md said up to 0.4.42, still in projects set up then) to the same CLI
 * and passes anything else to `bun x`. The docker sandbox has its own shims.
 */

import { rmSync } from "node:fs";
import { chmod, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/** This installation's own CLI */
export const CLI_ENTRY = join(import.meta.dir, "../../index.tsx");

const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Write the `ml-ralph` and `bunx` scripts into a new directory, removed when the process exits */
export async function createAgentBin(
  bun = process.execPath,
  entry = CLI_ENTRY,
): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ml-ralph-bin-"));
  process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
  const cli = `${quote(bun)} ${quote(entry)}`;
  const scripts = {
    "ml-ralph": `#!/bin/sh\nexec ${cli} "$@"\n`,
    bunx: [
      "#!/bin/sh",
      'case "$1" in',
      `  @pentoai/ml-ralph|@pentoai/ml-ralph@*) shift; exec ${cli} "$@" ;;`,
      "esac",
      `exec ${quote(bun)} x "$@"`,
      "",
    ].join("\n"),
  };
  for (const [name, body] of Object.entries(scripts)) {
    await writeFile(join(dir, name), body);
    await chmod(join(dir, name), 0o755);
  }
  return dir;
}

let shared: Promise<string> | null = null;

/** The directory for this process's agents, written on first use */
export const agentBinDir = (): Promise<string> => (shared ??= createAgentBin());

/** `path` with `dir` in front */
export const pathWithBin = (dir: string, path: string | undefined): string =>
  path ? `${dir}${delimiter}${path}` : dir;
