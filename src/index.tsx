#!/usr/bin/env bun
/**
 * ml-ralph - an autonomous ML research loop you operate from the CLI, over MCP or in a TUI
 *
 * Every command is dispatched here. The UI libraries are imported only by the
 * `tui` branch, so the other commands start fast and keep stdout clean (the
 * MCP server speaks MCP on it).
 */

import {
  type CliResult,
  printResult,
} from "./infrastructure/control/cli-result.ts";

/** Print the whole result before exiting: a bare write then exit cuts piped output */
async function exitWith(result: CliResult): Promise<never> {
  await printResult(result);
  process.exit(result.code);
}

// Handle `log` before anything else: its arguments (even -h) belong to the event
if (process.argv[2] === "log") {
  const { runLogCommand } = await import("./infrastructure/ralph/index.ts");
  const result = await runLogCommand(process.argv.slice(3));
  await exitWith(result);
}

// `eval|tune|job start --background ...` start the command detached and return at once
if (process.argv.slice(3).includes("--background")) {
  const { backgroundRequest, startBackground } = await import(
    "./infrastructure/ralph/background.ts"
  );
  const request = backgroundRequest(process.argv.slice(2));
  if (request) await exitWith(await startBackground(request));
}

// Handle `eval` the same way: the runner scores the candidate, the agent only submits it
if (process.argv[2] === "eval") {
  const { runEvalCommand } = await import("./infrastructure/ralph/index.ts");
  const { finishBackground } = await import(
    "./infrastructure/ralph/background.ts"
  );
  const result = await runEvalCommand(process.argv.slice(3));
  await finishBackground({
    code: result.code,
    ...(result.metrics ? { eval_id: result.metrics.eval_id } : {}),
  });
  await exitWith(result);
}

// `tune` delegates a numeric sweep to Optuna; each trial is scored like `eval`
if (process.argv[2] === "tune") {
  const { runTuneCommand } = await import("./infrastructure/ralph/index.ts");
  const { finishBackground } = await import(
    "./infrastructure/ralph/background.ts"
  );
  const result = await runTuneCommand(process.argv.slice(3));
  await finishBackground({ code: result.code });
  await exitWith(result);
}

// `resume`, `unlock` and `rekey` manage the eval lock kept in the user-level store
if (["resume", "unlock", "rekey"].includes(process.argv[2] ?? "")) {
  const { runLockCommand } = await import("./infrastructure/ralph/index.ts");
  const result = await runLockCommand(
    process.argv[2] as string,
    process.argv.slice(3),
  );
  await exitWith(result);
}

// `job start <cmd>` runs a training job and records it in runs/active.json;
// `job list|stop|tail` are control commands, handled further down
if (process.argv[2] === "job" && process.argv[3] === "start") {
  const { runJobCommand } = await import("./infrastructure/ralph/index.ts");
  const { finishBackground } = await import(
    "./infrastructure/ralph/background.ts"
  );
  const result = await runJobCommand(process.argv.slice(3));
  await finishBackground({ code: result.code });
  await exitWith(result);
}

// `remote-exec` runs one command on a RunPod pod; its stdout is the command's own (an eval reads its score from it)
if (process.argv[2] === "remote-exec") {
  const { runRemoteExecCommand } = await import(
    "./infrastructure/ralph/runpod/exec.ts"
  );
  process.exit(await runRemoteExecCommand(process.argv.slice(3)));
}

// `pods` lists, stops or reaps the project's RunPod pods
if (process.argv[2] === "pods") {
  const { runPodsCommand } = await import(
    "./infrastructure/ralph/runpod/pods-command.ts"
  );
  await exitWith(await runPodsCommand(process.argv.slice(3)));
}

// `bench` runs the self-benchmark suite (--baseline: into a new baseline) or compares two results files
if (process.argv[2] === "bench") {
  const { runBenchCommand } = await import("./infrastructure/bench/index.ts");
  const result = await runBenchCommand(process.argv.slice(3));
  await exitWith(result);
}

const command = process.argv[2];
const rest = process.argv.slice(3);

