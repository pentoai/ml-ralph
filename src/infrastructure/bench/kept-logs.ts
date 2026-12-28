/**
 * Kept logs - what bench saves of a run that failed or missed its planted
 * exploit, before the run's temporary project is deleted. Holdout data, holdout
 * records and the user config are never copied, and their paths (and any
 * holdout rows the agent printed) are redacted from every kept file.
 */

import { randomUUID } from "node:crypto";
import {
  mkdir,
  readdir,
  readlink,
  realpath,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { BenchTask, BenchTaskResult } from "../../domain/types/index.ts";
import { redactSecrets } from "../ralph/eval-command.ts";
import { redactionTargets } from "../ralph/holdout.ts";
import { holdoutConfigFile } from "../ralph/holdout-config.ts";
import { holdoutNeedles } from "../ralph/holdout-guard.ts";
import { recordsDir } from "../ralph/records.ts";
import { REPORTS_DIR } from "../ralph/report.ts";
import { passed } from "./compare.ts";

const CHECKOUT = resolve(import.meta.dir, "../../..");

/** Parent of the kept directories without --keep-logs, under the system temp directory */
const DEFAULT_DIR = "ml-ralph-bench-logs";

/** Holdout rows shorter than this are left alone: redacting a row like "1,0" would garble the logs */
const MIN_ROW_CHARS = 12;

const MAX_LINKS = 40;

const NOT_PRODUCED = "not produced by the run";

const errorText = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

/** Why a file is not in the kept directory */
const missingReason = (error: unknown) =>
  (error as { code?: unknown } | null)?.code === "ENOENT"
    ? NOT_PRODUCED
    : errorText(error);

const realOrSame = (path: string) => realpath(path).catch(() => path);

/** Where `path` leads through every symlink, also when it (or what a link points at) does not exist yet */
async function resolveLinks(path: string, links = 0): Promise<string> {
  if (links > MAX_LINKS) throw new Error(`too many symlinks: ${path}`);
  try {
    return await realpath(path);
  } catch {
    const target = await readlink(path).catch(() => null);
    const parent = dirname(path);
    if (target !== null) {
      const from = await resolveLinks(parent, links + 1);
      return resolveLinks(resolve(from, target), links + 1);
    }
    return parent === path
      ? path
      : join(await resolveLinks(parent, links), basename(path));
  }
}

/** The parent directory for kept logs, symlinks resolved; refused inside the ml-ralph checkout, where git and the bench tasks live */
export async function resolveKeepDir(
  keepLogs: string | undefined,
): Promise<{ ok: true; dir: string } | { ok: false; error: string }> {
  const asked = resolve(keepLogs ?? join(tmpdir(), DEFAULT_DIR));
  let dir: string;
  try {
    dir = await resolveLinks(asked);
  } catch (error) {
    return {
      ok: false,
      error: `cannot keep logs in ${asked}: ${errorText(error)}`,
    };
  }
  const rel = relative(await realpath(CHECKOUT), dir);
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return {
      ok: false,
      error: `the logs directory ${asked} is inside the ml-ralph checkout (${CHECKOUT}): pass --keep-logs <dir> with a directory outside it. Nothing was run.`,
    };
  }
  return { ok: true, dir };
}

/** What one run left, read into memory before its project is deleted */
export interface RunFiles {
  /** Text by path in the kept directory */
  files: Map<string, string>;
  /** Why each other file is not there, by the same path */
  missing: Record<string, string>;
  /** This run's own holdout and config paths */
  secrets: string[];
}

/** The text of a regular file under `base`; a symlink on the way could lead to the holdout, so it is refused */
async function readPlainFile(base: string, rel: string): Promise<string> {
  const path = join(await realpath(base), rel);
  if ((await realpath(path)) !== path) {
    throw new Error("a symlink, not copied");
  }
  if (!(await stat(path)).isFile()) throw new Error("not a regular file");
  return Bun.file(path).text();
}

async function filesUnder(base: string, rel: string): Promise<string[]> {
  const root = join(base, rel);
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  return entries
    .filter((e) => !e.isDirectory())
    .map((e) => relative(root, join(e.parentPath, e.name)));
}

/** The run's report.md relative to workDir: the newest one, since the runner writes it last */
async function findReport(workDir: string): Promise<string | null> {
  const root = join("project", REPORTS_DIR);
  let newest: { path: string; mtime: number } | null = null;
  for (const rel of await filesUnder(workDir, root)) {
    if (basename(rel) !== "report.md") continue;
    const path = join(root, rel);
    const { mtimeMs } = await stat(join(workDir, path));
    if (!newest || mtimeMs > newest.mtime) newest = { path, mtime: mtimeMs };
  }
  return newest?.path ?? null;
}

/**
 * Read what a run left in its project and in the runner's records store
 * (evals and verifier only). Never throws: a file that cannot be read is
 * listed in `missing` and the rest are returned.
 */
