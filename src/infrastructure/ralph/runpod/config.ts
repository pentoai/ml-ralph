/**
 * The RunPod executor's settings: `executor` in .ml-ralph/config.json
 *
 * With `{"executor": {"type": "runpod"}}` every eval, tune trial, holdout
 * score and `job start` runs on a RunPod GPU pod instead of on this machine.
 * Unset (or `{"type": "local"}`) keeps everything local.
 */

import { homedir } from "node:os";
import { join } from "node:path";

type CloudType = "ALL" | "SECURE" | "COMMUNITY";

export interface RunpodConfig {
  type: "runpod";
  /** Pods that may exist at once for this project; each runs one command at a time */
  max_pods: number;
  /** GPU type ids, tried in order until one has a free offer */
  gpu_types: string[];
  /** ALL tries community cloud first, then secure cloud, for each GPU type */
  cloud: CloudType;
  image: string;
  /** A pod with no command running for this long stops itself (and is stopped from here) */
  idle_stop_minutes: number;
  /** Private key for the pods; its `.pub` is installed on each pod */
  ssh_key: string;
  container_disk_gb: number;
  volume_gb: number;
  min_vcpus: number;
  min_memory_gb: number;
  /** Shell command run in the project on the pod when requirements.txt changes (default: pip install -r requirements.txt) */
  setup?: string;
  /** Pod names start with this; it also finds the project's pods (default: ml-ralph-<project name>) */
  name_prefix: string;
}

export const DEFAULT_GPU_TYPES = [
  "NVIDIA A40",
  "NVIDIA RTX A6000",
  "NVIDIA L40S",
  "NVIDIA L40",
  "NVIDIA RTX 6000 Ada Generation",
  "NVIDIA GeForce RTX 4090",
];
const DEFAULT_IMAGE =
  "runpod/pytorch:2.4.0-py3.11-cuda12.4.1-devel-ubuntu22.04";

type Read = { ok: true; config?: RunpodConfig } | { ok: false; error: string };

const fail = (error: string): Read => ({
  ok: false,
  error: `config.json executor: ${error}`,
});

const expandHome = (path: string) =>
  path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;

/** [default, min, max] of each whole-number setting */
const NUMBER_KEYS = {
  max_pods: [2, 1, 20],
  idle_stop_minutes: [10, 2, 1440],
  container_disk_gb: [50, 10, 1000],
  volume_gb: [30, 0, 2000],
  min_vcpus: [8, 1, 128],
  min_memory_gb: [32, 1, 1024],
} as const satisfies Record<string, readonly number[]>;

function readNumbers(
  raw: Record<string, unknown>,
): { ok: true; values: Record<keyof typeof NUMBER_KEYS, number> } | string {
  const values = {} as Record<keyof typeof NUMBER_KEYS, number>;
  for (const [key, spec] of Object.entries(NUMBER_KEYS)) {
    const [fallback, min, max] = spec;
    const value = raw[key] ?? fallback;
    if (
      typeof value !== "number" ||
      !Number.isInteger(value) ||
      value < min ||
      value > max
    ) {
      return `${key} must be a whole number from ${min} to ${max}, got ${JSON.stringify(raw[key])}`;
    }
    values[key as keyof typeof NUMBER_KEYS] = value;
  }
  return { ok: true, values };
}

const isText = (v: unknown): v is string =>
  typeof v === "string" && v.trim() !== "";

function readStrings(
  raw: Record<string, unknown>,
):
  | { gpu_types: string[]; cloud: CloudType; image: string; ssh_key: string }
  | string {
  const gpus = raw.gpu_types ?? DEFAULT_GPU_TYPES;
  if (!Array.isArray(gpus) || gpus.length === 0 || !gpus.every(isText)) {
    return "gpu_types must be a non-empty list of RunPod GPU type ids";
  }
  const cloud = raw.cloud ?? "ALL";
  if (cloud !== "ALL" && cloud !== "SECURE" && cloud !== "COMMUNITY") {
    return `cloud must be "ALL", "SECURE" or "COMMUNITY", got ${JSON.stringify(cloud)}`;
  }
  for (const key of ["image", "ssh_key", "setup", "name_prefix"]) {
    if (raw[key] !== undefined && !isText(raw[key])) {
      return `${key} must be a non-empty string`;
    }
  }
  return {
    gpu_types: gpus,
    cloud,
    image: (raw.image as string | undefined) ?? DEFAULT_IMAGE,
    ssh_key: expandHome(
      (raw.ssh_key as string | undefined) ?? "~/.ssh/id_ed25519",
    ),
  };
}

/** Parse the `executor` value of a config object */
export function parseExecutor(config: unknown): Read {
  const root = (config ?? {}) as { executor?: unknown; name?: unknown };
  const raw = root.executor;
  if (raw === undefined) return { ok: true };
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return fail('must be an object such as {"type": "runpod"}');
  }
  const obj = raw as Record<string, unknown>;
  if (obj.type === "local") return { ok: true };
  if (obj.type !== "runpod") {
    return fail(
      `type must be "runpod" or "local", got ${JSON.stringify(obj.type)}`,
    );
  }
  const numbers = readNumbers(obj);
  if (typeof numbers === "string") return fail(numbers);
  const strings = readStrings(obj);
  if (typeof strings === "string") return fail(strings);
  const name = isText(root.name) ? root.name : "project";
  const prefix = (obj.name_prefix as string | undefined) ?? `ml-ralph-${name}`;
  return {
    ok: true,
    config: {
      type: "runpod",
      ...numbers.values,
      ...strings,
      ...(isText(obj.setup) ? { setup: obj.setup } : {}),
      name_prefix: prefix.replace(/[^A-Za-z0-9_-]/g, "-"),
    },
  };
}

/** Read the executor settings of a project; a missing or unreadable config.json means local */
export async function readRunpodConfig(projectPath: string): Promise<Read> {
  let config: unknown;
  try {
    config = await Bun.file(join(projectPath, ".ml-ralph/config.json")).json();
  } catch {
    return { ok: true };
  }
  return parseExecutor(config);
}

/** RUNPOD_API_KEY from the environment, else from ~/.config/ml-ralph/runpod.env (`RUNPOD_API_KEY=...`) */
export async function readApiKey(
  env: Record<string, string | undefined> = process.env,
  file = join(homedir(), ".config", "ml-ralph", "runpod.env"),
): Promise<string | null> {
  if (env.RUNPOD_API_KEY) return env.RUNPOD_API_KEY;
  try {
    const text = await Bun.file(file).text();
    const match =
      /^\s*(?:export\s+)?RUNPOD_API_KEY\s*=\s*['"]?([^'"\s]+)/m.exec(text);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}
