/**
 * The background run - RalphRunner without a UI
 *
 * `ml-ralph start` spawns this as a detached process (`ml-ralph _run`). It
 * owns the runner, mirrors what the runner tells it into the run store and
 * applies the commands queued there (stop, hint, contract decision, stop a
 * job). The CLI, the MCP server and the TUI only read the store and queue
 * commands, so any of them can come and go while the run carries on.
 */

import { DEFAULT_AGENT } from "../ralph/agent.ts";
import { describeEvalChanges } from "../ralph/eval-lock.ts";
import { readActiveJobs } from "../ralph/jobs.ts";
import {
  RalphRunner,
  type RunCompleteReason,
  type RunnerConfig,
} from "../ralph/runner.ts";
import {
  appendOutput,
  type ControlCommand,
  drainControl,
  type RunEndReason,
  type RunState,
  resetRunFiles,
  writeRunState,
} from "./run-store.ts";

const CONTROL_POLL_MS = 300;

export interface DaemonOptions {
  projectPath: string;
  maxIterations: number;
  workers?: number;
  sandbox?: "docker" | "none";
  /** The agents to run, in order (default claude) */
  agents?: string[];
  /** Extra runner settings (tests: stubbed verifier, docker binary) */
  runner?: Partial<RunnerConfig>;
  /** How often queued commands are applied (tests) */
  pollMs?: number;
  env?: Record<string, string | undefined>;
}

const oneLine = (text: string) =>
  (text.split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 500);

/** Run to the end; resolves with the final state once it is on disk */
export async function runDaemon(options: DaemonOptions): Promise<RunState> {
  const { projectPath } = options;
  const env = options.env ?? process.env;
  const state: RunState = {
    project_path: projectPath,
    pid: process.pid,
    status: "starting",
    started_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    iteration: 0,
    max_iterations: options.maxIterations,
    workers: options.workers ?? 1,
    sandbox: options.sandbox ?? "config",
    agent: (options.agents ?? [DEFAULT_AGENT]).join(","),
    pending_hints: 0,
  };

  // One write at a time, in order: callbacks fire from several places at once
  let writes: Promise<void> = Promise.resolve();
  const save = (change: Partial<RunState> = {}) => {
    Object.assign(state, change, { updated_at: new Date().toISOString() });
    const snapshot = { ...state };
    writes = writes
      .then(() => writeRunState(projectPath, snapshot, env))
      .catch(() => {
        // best effort: a failed state write must not break the write chain or the run
      });
    return writes;
  };
  let outputs: Promise<void> = Promise.resolve();

  // Hints sent while no run was active go into the first iteration; anything else queued is stale
  const early = (await drainControl(projectPath, env)).flatMap((c) =>
    c.cmd === "hint" ? [c.text] : [],
  );
  await resetRunFiles(projectPath, env);
  await save();

  // Set from callbacks, read after the run: a holder keeps the type as declared
  const end: { reason: RunCompleteReason | null; userStopped: boolean } = {
    reason: null,
    userStopped: false,
  };

  const runner = new RalphRunner({
    ...options.runner,
    projectPath,
    maxIterations: options.maxIterations,
    workers: options.workers,
    sandbox: options.sandbox,
    agents: options.agents,
    onOutput: (event) => {
      outputs = outputs
        .then(() => appendOutput(projectPath, event, env))
        .catch(() => {
          // best effort: a failed output append must not break the chain or the run
        });
    },
    onIterationStart: (iteration) => {
      // Hints are consumed when an iteration's prompt is built
      void save({ iteration, pending_hints: 0, status: "running" });
    },
    onBudget: (budget) => {
      void save({ budget });
    },
    onUsageLimit: (until) => {
      void save({
        waiting_until:
          until === null ? undefined : new Date(until).toISOString(),
      });
    },
    onComplete: (reason) => {
      end.reason = reason;
    },
    onContractChanged: (changes, relockError) => {
      const described = describeEvalChanges(changes);
      outputs = outputs
        .then(() =>
          appendOutput(
            projectPath,
            {
              type: "error",
              content: `Run paused: locked eval file changed (${described}). Answer with \`ml-ralph contract relock\` or \`ml-ralph contract stop\`.`,
              isError: true,
            },
            env,
          ),
        )
        .catch(() => {
          // best effort: the paused state is still saved below
        });
      void save({
        status: "paused",
        contract_change: {
          changes: described,
          ...(relockError ? { relock_error: relockError } : {}),
        },
      });
    },
    onError: (error) => {
      const message = oneLine(error.message);
      outputs = outputs
        .then(() =>
          appendOutput(
            projectPath,
            { type: "error", content: message, isError: true },
            env,
          ),
        )
        .catch(() => {
          // best effort: the error is still saved in the state below
        });
      void save({ error: message });
    },
  });

  const apply = async (command: ControlCommand) => {
    if (command.cmd === "stop") {
      end.userStopped = true;
      await runner.stop();
    } else if (command.cmd === "hint") {
      runner.addHint(command.text);
      await save({ pending_hints: runner.getPendingHintsCount() });
    } else if (command.cmd === "contract") {
      if (runner.resolveContractChange(command.decision)) {
        await save({ status: "running", contract_change: undefined });
      }
    } else {
      const job = (await readActiveJobs(projectPath)).find(
        (j) => j.id === command.job_id,
      );
      if (job) await runner.stopJob(job);
    }
  };

  let polling = false;
  const poll = setInterval(async () => {
    if (polling) return;
    polling = true;
    try {
      for (const command of await drainControl(projectPath, env)) {
        await apply(command).catch(() => {
          // a command that fails is dropped; the poll goes on with the next one
        });
      }
    } finally {
      polling = false;
    }
  }, options.pollMs ?? CONTROL_POLL_MS);

  const onSignal = () => {
    end.userStopped = true;
    void runner.stop();
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);

  let thrown: string | null = null;
  try {
    for (const text of early) runner.addHint(text);
    await save({ status: "running", pending_hints: early.length });
    await runner.start();
  } catch (error) {
    thrown = oneLine(error instanceof Error ? error.message : String(error));
  } finally {
    clearInterval(poll);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
  }

  const reason: RunEndReason =
    end.reason ?? (end.userStopped ? "user_stopped" : "error");
  await outputs;
  await save({
    status: "ended",
    end_reason: reason,
    ended_at: new Date().toISOString(),
    contract_change: undefined,
    waiting_until: undefined,
    ...(thrown ? { error: thrown } : {}),
    ...(reason === "error" && !thrown && !state.error
      ? { error: "the run ended without a reason (see daemon.log)" }
      : {}),
  });
  return { ...state };
}