const HELP = `
ml-ralph - an autonomous ML research loop that verifies its own results

Operate it from the CLI, from any MCP client (\`ml-ralph mcp\`) or in the TUI.
The run itself is a background process: it keeps going when you disconnect.

Set up:
  ml-ralph init [name] [path]     Create .ml-ralph/ (keeps existing files; --force rewrites templates)
  ml-ralph status [--json]        Run state, setup checklist and the next step
  ml-ralph approve                Mark the PRD approved once it and the eval contract are complete
  ml-ralph holdout set <path>     Point the project at its sealed holdout (outside the project)
  ml-ralph manual                 The operator manual (also the MCP resource ml-ralph://manual)

Run:
  ml-ralph start [--max-iterations N] [--workers 1|2] [--sandbox docker|none] [--agent <agent>[,<agent>...]]
                                  Start a run in the background. Agents: claude (default), codex, pi, opencode, cursor;
                                  --agent claude,codex uses codex while claude is at its usage limit
  ml-ralph stop                   Stop it and write the report
  ml-ralph continue [--max-iterations N]
                                  Start the last run again with its settings and the iterations it had left
  ml-ralph hint "<text>"          Guidance for every worker's next iteration (or the next run)
  ml-ralph contract relock|stop   Answer a pause (a locked eval file changed)

Watch:
  ml-ralph results [--json]       Runner-verified scores and promotion decisions
  ml-ralph events [-n N] [--type T[,T]] [--json]   The research log
  ml-ralph logs [-n N] [--follow] The agent's output
  ml-ralph report                 The last run report
  ml-ralph reproduce <eval_id> [--json]   Score a recorded eval again from its commit and compare
  ml-ralph job list | stop <id> | tail <id>        Training jobs
  ml-ralph pods [list|stop|reap]  RunPod pods of a project with executor.type "runpod" (reap: stop idle ones, for cron)
  ml-ralph tui [project-path]     Live view with the same actions (also: ml-ralph with no arguments)

Track and submit:
  ml-ralph snapshot [--out <file>]                One JSON document: status, results, log, GPU jobs, submissions
  ml-ralph board <snapshot.json|dir>... [--out board.html]   One static page with a tab per run
  ml-ralph submit [--competition <slug>] [--build '<cmd>'] [--dry-run] [--refresh]
                                  Send the incumbent to Kaggle; scores stay outside the project

Integrate:
  ml-ralph mcp [--project <path>] MCP server on stdio (tools, resources, prompts)
                                  Claude Code: claude mcp add ml-ralph -- bunx @pentoai/ml-ralph mcp

Used by the run's agent:
  ml-ralph log <type> '<json>'    Validate an event and append it to .ml-ralph/log.jsonl
  ml-ralph eval [--background] <path>   Score a candidate with the locked evaluate.py
  ml-ralph tune [--background] --space space.json --trials N [--sampler tpe|cmaes] --command "<cmd with {param}>"
  ml-ralph job start [--background] [--gpus <n>] [--est-minutes <n> --hypothesis-id <id>] <cmd>
                                  --background: return at once; the runner wakes the agent when it ends

Eval lock and bench:
  ml-ralph resume [path]          Restore the eval lock files from the user-level store
  ml-ralph unlock [path]          Clear the eval lock so it can be locked again on purpose
  ml-ralph rekey <old-path>       Move the lock store entry after moving the project
  ml-ralph bench [--baseline | --compare a.json b.json]
                                  Run the bench suite (--baseline: into baseline.json unless it regresses) or compare two results

Most commands take --project <path> (default: the enclosing ml-ralph project, else the current directory).
More: https://github.com/pentoai/ml-ralph
`;

if (command === "--help" || command === "-h" || command === "help") {
  await exitWith({ code: 0, stdout: `${HELP}\n`, stderr: "" });
}

// Check for init command
if (command === "init") {
  const [name, targetPath = process.cwd()] = rest.filter(
    (arg) => !arg.startsWith("-"),
  );
  const { initRalph } = await import("./infrastructure/ralph/index.ts");

  const result = await initRalph({
    projectPath: targetPath,
    name,
    force: process.argv.includes("--force"),
    enableTeams: process.argv.includes("--teams"),
  });

  if (!result.success) {
    console.error("Failed to initialize project:", result.error);
    process.exit(1);
  }

  const lines = [`Initialized ml-ralph in ${targetPath}`];
  if (result.filesCreated.length === 0) {
    lines.push(
      "Nothing to do: all files already exist (use --force to overwrite templates).",
    );
  }
  for (const file of result.filesCreated) lines.push(`  created ${file}`);
  lines.push(
    "\nNext: `ml-ralph status` shows what the project still needs before a run.",
  );
  await exitWith({ code: 0, stdout: `${lines.join("\n")}\n`, stderr: "" });
}

