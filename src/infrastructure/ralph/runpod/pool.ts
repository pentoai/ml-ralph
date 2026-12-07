/**
 * The project's pods, leased one command at a time
 *
 * RunPod is the record of which pods exist (found by name prefix); a file in
 * the user-level store records which pod each running command holds and when
 * each pod last finished a command. A lease whose process is gone is free
 * again, so a killed command never keeps a pod busy.
 */

import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { holdoutConfigFile } from "../holdout-config.ts";
import { projectKey } from "../lock-store.ts";
import type { PodInfo, RunpodApi } from "./api.ts";
import type { RunpodConfig } from "./config.ts";

interface LeaseRecord {
  token: string;
  pid: number;
  since: string;
}

interface PoolState {
  /** Pod id (or `creating:<token>` while a pod is being deployed) -> the command holding it */
  leases: Record<string, LeaseRecord>;
  /** Pod id -> when it last became free (ISO) */
  freed: Record<string, string>;
}

export interface PoolDeps {
  api: RunpodApi;
  config: RunpodConfig;
  /** The pool file (default: ~/.config/ml-ralph/runpod/<project key>.json) */
  file: string;
  isAlive?: (pid: number) => boolean;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** Progress lines (stderr) */
  log?: (line: string) => void;
  /** Can we log in to this pod now (default: assume yes). Right after a start RunPod can still report the old port */
  probe?: (pod: PodInfo) => Promise<boolean>;
}

const CREATING = "creating:";
const LOCK_STALE_MS = 120_000;
const RETRY_MS = 15_000;
const SSH_WAIT_MS = 15 * 60_000;

export async function poolFile(
  projectPath: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  return join(
    dirname(holdoutConfigFile(env)),
    "runpod",
    `${await projectKey(projectPath)}.json`,
  );
}

/** A process exists (EPERM: it exists but belongs to another user) */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function readState(file: string): Promise<PoolState> {
  try {
    const data = JSON.parse(await readFile(file, "utf8")) as Partial<PoolState>;
    return { leases: data.leases ?? {}, freed: data.freed ?? {} };
  } catch {
    return { leases: {}, freed: {} };
  }
}

