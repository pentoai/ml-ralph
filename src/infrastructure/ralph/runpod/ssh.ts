/**
 * ssh and rsync to a pod. Every call goes through a `RunProc`, so tests replace
 * the network with a fake.
 */

import { dirname } from "node:path";

export interface ProcResult {
  code: number;
  stdout: string;
  stderr: string;
}

export type RunProc = (
  argv: string[],
  options?: {
    /** Sent to the process's stdin */
    input?: string;
    /** Pass stdout and stderr straight through (the command's own output) */
    inherit?: boolean;
  },
) => Promise<ProcResult>;

export const runProc: RunProc = async (argv, options = {}) => {
  try {
    const proc = Bun.spawn(argv, {
      stdin: options.input !== undefined ? "pipe" : "ignore",
      stdout: options.inherit ? "inherit" : "pipe",
      stderr: options.inherit ? "inherit" : "pipe",
    });
    if (options.input !== undefined && proc.stdin) {
      proc.stdin.write(options.input);
      await proc.stdin.end();
    }
    const read = (s: unknown) =>
      s instanceof ReadableStream
        ? new Response(s).text()
        : Promise.resolve("");
    const [stdout, stderr, code] = await Promise.all([
      read(proc.stdout),
      read(proc.stderr),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  } catch (error) {
    return {
      code: 127,
      stdout: "",
      stderr: error instanceof Error ? error.message : String(error),
    };
  }
};

export interface PodEndpoint {
  host: string;
  port: number;
  key: string;
}

/** Options shared by ssh and rsync's ssh: pods are new hosts every time, so no known_hosts */
const sshOptions = (e: PodEndpoint) => [
  "-i",
  e.key,
  "-p",
  String(e.port),
  "-o",
  "BatchMode=yes",
  "-o",
  "StrictHostKeyChecking=no",
  "-o",
  "UserKnownHostsFile=/dev/null",
  "-o",
  "LogLevel=ERROR",
  "-o",
  "ConnectTimeout=20",
  "-o",
  "ServerAliveInterval=30",
  "-o",
  "ServerAliveCountMax=6",
];

export const sshArgv = (e: PodEndpoint, command: string): string[] => [
  "ssh",
  ...sshOptions(e),
  `root@${e.host}`,
  command,
];

/** Files a pod never needs: git internals, environments, caches and the run's own records */
export const PROJECT_EXCLUDES = [
  ".git",
  ".venv",
  "venv",
  "__pycache__",
  "node_modules",
  "/.ml-ralph/evals",
  "/.ml-ralph/runs",
  "/.ml-ralph/reports",
  "/.ml-ralph/chat",
  "/.ml-ralph/verifier",
  "/.ml-ralph/budget",
  "/.ml-ralph/log.jsonl",
];

/** Copy `local` (a directory or a file) to the same absolute path on the pod */
export function rsyncUpArgv(
  e: PodEndpoint,
  local: string,
  options: { directory: boolean; excludes?: string[]; deleteExtra?: boolean },
): string[] {
  const src = options.directory ? `${local}/` : local;
  const dest = options.directory ? `${local}/` : `${dirname(local)}/`;
  return [
    "rsync",
    "-a",
    // Pod volumes are often network filesystems that refuse chown
    "--no-owner",
    "--no-group",
    ...(options.deleteExtra ? ["--delete"] : []),
    ...(options.excludes ?? []).map((x) => `--exclude=${x}`),
    "-e",
    ["ssh", ...sshOptions(e)].join(" "),
    src,
    `root@${e.host}:${dest}`,
  ];
}

/** Copy what a job wrote on the pod back into `local`, never over a newer local file */
export function rsyncDownArgv(
  e: PodEndpoint,
  local: string,
  excludes: string[],
): string[] {
  return [
    "rsync",
    "-a",
    // Pod volumes are often network filesystems that refuse chown
    "--no-owner",
    "--no-group",
    "--update",
    ...excludes.map((x) => `--exclude=${x}`),
    "-e",
    ["ssh", ...sshOptions(e)].join(" "),
    `root@${e.host}:${local}/`,
    `${local}/`,
  ];
}