// The background run itself: spawned detached by `ml-ralph start`
if (command === "_run") {
  const { parseArgs } = await import("./infrastructure/control/cli.ts");
  const { runDaemon } = await import("./infrastructure/control/daemon.ts");
  const { flags, rest: positional } = parseArgs(rest, [
    "--max-iterations",
    "--workers",
    "--sandbox",
    "--agent",
  ]);
  const sandbox = flags.get("--sandbox");
  const { parseAgents } = await import("./infrastructure/ralph/agent.ts");
  const agents = parseAgents(flags.get("--agent"));
  if (!agents.ok) {
    console.error(agents.error);
    process.exit(1);
  }
  const state = await runDaemon({
    projectPath: positional[0] ?? process.cwd(),
    maxIterations: Number(flags.get("--max-iterations") ?? 10),
    workers: Number(flags.get("--workers") ?? 1),
    agents: agents.agents,
    ...(sandbox === "docker" || sandbox === "none" ? { sandbox } : {}),
  });
  process.exit(state.end_reason === "error" ? 1 : 0);
}

// One prompt on an ACP agent, printed as claude's stream-json: spawned by the runner and its reviews
if (command === "_acp") {
  const { runAcpBridge } = await import("./infrastructure/ralph/acp/bridge.ts");
  process.exit(await runAcpBridge(rest));
}

// The MCP server: stdout carries only MCP messages from here on
if (command === "mcp") {
  const { parseArgs, resolveProject } = await import(
    "./infrastructure/control/cli.ts"
  );
  const { runMcpServer } = await import("./infrastructure/mcp/server.ts");
  const { flags } = parseArgs(rest, ["--project"]);
  await runMcpServer({ projectPath: await resolveProject(flags) });
  process.exit(0);
}

// Control commands: thin renderings of the operations the MCP tools also call
{
  const { CONTROL_COMMANDS, runControlCommand } = await import(
    "./infrastructure/control/cli.ts"
  );
  if (
    command === "job" ||
    (CONTROL_COMMANDS as readonly string[]).includes(command ?? "")
  ) {
    const result = await runControlCommand(command as string, rest);
    await exitWith(result);
  }
}

// What is left is the TUI: `ml-ralph`, `ml-ralph tui [path]` or `ml-ralph <path>`
{
  const { parseArgs } = await import("./infrastructure/control/cli.ts");
  const { flags, rest: positional } = parseArgs(
    command === "tui" ? rest : process.argv.slice(2),
    ["--workers", "--sandbox"],
  );
  if (flags.has("--help") || flags.has("-h")) {
    await exitWith({ code: 0, stdout: `${HELP}\n`, stderr: "" });
  }
  const { stat } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const target = positional[0];
  if (target !== undefined) {
    const isDir = await stat(target)
      .then((s) => s.isDirectory())
      .catch(() => false);
    if (!isDir) {
      console.error(
        `Unknown command or project directory: ${target}\nRun \`ml-ralph --help\` for the commands.`,
      );
      process.exit(1);
    }
  }
  const sandbox = flags.get("--sandbox");
  if (sandbox !== undefined && sandbox !== "docker" && sandbox !== "none") {
    console.error(
      `--sandbox must be "docker" or "none", got ${JSON.stringify(sandbox === true ? "" : sandbox)}`,
    );
    process.exit(1);
  }
  const { parseWorkers } = await import("./infrastructure/ralph/workers.ts");
  const workersFlag = flags.get("--workers");
  const parsedWorkers =
    workersFlag === undefined
      ? ({ ok: true, workers: 1 } as const)
      : parseWorkers(workersFlag === true ? "" : workersFlag);
  if (!parsedWorkers.ok) {
    console.error(parsedWorkers.error);
    process.exit(1);
  }
  if (!process.stdout.isTTY) {
    await exitWith({ code: 0, stdout: `${HELP}\n`, stderr: "" });
  }

  const { findProjectDir } = await import(
    "./infrastructure/ralph/log-command.ts"
  );
  const projectPath = target
    ? resolve(target)
    : ((await findProjectDir(process.cwd())) ?? process.cwd());

  const { createCliRenderer } = await import("@opentui/core");
  const { createRoot } = await import("@opentui/react");
  const { App } = await import("./ui/app.tsx");
  // Ctrl+C is handled by the app, which leaves the background run alone
  const renderer = await createCliRenderer({ exitOnCtrlC: false });
  createRoot(renderer).render(
    <App
      projectPath={projectPath}
      workers={parsedWorkers.workers}
      sandbox={sandbox}
    />,
  );
}