async function writeState(file: string, state: PoolState): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`);
  await rename(tmp, file);
}

/** Run `change` on the state under a lock directory; a lock older than two minutes is a crashed holder's */
async function withState<T>(
  file: string,
  change: (state: PoolState) => Promise<T> | T,
  sleep: (ms: number) => Promise<void>,
): Promise<T> {
  const lock = `${file}.lock`;
  await mkdir(dirname(file), { recursive: true });
  while (true) {
    try {
      await mkdir(lock);
      break;
    } catch {
      const age = await stat(lock)
        .then((s) => Date.now() - s.mtimeMs)
        .catch(() => 0);
      if (age > LOCK_STALE_MS) await rm(lock, { recursive: true, force: true });
      else await sleep(50);
    }
  }
  try {
    const state = await readState(file);
    const result = await change(state);
    await writeState(file, state);
    return result;
  } finally {
    await rm(lock, { recursive: true, force: true });
  }
}

export type Claim =
  | { action: "ready" | "resume"; pod: PodInfo }
  | { action: "create" };

export class PodPool {
  private readonly isAlive: (pid: number) => boolean;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (line: string) => void;
  private readonly probe: (pod: PodInfo) => Promise<boolean>;

  constructor(private readonly deps: PoolDeps) {
    this.isAlive = deps.isAlive ?? isPidAlive;
    this.now = deps.now ?? Date.now;
    this.sleep = deps.sleep ?? realSleep;
    this.probe = deps.probe ?? (async () => true);
    this.log =
      deps.log ??
      (() => {
        // no progress output
      });
  }

  private prune(state: PoolState): void {
    for (const [id, lease] of Object.entries(state.leases)) {
      if (!this.isAlive(lease.pid)) {
        delete state.leases[id];
        if (!id.startsWith(CREATING))
          state.freed[id] = new Date(this.now()).toISOString();
      }
    }
  }

  private lease(state: PoolState, id: string, token: string, pid: number) {
    state.leases[id] = {
      token,
      pid,
      since: new Date(this.now()).toISOString(),
    };
  }

  /** Under the lock: take a free running pod, else a stopped one, else a slot to deploy one; null when the pool is full */
  private claim(token: string, pid: number): Promise<Claim | null> {
    return withState(
      this.deps.file,
      async (state) => {
        this.prune(state);
        const pods = await this.deps.api.listPods(this.deps.config.name_prefix);
        const free = pods.filter((p) => !state.leases[p.id]);
        const pick =
          free.find((p) => p.status === "RUNNING") ??
          free.find((p) => p.status === "EXITED");
        if (pick) {
          this.lease(state, pick.id, token, pid);
          return {
            action: pick.status === "RUNNING" ? "ready" : "resume",
            pod: pick,
          } as Claim;
        }
        const creating = Object.keys(state.leases).filter((k) =>
          k.startsWith(CREATING),
        ).length;
        if (pods.length + creating >= this.deps.config.max_pods) return null;
        this.lease(state, `${CREATING}${token}`, token, pid);
        return { action: "create" } as Claim;
      },
      this.sleep,
    );
  }

  /** Move a lease to another key (a deployed pod's id, or back to a creating slot) */
  private relabel(token: string, to: string, pid: number): Promise<void> {
    return withState(
      this.deps.file,
      (state) => {
        for (const [id, lease] of Object.entries(state.leases)) {
          if (lease.token === token) delete state.leases[id];
        }
        this.lease(state, to, token, pid);
      },
      this.sleep,
    );
  }

  /**
   * Lease a pod for one command and return it with its SSH endpoint: a free
   * running pod, a stopped one started again, or a new one. Waits while every
   * pod is busy, up to `waitMs`.
   */
  async acquire(
    token: string,
    publicKey: string,
    options: { pid?: number; waitMs?: number } = {},
  ): Promise<PodInfo> {
    const pid = options.pid ?? process.pid;
    const deadline = this.now() + (options.waitMs ?? 6 * 3600_000);
    let said = false;
    while (true) {
      const claim = await this.claim(token, pid);
      if (claim) return this.prepare(claim, token, publicKey, pid);
      if (this.now() > deadline) {
        throw new Error(
          `all ${this.deps.config.max_pods} pods stayed busy; no pod was free in time`,
        );
      }
      if (!said) {
        this.log(
          `all ${this.deps.config.max_pods} pods are busy; waiting for one to free up`,
        );
        said = true;
      }
      await this.sleep(RETRY_MS);
    }
  }

  private async prepare(
    claim: Claim,
    token: string,
    publicKey: string,
    pid: number,
  ): Promise<PodInfo> {
    try {
      if (claim.action === "ready") return await this.waitForSsh(claim.pod.id);
      if (claim.action === "resume") {
        this.log(`starting stopped pod ${claim.pod.id}`);
        if (await this.deps.api.resumePod(claim.pod.id)) {
          return await this.waitForSsh(claim.pod.id);
        }
        // Its machine has no free GPU now: replace the pod with a new one
        this.log(
          `pod ${claim.pod.id} cannot start (no free GPU on its machine); replacing it`,
        );
        await this.relabel(token, `${CREATING}${token}`, pid);
        await this.deps.api.terminatePod(claim.pod.id);
      }
      return await this.create(token, publicKey, pid);
    } catch (error) {
      await this.release(token);
      throw error;
    }
  }

  private async create(
    token: string,
    publicKey: string,
    pid: number,
  ): Promise<PodInfo> {
    const name = `${this.deps.config.name_prefix}-${token.slice(-6)}`;
    for (let attempt = 0; ; attempt++) {
      const pod = await this.deps.api.createPod(
        this.deps.config,
        name,
        publicKey,
      );
      if (pod) {
        this.log(
          `deployed pod ${pod.id} (${pod.gpu ?? "GPU"}, $${pod.costPerHr}/h)`,
        );
        await this.relabel(token, pod.id, pid);
        return await this.waitForSsh(pod.id);
      }
      if (attempt >= 7) {
        throw new Error(
          `no RunPod offer was free for ${this.deps.config.gpu_types.join(", ")}`,
        );
      }
      this.log("no GPU offer free right now; trying again in a minute");
      await this.sleep(60_000);
    }
  }

  private async waitForSsh(id: string): Promise<PodInfo> {
    const deadline = this.now() + SSH_WAIT_MS;
    while (true) {
      const pod = (
        await this.deps.api.listPods(this.deps.config.name_prefix)
      ).find((p) => p.id === id);
      if (pod?.ssh && pod.status === "RUNNING" && (await this.probe(pod))) {
        return pod;
      }
      if (this.now() > deadline) {
        throw new Error(`pod ${id} had no SSH endpoint after 15 minutes`);
      }
      await this.sleep(10_000);
    }
  }

  /** Free the pod `token` holds; it stays up for the next command until it idles out */
  release(token: string): Promise<string | null> {
    return withState(
      this.deps.file,
      (state) => {
        let pod: string | null = null;
        for (const [id, lease] of Object.entries(state.leases)) {
          if (lease.token !== token) continue;
          delete state.leases[id];
          if (!id.startsWith(CREATING)) {
            pod = id;
            state.freed[id] = new Date(this.now()).toISOString();
          }
        }
        return pod;
      },
      this.sleep,
    );
  }

  /** The pod a token holds, if any */
  async holder(token: string): Promise<string | null> {
    const state = await readState(this.deps.file);
    const entry = Object.entries(state.leases).find(
      ([id, l]) => l.token === token && !id.startsWith(CREATING),
    );
    return entry ? entry[0] : null;
  }

  /**
   * Stop running pods that hold no lease: all of them, or only those free for
   * longer than idle_stop_minutes. Returns the ids stopped.
   */
  reap(options: { all?: boolean } = {}): Promise<string[]> {
    return withState(
      this.deps.file,
      async (state) => {
        this.prune(state);
        const pods = await this.deps.api.listPods(this.deps.config.name_prefix);
        const idleMs = this.deps.config.idle_stop_minutes * 60_000;
        const stopped: string[] = [];
        for (const pod of pods) {
          if (pod.status !== "RUNNING" || state.leases[pod.id]) continue;
          // A pod this pool never saw free starts its idle time now
          state.freed[pod.id] ??= new Date(this.now()).toISOString();
          const idle = this.now() - Date.parse(state.freed[pod.id] as string);
          if (!options.all && idle < idleMs) continue;
          await this.deps.api.stopPod(pod.id);
          stopped.push(pod.id);
        }
        return stopped;
      },
      this.sleep,
    );
  }

  /** Every pod of the project with what holds it */
  async describe(): Promise<
    (PodInfo & { lease: LeaseRecord | null; freedAt: string | null })[]
  > {
    const state = await readState(this.deps.file);
    const pods = await this.deps.api.listPods(this.deps.config.name_prefix);
    return pods.map((p) => {
      const lease = state.leases[p.id];
      return {
        ...p,
        lease: lease && this.isAlive(lease.pid) ? lease : null,
        freedAt: state.freed[p.id] ?? null,
      };
    });
  }
}
