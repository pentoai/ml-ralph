/**
 * Project configuration types
 */

import type { PackageManager } from "./enums.ts";

/** Where the agent logs training curves: a local Trackio database by default, W&B when chosen */
interface TrackingConfig {
  backend: "trackio" | "wandb";
  project: string;
  entity?: string; // W&B team or user name
}

interface AgentConfig {
  autoAdvance: boolean; // Auto-start next story (default: true)
  maxIterationsPerStory?: number; // Safety limit
  enableTeams?: boolean; // Enable parallel experiments via agent teams (default: true)
}

interface VerifierConfig {
  model?: string; // Model for the verifier session (default: the claude CLI default)
  recent_events?: number; // Log events included in the verifier prompt (default: 50)
}

/** See src/infrastructure/ralph/runpod/config.ts for the defaults */
interface RunpodExecutorConfig {
  type: "runpod";
  max_pods?: number; // Pods at once, each running one command (default: 2)
  gpu_types?: string[]; // RunPod GPU type ids, tried in order
  cloud?: "ALL" | "SECURE" | "COMMUNITY";
  image?: string;
  idle_stop_minutes?: number; // A pod with no command for this long stops itself (default: 10)
  ssh_key?: string; // Private key; its .pub goes on each pod (default: ~/.ssh/id_ed25519)
  container_disk_gb?: number;
  volume_gb?: number;
  min_vcpus?: number;
  min_memory_gb?: number;
  setup?: string; // Run on the pod when requirements.txt changes (default: pip install -r requirements.txt)
  name_prefix?: string;
}

interface RuntimeConfig {
  packageManager: PackageManager;
  pythonVersion?: string;
}

export interface ProjectConfig {
  // Identity
  name: string;
  createdAt: string; // ISO timestamp

  // Experiment tracking (training curves)
  tracking: TrackingConfig;

  // Agent behavior
  agent: AgentConfig;

  // Independent verifier (read-only claude -p session)
  verifier?: VerifierConfig;

  // Log events inlined into each iteration's prompt next to conclusions.md (default: 30)
  recent_events?: number;

  // `job start` critiques jobs estimated above this many minutes (unset: never)
  critique_threshold_minutes?: number;

  // Run budget caps; each is optional and an unset cap is not enforced
  max_wall_clock_minutes?: number; // Minutes of wall-clock time for a run
  max_usd?: number; // Summed total_cost_usd of the claude result events
  max_gpu_hours?: number; // Summed gpus × runtime of `ml-ralph job start --gpus N` jobs and of RunPod leases
  max_experiments_per_iteration?: number; // `ml-ralph eval` calls per iteration

  // Single-change ablations run after a completed run (default: 5, 0 disables)
  max_ablations?: number;

  // End the run after this many iterations in a row without an `ml-ralph eval` or background task (default: 3, 0 disables)
  max_idle_iterations?: number;

  // Wake a worker whose background tasks have run this long since its last iteration (default: 120, 0 never)
  wake_check_minutes?: number;

  // "docker": each iteration's claude runs in a container that mounts only the project (default: host)
  sandbox?: "docker" | "none";

  // Where evals, holdout scores and jobs run: here (default), or on RunPod pods leased one command at a time
  executor?: { type: "local" } | RunpodExecutorConfig;

  // Tooling
  runtime: RuntimeConfig;
}

/**
 * Create default project config
 */
export function createDefaultConfig(name: string): ProjectConfig {
  return {
    name,
    createdAt: new Date().toISOString(),
    tracking: {
      backend: "trackio",
      project: name,
    },
    agent: {
      autoAdvance: true,
      enableTeams: true,
    },
    runtime: {
      packageManager: "uv",
    },
  };
}
