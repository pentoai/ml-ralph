/**
 * Pod usage: the line `ml-ralph-run` prints on stderr after each command,
 * parsed back into numbers and a sentence an agent can act on
 */

import { POD_USAGE_PREFIX } from "./scripts.ts";

/**
 * What remote-exec prints on stderr once a pod is leased and set up, right
 * before the command starts: the time spent waiting for a pod is not the
 * command's, so an eval's per-seed timeout starts again here
 */
export const REMOTE_STARTING = "the command is starting";
export const REMOTE_START_LINE = `[runpod] ${REMOTE_STARTING}`;

export interface PodUsage {
  wall_s: number;
  gpu_util_mean: number;
  gpu_util_max: number;
  gpu_mem_peak_mib: number;
  gpu_mem_total_mib: number;
  cpu_load_mean: number;
  vcpus: number;
}

const KEYS: (keyof PodUsage)[] = [
  "wall_s",
  "gpu_util_mean",
  "gpu_util_max",
  "gpu_mem_peak_mib",
  "gpu_mem_total_mib",
  "cpu_load_mean",
  "vcpus",
];

function parseLine(line: string): PodUsage | null {
  try {
    const raw = JSON.parse(line.slice(POD_USAGE_PREFIX.length)) as Record<
      string,
      unknown
    >;
    const usage = {} as PodUsage;
    for (const key of KEYS) {
      const v = raw[key];
      if (typeof v !== "number" || !Number.isFinite(v)) return null;
      usage[key] = v;
    }
    return usage;
  } catch {
    return null;
  }
}

/** The usage lines in `text`, and the text without them */
export function splitPodUsage(text: string): {
  text: string;
  usage: PodUsage[];
} {
  const usage: PodUsage[] = [];
  const kept = text.split("\n").filter((line) => {
    if (!line.startsWith(POD_USAGE_PREFIX)) return true;
    const parsed = parseLine(line);
    if (parsed) usage.push(parsed);
    return !parsed;
  });
  return { text: kept.join("\n"), usage };
}

const gb = (mib: number) => (mib / 1024).toFixed(1);

/** "12.5 min on the pod; GPU busy 23% on average (max 98%), GPU memory peak 6.1 of 48.0 GB; CPUs busy 7.5 of 16" */
export function describePodUsage(u: PodUsage): string {
  const gpu =
    u.gpu_mem_total_mib > 0
      ? `GPU busy ${Math.round(u.gpu_util_mean)}% on average (max ${u.gpu_util_max}%), GPU memory peak ${gb(u.gpu_mem_peak_mib)} of ${gb(u.gpu_mem_total_mib)} GB`
      : "no GPU reading";
  return `${(u.wall_s / 60).toFixed(1)} min on the pod; ${gpu}; CPUs busy ${u.cpu_load_mean.toFixed(1)} of ${u.vcpus}`;
}
