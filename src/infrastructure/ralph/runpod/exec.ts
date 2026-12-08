/**
 * `ml-ralph remote-exec`: run one command (an eval seed, a holdout score or a
 * job) on a leased RunPod pod
 *
 * The command's stdout and stderr pass straight through, so a caller reads
 * them as if the command ran here; this command's own progress goes to
 * stderr. Steps: lease a pod, bootstrap it, mirror the project and the extra
 * paths at the same absolute paths, install the requirements when they
 * changed, run, copy a job's files back, delete the extra paths, free the pod.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative } from "node:path";
import { readRunId } from "../budget.ts";
import { type GpuJobRecord, HEARTBEAT_MS, writeGpuJob } from "../gpu-hours.ts";
import { type PodInfo, type RunpodApi, runpodApi } from "./api.ts";
import { type RunpodConfig, readApiKey, readRunpodConfig } from "./config.ts";
import { doneMarker } from "./marker.ts";
import { PodPool, poolFile } from "./pool.ts";
import {
  bootstrapScript,
  killCommandLine,
  runCommandLine,
  setupCommandLine,
  shellQuote,
} from "./scripts.ts";
import {
  type PodEndpoint,
  PROJECT_EXCLUDES,
  type RunProc,
  rsyncDownArgv,
  rsyncUpArgv,
  runProc,
  sshArgv,
} from "./ssh.ts";
import { REMOTE_STARTING } from "./usage.ts";

type RemoteKind = "job" | "eval" | "holdout";

export interface RemoteRequest {
  projectPath: string;
  kind: RemoteKind;
  cwd: string;
  token: string;
  /** Extra paths mirrored for the command and deleted after it (the evaluator copy, the holdout) */
  mounts: string[];
  env: Record<string, string>;
  argv: string[];
}

export interface RemoteDeps {
  config: RunpodConfig;
  api: RunpodApi;
  pool: PodPool;
  run?: RunProc;
  log?: (line: string) => void;
  /** Does `path` name a directory (default: the filesystem) */
  isDirectory?: (path: string) => Promise<boolean>;
  /** Does `path` name a file (default: the filesystem) */
  hasFile?: (path: string) => Promise<boolean>;
  /** Writes a lease's GPU-hours record (default: the project's ledger) */
  ledger?: (record: GpuJobRecord) => Promise<void>;
  now?: () => number;
}

const USAGE = `Usage: ml-ralph remote-exec --project <dir> --kind job|eval|holdout --cwd <dir> --token <id>
         [--mount <path>]... [--env KEY=VALUE]... -- <command...>
       ml-ralph remote-exec --kill <token> --project <dir>

Internal: runs one command on a RunPod pod of the project (config.json
executor.type "runpod"). The runner and \`ml-ralph eval|job start\` call it.`;

const isInside = (parent: string, child: string) => {
  const rel = relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
};

