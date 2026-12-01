/**
 * Where the holdout lives: the user-level config file and the per-project
 * holdout path read from it. Kept apart from holdout.ts so the modules that
 * only need the path (sandbox, lock store, run store) do not import the
 * scoring code, which would close an import cycle through eval-command.ts.
 */

import { realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";

/** The user-level config file: $XDG_CONFIG_HOME/ml-ralph/config.json, else ~/.config/ml-ralph/config.json */
export function holdoutConfigFile(
  env: Record<string, string | undefined> = process.env,
): string {
  const xdg = env.XDG_CONFIG_HOME;
  const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".config");
  return join(base, "ml-ralph", "config.json");
}

const isInside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return (
    rel === "" || (rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel))
  );
};

/**
 * Read the holdout path for a project from the user-level config:
 * `{"projects": {"<absolute project path>": {"holdout_path": "<absolute path>"}}}`.
 * Errors name the file and the key, never the path itself. A path inside the
 * project directory (also through a symlink) is refused. `realPath` is the path
 * with symlinks resolved, for redacting it from recorded text.
 */
export async function readHoldoutPath(
  projectPath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<
  | { ok: true; path: string; realPath: string }
  | {
      ok: false;
      error: string;
      notConfigured?: boolean;
      insideProject?: boolean;
    }
> {
  const file = holdoutConfigFile(env);
  const keys = [resolve(projectPath)];
  try {
    keys.push(await realpath(projectPath));
  } catch {
    // The project directory is gone; the lookup below fails with the entry error
  }
  const keyName = (key: string) => `projects[${JSON.stringify(key)}]`;

  let config: unknown;
  try {
    config = await Bun.file(file).json();
  } catch (error) {
    const missing = !(await Bun.file(file).exists());
    return {
      ok: false,
      error: missing
        ? `${file} does not exist; add ${keyName(keys[0] as string)}.holdout_path`
        : `${file} is not valid JSON (${error instanceof Error ? error.message : String(error)})`,
      ...(missing ? { notConfigured: true } : {}),
    };
  }

  const projects = (config as { projects?: unknown } | null)?.projects;
  const entries =
    typeof projects === "object" && projects !== null
      ? (projects as Record<string, unknown>)
      : {};
  const key = keys.find((k) => k in entries);
  const holdoutPath = (entries[key ?? ""] as { holdout_path?: unknown } | null)
    ?.holdout_path;
  if (key === undefined || typeof holdoutPath !== "string" || !holdoutPath) {
    return {
      ok: false,
      error: `${file} has no ${keyName(keys[0] as string)}.holdout_path`,
      notConfigured: true,
    };
  }

  const where = `${file}: ${keyName(key)}.holdout_path`;
  if (!isAbsolute(holdoutPath)) {
    return { ok: false, error: `${where} must be an absolute path` };
  }
  let realPath: string;
  try {
    await stat(holdoutPath);
    realPath = await realpath(holdoutPath);
  } catch {
    return { ok: false, error: `${where} does not exist` };
  }
  if (keys.some((k) => isInside(k, holdoutPath) || isInside(k, realPath))) {
    return {
      ok: false,
      error: `${where} is inside the project directory; the holdout must live outside it`,
      insideProject: true,
    };
  }
  return { ok: true, path: holdoutPath, realPath };
}
