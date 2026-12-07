/**
 * The RunPod executor as a CommandWrapper: the eval, holdout and job code
 * spawns `ml-ralph remote-exec ... -- <command>` instead of the command, the
 * same way the docker sandbox spawns `docker run ... <command>`.
 */

import { randomBytes } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { CommandWrapper } from "../sandbox.ts";
import { readRunpodConfig } from "./config.ts";
import { doneMarker } from "./marker.ts";

const CLI_ENTRY = join(import.meta.dir, "../../../index.tsx");

export interface RemoteWrapperOptions {
  bun?: string;
  entry?: string;
  /** Runs the cleanup command synchronously (default: Bun.spawnSync) */
  spawnSync?: (argv: string[]) => void;
}

const defaultSpawnSync = (argv: string[]) => {
  try {
    Bun.spawnSync(argv, { stdout: "ignore", stderr: "ignore" });
  } catch {
    // nothing left to clean up
  }
};

/** A wrapper that runs each command on a pod of `projectPath` */
export function remoteWrapper(
  projectPath: string,
  options: RemoteWrapperOptions = {},
): CommandWrapper {
  const cli = [options.bun ?? process.execPath, options.entry ?? CLI_ENTRY];
  const spawnSync = options.spawnSync ?? defaultSpawnSync;
  return (argv, o) => {
    const token = `rx-${Date.now().toString(36)}-${randomBytes(4).toString("hex")}`;
    return {
      container: token,
      // Called after every run, and when the caller killed it: only a run that did not finish needs the kill
      remove: () => {
        const marker = doneMarker(token);
        if (existsSync(marker)) {
          rmSync(marker, { force: true });
          return;
        }
        spawnSync([
          ...cli,
          "remote-exec",
          "--kill",
          token,
          "--project",
          projectPath,
        ]);
      },
      argv: [
        ...cli,
        "remote-exec",
        "--project",
        projectPath,
        "--kind",
        o.kind,
        "--cwd",
        o.cwd ?? projectPath,
        "--token",
        token,
        ...(o.readOnlyMounts ?? []).flatMap((m) => ["--mount", m]),
        ...Object.entries(o.env ?? {}).flatMap(([k, v]) => [
          "--env",
          `${k}=${v}`,
        ]),
        "--",
        ...argv,
      ],
    };
  };
}

/** The project's RunPod wrapper when config.json selects the executor; undefined runs locally */
export async function executorWrapper(
  projectPath: string,
  options: RemoteWrapperOptions = {},
): Promise<{ ok: true; wrap?: CommandWrapper } | { ok: false; error: string }> {
  const read = await readRunpodConfig(projectPath);
  if (!read.ok) return read;
  return read.config
    ? { ok: true, wrap: remoteWrapper(projectPath, options) }
    : { ok: true };
}