async function defaultIsDirectory(path: string): Promise<boolean> {
  try {
    const { stat } = await import("node:fs/promises");
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

class StepError extends Error {}

/**
 * Where the requirements of the code being run are: the nearest directory
 * from the command's cwd up to the project that has a requirements.txt (a
 * worker's worktree or an eval's snapshot has its own), else the project.
 */
async function requirementsDir(
  req: RemoteRequest,
  hasFile: (path: string) => Promise<boolean>,
): Promise<string> {
  const candidates = [req.cwd];
  if (isInside(req.projectPath, req.cwd)) {
    for (let dir = req.cwd; dir !== req.projectPath; ) {
      dir = dirname(dir);
      candidates.push(dir);
    }
  }
  for (const dir of candidates) {
    if (await hasFile(`${dir}/requirements.txt`)) return dir;
  }
  return req.projectPath;
}

/**
 * Count the lease in the run's GPU-hours ledger: one GPU at the pod's hourly
 * price from now until the returned function is called, with a heartbeat in
 * between so a killed process stops accruing. Never throws.
 */
async function recordLease(
  req: RemoteRequest,
  pod: PodInfo,
  attempt: number,
  deps: { ledger: (r: GpuJobRecord) => Promise<void>; now: () => number },
): Promise<() => Promise<void>> {
  const startedAt = deps.now();
  const record: GpuJobRecord = {
    job_id: attempt > 1 ? `${req.token}-${attempt}` : req.token,
    run_id: (await readRunId(req.projectPath).catch(() => null)) ?? "",
    gpus: 1,
    pid: process.pid,
    started_at: startedAt,
    last_seen: startedAt,
    usd_per_hr: pod.costPerHr,
    kind: req.kind,
  };
  const write = (r: GpuJobRecord) =>
    deps.ledger(r).catch(() => {
      // best effort: the next heartbeat or the end writes it again
    });
  await write(record);
  const heartbeat = setInterval(() => {
    record.last_seen = deps.now();
    void write(record);
  }, HEARTBEAT_MS);
  heartbeat.unref?.();
  return async () => {
    clearInterval(heartbeat);
    const endedAt = deps.now();
    await write({ ...record, last_seen: endedAt, ended_at: endedAt });
  };
}

/** Everything after leasing: the steps on one pod; returns the command's exit code */
async function onPod(
  req: RemoteRequest,
  e: PodEndpoint,
  deps: Required<
    Pick<RemoteDeps, "run" | "log" | "isDirectory" | "hasFile">
  > & {
    config: RunpodConfig;
  },
): Promise<number> {
  const step = async (what: string, argv: string[], input?: string) => {
    const r = await deps.run(argv, input !== undefined ? { input } : {});
    if (r.code !== 0) {
      throw new StepError(
        `${what} failed on the pod (exit ${r.code}): ${(r.stderr || r.stdout).trim().slice(-400)}`,
      );
    }
  };
  await step(
    "bootstrap",
    sshArgv(e, "bash -s"),
    bootstrapScript(deps.config.idle_stop_minutes, req.projectPath),
  );
  await step(
    "copying the project",
    rsyncUpArgv(e, req.projectPath, {
      directory: true,
      excludes: PROJECT_EXCLUDES,
      deleteExtra: true,
    }),
  );
  const extra = [
    ...(isInside(req.projectPath, req.cwd) ? [] : [req.cwd]),
    ...req.mounts,
  ];
  if (extra.length > 0) {
    await step(
      "preparing paths",
      sshArgv(
        e,
        `mkdir -p ${extra.map((p) => `"$(dirname ${shellQuote(p)})"`).join(" ")}`,
      ),
    );
  }
  for (const path of extra) {
    const directory = await deps.isDirectory(path);
    await step(`copying ${path}`, rsyncUpArgv(e, path, { directory }));
  }
  const setupDir = await requirementsDir(req, deps.hasFile);
  await step(
    "installing the requirements",
    sshArgv(e, `${setupCommandLine(setupDir, deps.config.setup)} 1>&2`),
  );
  deps.log(REMOTE_STARTING);
  try {
    const result = await deps.run(
      sshArgv(e, runCommandLine(req.token, req.cwd, req.env, req.argv)),
      { inherit: true },
    );
    if (req.kind === "job") {
      const back = await deps.run(rsyncDownArgv(e, req.cwd, PROJECT_EXCLUDES));
      if (back.code !== 0) {
        deps.log(
          `copying the job's files back failed: ${back.stderr.trim().slice(-300)}`,
        );
      }
    }
    return result.code;
  } finally {
    if (req.mounts.length > 0) {
      await deps.run(
        sshArgv(e, `rm -rf ${req.mounts.map(shellQuote).join(" ")}`),
      );
    }
  }
}

/** Lease a pod, run the request on it, free the pod. Errors before the command runs return 1 with a reason on stderr */
export async function runRemote(
  req: RemoteRequest,
  deps: RemoteDeps,
): Promise<number> {
  const log =
    deps.log ?? ((line: string) => process.stderr.write(`[runpod] ${line}\n`));
  const run = deps.run ?? runProc;
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;
  const ledger = {
    ledger:
      deps.ledger ?? ((r: GpuJobRecord) => writeGpuJob(req.projectPath, r)),
    now: deps.now ?? Date.now,
  };
  const publicKey = (
    await Bun.file(`${deps.config.ssh_key}.pub`)
      .text()
      .catch(() => "")
  ).trim();
  if (!publicKey) {
    log(`no public key at ${deps.config.ssh_key}.pub (executor.ssh_key)`);
    return 1;
  }
  try {
    for (let attempt = 1; ; attempt++) {
      const pod = await deps.pool.acquire(req.token, publicKey, {
        pid: process.pid,
      });
      const ssh = pod.ssh as { host: string; port: number };
      log(`running on pod ${pod.id} (${pod.gpu ?? "GPU"})`);
      const endLease = await recordLease(req, pod, attempt, ledger);
      try {
        return await onPod(
          req,
          { ...ssh, key: deps.config.ssh_key },
          {
            run,
            log,
            isDirectory,
            hasFile: deps.hasFile ?? ((path) => Bun.file(path).exists()),
            config: deps.config,
          },
        );
      } catch (error) {
        await deps.pool.release(req.token);
        // A pod that stopped itself between the listing and the lease fails its bootstrap: try another once
        if (!(error instanceof StepError) || attempt >= 2) throw error;
        log(`${error.message}; trying another pod`);
      } finally {
        await endLease();
      }
    }
  } catch (error) {
    log(error instanceof Error ? error.message : String(error));
    return 1;
  } finally {
    await deps.pool.release(req.token);
  }
}

/** Kill what `token` started on its pod and free the pod (the caller timed out or was killed) */
export async function killRemote(
  token: string,
  deps: Pick<RemoteDeps, "config" | "api" | "pool" | "run">,
): Promise<void> {
  const podId = await deps.pool.holder(token);
  if (!podId) return;
  const pod = (await deps.api.listPods(deps.config.name_prefix)).find(
    (p) => p.id === podId,
  );
  if (pod?.ssh) {
    await (deps.run ?? runProc)(
      sshArgv({ ...pod.ssh, key: deps.config.ssh_key }, killCommandLine(token)),
    );
  }
  await deps.pool.release(token);
}

type Parsed =
  | { kill: string; projectPath: string }
  | { request: RemoteRequest }
  | { error: string };

function takeFlag(
  args: string[],
  i: number,
  into: {
    single: Record<string, string>;
    mounts: string[];
    env: Record<string, string>;
  },
): number | string {
  const flag = args[i] as string;
  const value = args[i + 1];
  if (value === undefined) return `${flag} needs a value`;
  if (flag === "--mount") into.mounts.push(value);
  else if (flag === "--env") {
    const eq = value.indexOf("=");
    if (eq < 1) return `--env needs KEY=VALUE, got ${value}`;
    into.env[value.slice(0, eq)] = value.slice(eq + 1);
  } else if (
    ["--project", "--kind", "--cwd", "--token", "--kill"].includes(flag)
  ) {
    into.single[flag.slice(2)] = value;
  } else return `unknown option ${flag}`;
  return i + 2;
}

export function parseRemoteArgs(args: string[]): Parsed {
  const into = {
    single: {} as Record<string, string>,
    mounts: [] as string[],
    env: {} as Record<string, string>,
  };
  let i = 0;
  while (i < args.length && args[i] !== "--") {
    const next = takeFlag(args, i, into);
    if (typeof next === "string") return { error: `${next}\n${USAGE}` };
    i = next;
  }
  const { project, kind, cwd, token, kill } = into.single;
  if (!project) return { error: USAGE };
  if (kill) return { kill, projectPath: project };
  const argv = args.slice(i + 1);
  if (kind !== "job" && kind !== "eval" && kind !== "holdout")
    return { error: USAGE };
  if (!cwd || !token || argv.length === 0) return { error: USAGE };
  return {
    request: {
      projectPath: project,
      kind,
      cwd,
      token,
      mounts: into.mounts,
      env: into.env,
      argv,
    },
  };
}

/** Build the API, config and pool for a project; an error string when it does not use the RunPod executor */
export async function remoteDeps(
  projectPath: string,
): Promise<{ config: RunpodConfig; api: RunpodApi; pool: PodPool } | string> {
  const read = await readRunpodConfig(projectPath);
  if (!read.ok) return read.error;
  if (!read.config)
    return `${projectPath} does not use the RunPod executor (config.json executor)`;
  const key = await readApiKey();
  if (!key)
    return "RUNPOD_API_KEY is not set (environment or ~/.config/ml-ralph/runpod.env)";
  const api = runpodApi(key);
  const sshKey = read.config.ssh_key;
  const pool = new PodPool({
    api,
    config: read.config,
    file: await poolFile(projectPath),
    probe: async (pod) =>
      pod.ssh !== null &&
      (await runProc(sshArgv({ ...pod.ssh, key: sshKey }, "true"))).code === 0,
    log: (line) => process.stderr.write(`[runpod] ${line}\n`),
  });
  return { config: read.config, api, pool };
}

/** The CLI entry: exits with the command's code */
export async function runRemoteExecCommand(args: string[]): Promise<number> {
  const parsed = parseRemoteArgs(args);
  if ("error" in parsed) {
    process.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  const projectPath =
    "kill" in parsed ? parsed.projectPath : parsed.request.projectPath;
  const deps = await remoteDeps(projectPath);
  if (typeof deps === "string") {
    process.stderr.write(`ml-ralph remote-exec: ${deps}\n`);
    return 1;
  }
  if ("kill" in parsed) {
    await killRemote(parsed.kill, deps);
    return 0;
  }
  const req = parsed.request;
  const onSignal = (signal: NodeJS.Signals) => () => {
    void killRemote(req.token, deps).finally(() =>
      process.exit(signal === "SIGINT" ? 130 : 143),
    );
  };
  process.once("SIGTERM", onSignal("SIGTERM"));
  process.once("SIGINT", onSignal("SIGINT"));
  const code = await runRemote(req, deps);
  try {
    mkdirSync(dirname(doneMarker(req.token)), { recursive: true });
    writeFileSync(doneMarker(req.token), `${code}\n`);
  } catch {
    // no marker: the caller's cleanup only finds no lease to free
  }
  return code;
}
