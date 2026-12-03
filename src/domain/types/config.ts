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
  max_gpu_hours?: number; // Summed gpus × runtime of `ml-ralph job start --gpus N` jobs
  max_experiments_per_iteration?: number; // `ml-ralph eval` calls per iteration

  // Single-change ablations run after a completed run (default: 5, 0 disables)
  max_ablations?: number;

  // End the run after this many iterations in a row without an `ml-ralph eval` (default: 3, 0 disables)
  max_idle_iterations?: number;

  // "docker": each iteration's claude runs in a container that mounts only the project (default: host)
  sandbox?: "docker" | "none";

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