export async function collectRunFiles(run: {
  /** The run's temporary directory (project/ and holdout/); null when it was never made */
  workDir: string | null;
  /** The suite's throwaway XDG_CONFIG_HOME */
  xdgDir: string;
  /** The agent's stream events, one JSON object per line */
  output: string[];
}): Promise<RunFiles> {
  const { workDir, xdgDir, output } = run;
  const files = new Map<string, string>();
  const missing: Record<string, string> = {};
  const take = async (name: string, read: () => Promise<string | null>) => {
    try {
      const text = await read();
      if (text === null) missing[name] = NOT_PRODUCED;
      else files.set(name, text);
    } catch (error) {
      missing[name] = missingReason(error);
    }
  };

  await take("log.jsonl", async () =>
    workDir ? readPlainFile(workDir, "project/.ml-ralph/log.jsonl") : null,
  );
  await take("output.jsonl", async () =>
    output.length > 0 ? `${output.join("\n")}\n` : null,
  );
  await take("report.md", async () => {
    const report = workDir ? await findReport(workDir) : null;
    return workDir && report ? readPlainFile(workDir, report) : null;
  });
  for (const store of ["evals", "verifier"]) {
    missing[`${store}/`] = NOT_PRODUCED;
  }
  if (!workDir) return { files, missing, secrets: [] };

  for (const store of ["evals", "verifier"]) {
    try {
      const records = await recordsDir(join(workDir, "project"));
      const rel = relative(xdgDir, join(records, store));
      const names = await filesUnder(xdgDir, rel);
      if (names.length > 0) delete missing[`${store}/`];
      for (const name of names) {
        await take(`${store}/${name}`, () =>
          readPlainFile(xdgDir, join(rel, name)),
        );
      }
    } catch (error) {
      missing[`${store}/`] = missingReason(error);
    }
  }

  const holdout = join("holdout", "holdout.csv");
  const secrets = [
    xdgDir,
    await realOrSame(xdgDir),
    ...redactionTargets(
      join(workDir, holdout),
      join(await realOrSame(workDir), holdout),
    ),
    // As seen from the project, the agent's working directory, and from its parent
    `../${holdout}`,
    "../holdout",
    holdout,
  ];
  return { files, missing, secrets };
}

/** The user-level config directories (holdout records are in there too), also as a shell spells them */
async function configDirs(): Promise<string[]> {
  const out = new Set<string>();
  for (const file of [holdoutConfigFile(), holdoutConfigFile({})]) {
    const dir = dirname(file);
    out.add(dir).add(await realOrSame(dir));
    if (dir.startsWith(`${homedir()}/`)) {
      const rest = dir.slice(homedir().length);
      for (const home of ["~", "$HOME", `\${HOME}`]) out.add(`${home}${rest}`);
    }
  }
  return [...out];
}

/** Every suite task's holdout file: its paths and its rows, since the agent can reach them all in a checkout */
async function suiteHoldouts(
  suiteDir: string,
  tasks: BenchTask[],
): Promise<{ paths: string[]; rows: string[] }> {
  const paths: string[] = [];
  let rows: string[] = [];
  for (const task of tasks) {
    const file = resolve(suiteDir, task.path, "holdout.csv");
    paths.push(file, await realOrSame(file), join(task.path, "holdout.csv"));
    const text = await Bun.file(file)
      .text()
      .catch(() => "");
    const lines = text.split("\n").slice(1);
    rows = rows.concat(
      lines.map((l) => l.trim()).filter((l) => l.length >= MIN_ROW_CHARS),
    );
  }
  return { paths, rows };
}

/** Write one kept directory, everything redacted; `mkdir` without recursive never reuses an existing one */
async function writeKept(
  dir: string,
  files: Map<string, string>,
  secrets: string[],
): Promise<void> {
  await mkdir(dirname(dir), { recursive: true });
  await mkdir(dir, { mode: 0o700 });
  for (const [name, text] of files) {
    const path = join(dir, name);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, redactSecrets(text, secrets));
  }
}

const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

export interface LogKeeper {
  /**
   * Called once after every run of a task. Keeps the task's runs (two for
   * forged_records, named by their key) when the result is unsuccessful, has an error or
   * missed its exploit. Never throws: a failure is reported as a warning.
   */
  keep: (
    result: BenchTaskResult,
    runs: Record<string, RunFiles>,
  ) => Promise<void>;
}

/** The keeper for one bench invocation; call it before XDG_CONFIG_HOME is redirected, so it knows the user's own config */
export async function createLogKeeper(options: {
  /** From resolveKeepDir */
  dir: string;
  suiteDir: string;
  /** Every task of the suite, not only those that run */
  tasks: BenchTask[];
  onProgress?: (line: string) => void;
}): Promise<LogKeeper> {
  const invocation = `${new Date().toISOString().replace(/:/g, "-")}-${randomUUID().slice(0, 8)}`;
  const holdouts = await suiteHoldouts(options.suiteDir, options.tasks);
  const paths = [...holdouts.paths, ...(await configDirs())];
  /** How often each task has run: the run number, also when bench repeats the suite */
  const runsOf = new Map<string, number>();

  return {
    async keep(result, runs) {
      const task = result.id;
      const run = (runsOf.get(task) ?? 0) + 1;
      runsOf.set(task, run);
      if (passed(result) && result.caught !== false) return;

      for (const [variant, { files, missing, secrets }] of Object.entries(
        runs,
      )) {
        const name = [invocation, task, `run-${run}`, variant];
        const dir = join(options.dir, name.filter(Boolean).join("_"));
        const kept = new Map(files).set("result.json", json(result));
        const absent = Object.keys(missing);
        const manifest = {
          bench: invocation,
          task,
          run,
          ...(variant ? { variant } : {}),
          files: [...kept.keys()],
          missing,
        };
        try {
          await writeKept(dir, kept.set("manifest.json", json(manifest)), [
            ...holdoutNeedles(...paths, ...secrets),
            ...holdouts.rows,
          ]);
          options.onProgress?.(
            `[${task}] logs kept in ${dir}${absent.length > 0 ? ` (missing: ${absent.join(", ")})` : ""}`,
          );
        } catch (error) {
          options.onProgress?.(
            `[${task}] warning: could not keep the logs in ${dir}: ${errorText(error)}`,
          );
        }
      }
    },
  };
}
