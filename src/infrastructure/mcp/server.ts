/**
 * `ml-ralph mcp` - a Model Context Protocol server on stdio
 *
 * Lets any MCP client (Claude Code, pi, an IDE) operate ml-ralph: the tools
 * are the operations in control/ops.ts, the resources are the project's state
 * and the operator manual, the prompts are the three things an operator does
 * (set up, monitor, report).
 *
 * Built on the MCP TypeScript SDK v2 (`@modelcontextprotocol/server`).
 * `serveStdio` picks the protocol era from the client's opening message: a
 * 2026-07-28 client gets the modern (stateless) protocol, a 2025-era client
 * that opens with `initialize` is served the 2025 protocol from the same
 * server definition.
 */

import { isAbsolute, join, resolve } from "node:path";
import {
  type CallToolResult,
  McpServer,
  type ReadResourceResult,
} from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod";
import pkg from "../../../package.json" with { type: "json" };
import { buildBoard } from "../control/board.ts";
import { continueRun } from "../control/continue-run.ts";
import { MANUAL, PROMPTS } from "../control/manual.ts";
import {
  approve,
  getResults,
  getStatus,
  initProject,
  listJobs,
  readEvents,
  readOutput,
  readReport,
  resolveContract,
  sendHint,
  setHoldout,
  startRun,
  stopJobById,
  stopRun,
  tailJob,
} from "../control/ops.ts";
import { reproduce } from "../control/reproduce.ts";
import { takeSnapshot } from "../control/snapshot.ts";
import { refreshSubmissions, submitIncumbent } from "../control/submit.ts";
import { describePods, stopPods } from "../ralph/runpod/pods-command.ts";

const INSTRUCTIONS = `ml-ralph runs an autonomous ML research loop in the background and verifies its results itself (locked eval, independent verifier, sealed holdout). You are the operator, not the researcher.

Start with the \`status\` tool: it reports the run state, a setup checklist and \`next_step\`. Read the resource ml-ralph://manual before setting a project up or interpreting results. \`approve\`, \`start\`, \`set_holdout\` and \`resolve_contract_change\` are the user's decisions: ask before calling them. Quote only the scores \`results\` returns; they are the runner's own.`;

type Shape = Record<string, z.ZodType>;

interface ToolDef<S extends Shape = Shape> {
  name: string;
  title: string;
  description: string;
  /** Input fields besides project_path, which every tool accepts */
  input?: S;
  readOnly?: boolean;
  run: (project: string, args: z.infer<z.ZodObject<S>>) => Promise<unknown>;
}

/** Keeps each tool's `run` typed by its own input shape */
const tool = <S extends Shape>(def: ToolDef<S>) => def as unknown as ToolDef;

const PROJECT_PATH = z
  .string()
  .optional()
  .describe(
    "Absolute path of the ML project. Defaults to the directory the server was started in.",
  );

const count = (description: string) =>
  z.number().int().min(1).optional().describe(description);

class ToolError extends Error {}

const absolute = (path: string, field: string) => {
  if (!isAbsolute(path)) throw new ToolError(`${field} must be absolute paths`);
  return resolve(path);
};

/** An operation's `{ok: false, error}` becomes a tool error; anything else is the result */
const unwrap = (result: unknown) => {
  const r = result as { ok?: boolean; error?: string } | null;
  if (r && r.ok === false) throw new ToolError(r.error ?? "failed");
  return result;
};

export const TOOLS: ToolDef[] = [
  tool({
    name: "status",
    title: "Status",
    description:
      "Run state (idle, running, paused, ended), iteration, budget, the research agent's phase, the setup checklist and the next step. Call this first and whenever unsure what to do.",
    readOnly: true,
    run: (project) => getStatus(project),
  }),
  tool({
    name: "init",
    title: "Initialize project",
    description:
      "Create .ml-ralph/ in the project (existing files are kept). The project must be a git repository with a commit before a run can start.",
    input: {
      name: z.string().optional().describe("Project name for the PRD"),
    },
    run: async (project, args) => unwrap(await initProject(project, args.name)),
  }),
  tool({
    name: "approve",
    title: "Approve PRD",
    description:
      "Mark the PRD approved once prd.json, eval/evaluate.py and eval/contract.json are complete. The eval files are locked by hash when the run starts. Ask the user before calling this.",
    run: async (project) => unwrap(await approve(project)),
  }),
  tool({
    name: "set_holdout",
    title: "Set sealed holdout",
    description:
      "Point the project at its sealed holdout: data outside the project directory that the research agent never sees and that decides completion. Stored in the user-level config, never in the project.",
    input: {
      holdout_path: z
        .string()
        .min(1)
        .describe("Absolute path outside the project directory"),
    },
    run: async (project, args) =>
      unwrap(await setHoldout(project, args.holdout_path)),
  }),
  tool({
    name: "start",
    title: "Start run",
    description:
      "Start a run in the background and return. Refuses, naming what is missing, when the setup checklist has a blocking item or a run is already active. Ask the user before calling this: a run spends money.",
    input: {
      max_iterations: count("Iteration limit (default 10)"),
      workers: z
        .union([z.literal(1), z.literal(2)])
        .optional()
        .describe(
          "Iteration loops in separate git worktrees sharing one budget (default 1)",
        ),
      sandbox: z
        .enum(["docker", "none"])
        .optional()
        .describe(
          "docker: the research agent runs in a container that never mounts the holdout (needs ANTHROPIC_API_KEY). Default: the project's config, else the host.",
        ),
      agent: z
        .string()
        .regex(/^[a-z]+(,[a-z]+)*$/)
        .optional()
        .describe(
          'The agent each iteration runs: claude (default), codex, pi, opencode or cursor. Several, comma separated, are an order: "claude,codex" uses codex while claude is at its usage limit. Agents other than claude do not run with max_usd or in the Docker sandbox.',
        ),
    },
    run: async (project, args) =>
      unwrap(
        await startRun(project, {
          ...(args.max_iterations !== undefined
            ? { maxIterations: args.max_iterations }
            : {}),
          ...(args.workers !== undefined ? { workers: args.workers } : {}),
          ...(args.sandbox !== undefined ? { sandbox: args.sandbox } : {}),
          ...(args.agent !== undefined ? { agent: args.agent } : {}),
        }),
      ),
  }),
  tool({
    name: "continue",
    title: "Resume run",
    description:
      "Start the last run again with its workers, sandbox and agent and the iterations it had left, after a stop, a crash, an idle end or a raised budget cap. Refuses while a run is active. Ask the user before calling this: a run spends money.",
    input: {
      max_iterations: count(
        "Iteration limit (default: what the last run had left)",
      ),
    },
    run: async (project, args) =>
      unwrap(
        await continueRun(project, {
          ...(args.max_iterations !== undefined
            ? { maxIterations: args.max_iterations }
            : {}),
        }),
      ),
  }),
  tool({
    name: "stop",
    title: "Stop run",
    description:
      "Stop the active run, wait until it has ended and its report is written.",
    run: async (project) => unwrap(await stopRun(project)),
  }),
  tool({
    name: "hint",
    title: "Send hint",
    description:
      "Queue one piece of guidance for the research agent: every worker gets it in its next iteration, or in the first iteration of the next run when none is active. Use sparingly.",
    input: { text: z.string().min(1) },
    run: async (project, args) => unwrap(await sendHint(project, args.text)),
  }),
  tool({
    name: "results",
    title: "Verified results",
    description:
      "Verified results: the incumbent (last promoted candidate), the best runner-scored eval, recent evals, promotion decisions and the last completion check. Every score is the runner's own; numbers the research agent reported are excluded.",
    input: { limit: count("Evals and promotions to return (default 20)") },
    readOnly: true,
    run: (project, args) => getResults(project, args.limit ?? 20),
  }),
  tool({
    name: "events",
    title: "Research log",
    description:
      "The last events of the research log (.ml-ralph/log.jsonl): hypothesis, experiment, learning, decision, research, phase, promotion, eval and others. Agent-written events are claims, not verified results.",
    input: {
      limit: count("Default 30"),
      types: z.array(z.string()).optional().describe("Only these event types"),
    },
    readOnly: true,
    run: (project, args) =>
      readEvents(project, {
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
        ...(args.types ? { types: args.types } : {}),
      }),
  }),
  tool({
    name: "output",
    title: "Agent output",
    description:
      "The tail of the research agent's raw output in the current or last run (text, tool calls, errors).",
    input: { lines: count("Default 40") },
    readOnly: true,
    run: (project, args) => readOutput(project, args.lines ?? 40),
  }),
  tool({
    name: "report",
    title: "Run report",
    description:
      "The last run report (report.md): problem, end reason, the incumbent's search and holdout scores and commit, one claim per runner eval. Written when a run ends.",
    readOnly: true,
    run: async (project) => unwrap(await readReport(project)),
  }),
  tool({
    name: "reproduce",
    title: "Reproduce an eval",
    description:
      'Score a recorded eval again: check out its commit in a throwaway worktree, check the candidate hash, run the locked evaluator on the search split with the same seeds and compare. verdict "reproduced" when |new mean - recorded mean| <= max(recorded std, new std). Records nothing. Refused for a failed or ablation eval, one under another eval lock, or one whose commit or candidate is gone; runs as long as the eval did.',
    input: { eval_id: z.string().min(1) },
    run: async (project, args) => {
      const outcome = await reproduce(project, args.eval_id);
      if (outcome.kind === "refused")
        throw new ToolError(`refused: ${outcome.error}`);
      if (outcome.kind === "failed") {
        throw new ToolError(
          `the evaluator failed${outcome.seed !== undefined ? ` on seed ${outcome.seed}` : ""} (${outcome.code}): ${outcome.reason}`,
        );
      }
      return outcome.report;
    },
  }),
  tool({
    name: "jobs",
    title: "Training jobs",
    description: "The training jobs the research agent has running.",
    readOnly: true,
    run: (project) => listJobs(project),
  }),
  tool({
    name: "stop_job",
    title: "Stop training job",
    description:
      "Stop a training job (SIGTERM, then SIGKILL after 10 seconds). The research agent is told in its next prompt.",
    input: { job_id: z.string().min(1) },
    run: async (project, args) =>
      unwrap(await stopJobById(project, args.job_id)),
  }),
  tool({
    name: "tail_job",
    title: "Training job log",
    description: "The last lines of a training job's log.",
    input: { job_id: z.string().min(1), lines: count("Default 50") },
    readOnly: true,
    run: async (project, args) =>
      unwrap(await tailJob(project, args.job_id, args.lines ?? 50)),
  }),
  tool({
    name: "pods",
    title: "RunPod pods",
    description:
      'The project\'s RunPod pods when config.json sets executor.type "runpod": status, GPU, price per hour, the command holding each, and the hourly total of the running ones.',
    readOnly: true,
    run: async (project) => unwrap(await describePods(project)),
  }),
  tool({
    name: "stop_pods",
    title: "Stop idle pods",
    description:
      "Stop every RunPod pod of the project that is not running a command. Pods also stop themselves after executor.idle_stop_minutes without a command, and the runner stops them when a run ends.",
    run: async (project) => unwrap(await stopPods(project)),
  }),
  tool({
    name: "snapshot",
    title: "Snapshot",
    description:
      "Everything the board shows about the run in one JSON document: status, every runner-scored eval and promotion, the whole research log, GPU jobs and Kaggle submissions. With `out`, written to that file instead of returned.",
    input: {
      out: z
        .string()
        .optional()
        .describe("Absolute path of a JSON file to write it to"),
    },
    run: async (project, args) => {
      const result = unwrap(await takeSnapshot(project)) as {
        snapshot: unknown;
      };
      if (!args.out) return result.snapshot;
      const path = absolute(args.out, "out");
      await Bun.write(path, `${JSON.stringify(result.snapshot, null, 2)}\n`);
      return { path };
    },
  }),
  tool({
    name: "board",
    title: "Build board",
    description:
      "Write one static HTML page with a tab per run: the incumbent over time with every runner eval and the Kaggle public scores, every tested idea, the submissions, and one lane per worker. Sources are snapshot files (from `snapshot`) or project directories; default: this project.",
    input: {
      out: z
        .string()
        .min(1)
        .describe("Absolute path of the HTML file to write"),
      sources: z
        .array(z.string())
        .optional()
        .describe("Absolute paths of snapshot files or project directories"),
    },
    run: async (project, args) =>
      unwrap(
        await buildBoard(
          (args.sources ?? [project]).map((s) => absolute(s, "sources")),
          absolute(args.out, "out"),
        ),
      ),
  }),
  tool({
    name: "submit",
    title: "Submit to Kaggle",
    description:
      "Build the incumbent's submission at its commit (the build command writes $ML_RALPH_SUBMISSION), send it to Kaggle and record the scores outside the project, where the research agent cannot see them. competition and build are remembered after the first call. refresh: only fetch the scores of pending submissions. Kaggle limits submissions per day: ask the user before calling this.",
    input: {
      competition: z.string().optional().describe("Kaggle competition slug"),
      build: z
        .string()
        .optional()
        .describe("Shell command, run in a checkout of the incumbent's commit"),
      message: z.string().optional(),
      dry_run: z.boolean().optional().describe("Build the file, send nothing"),
      refresh: z.boolean().optional(),
    },
    run: async (project, args) =>
      args.refresh
        ? unwrap(await refreshSubmissions(project))
        : unwrap(
            await submitIncumbent(project, {
              ...(args.competition ? { competition: args.competition } : {}),
              ...(args.build ? { build: args.build } : {}),
              ...(args.message ? { message: args.message } : {}),
              dryRun: args.dry_run === true,
            }),
          ),
  }),
  tool({
    name: "resolve_contract_change",
    title: "Resolve contract change",
    description:
      "Answer a paused run (a locked eval file changed). relock accepts the files as they are now and continues; stop ends the run. This is the user's decision: show them what changed first.",
    input: { decision: z.enum(["relock", "stop"]) },
    run: async (project, args) =>
      unwrap(await resolveContract(project, args.decision)),
  }),
];

interface ResourceDef {
  /** Identifier, unique among the resources */
  name: string;
  uri: string;
  title: string;
  description: string;
  mimeType: string;
  read: (project: string) => Promise<string>;
}

const fileResource =
  (relative: string, missing: string) => async (project: string) => {
    const file = Bun.file(join(project, relative));
    return (await file.exists()) ? file.text() : missing;
  };

export const RESOURCES: ResourceDef[] = [
  {
    name: "manual",
    uri: "ml-ralph://manual",
    title: "Operator manual",
    description:
      "How to set a project up, run it, react to pauses and report results",
    mimeType: "text/markdown",
    read: async () => MANUAL,
  },
  {
    name: "status",
    uri: "ml-ralph://status",
    title: "Status",
    description: "Run state, budget, setup checklist and next step (JSON)",
    mimeType: "application/json",
    read: async (project) => JSON.stringify(await getStatus(project), null, 2),
  },
  {
    name: "results",
    uri: "ml-ralph://results",
    title: "Results",
    description: "Runner-verified scores and promotion decisions (JSON)",
    mimeType: "application/json",
    read: async (project) => JSON.stringify(await getResults(project), null, 2),
  },
  {
    name: "prd",
    uri: "ml-ralph://prd",
    title: "PRD",
    description: "The project's goal, success criteria, constraints and scope",
    mimeType: "application/json",
    read: fileResource(".ml-ralph/prd.json", "{}"),
  },
  {
    name: "contract",
    uri: "ml-ralph://contract",
    title: "Eval contract",
    description:
      "Metric, direction, seeds, thresholds and baseline the runner scores against",
    mimeType: "application/json",
    read: fileResource(".ml-ralph/eval/contract.json", "{}"),
  },
  {
    name: "conclusions",
    uri: "ml-ralph://conclusions",
    title: "Conclusions",
    description:
      "What the research agent currently believes, in at most 300 words (its claims, not verified results)",
    mimeType: "text/markdown",
    read: fileResource(".ml-ralph/conclusions.md", ""),
  },
  {
    name: "kanban",
    uri: "ml-ralph://kanban",
    title: "Kanban",
    description: "The research agent's working plan",
    mimeType: "application/json",
    read: fileResource(".ml-ralph/kanban.json", "{}"),
  },
  {
    name: "report",
    uri: "ml-ralph://report",
    title: "Last run report",
    description: "report.md of the last run that ended",
    mimeType: "text/markdown",
    read: async (project) => {
      const report = await readReport(project);
      return report.ok ? report.text : report.error;
    },
  },
];

export interface McpContext {
  /** The project a tool acts on when it names none */
  projectPath: string;
}

function projectFor(ctx: McpContext, explicit: string | undefined): string {
  if (explicit === undefined || explicit === "") return ctx.projectPath;
  if (!isAbsolute(explicit)) {
    throw new ToolError("project_path must be an absolute path");
  }
  return resolve(explicit);
}

const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : String(error);

const text = (value: unknown): CallToolResult => ({
  content: [
    {
      type: "text",
      text: typeof value === "string" ? value : JSON.stringify(value, null, 2),
    },
  ],
});

/** One server definition; `serveStdio` serves it to modern and 2025-era clients alike */
export function createMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer(
    { name: "ml-ralph", title: "ml-ralph", version: pkg.version },
    { instructions: INSTRUCTIONS },
  );

  for (const def of TOOLS) {
    server.registerTool(
      def.name,
      {
        title: def.title,
        description: def.description,
        inputSchema: z.object({ ...def.input, project_path: PROJECT_PATH }),
        annotations: { readOnlyHint: def.readOnly === true },
      },
      async (args: Record<string, unknown>): Promise<CallToolResult> => {
        try {
          const { project_path, ...rest } = args;
          const project = projectFor(
            ctx,
            typeof project_path === "string" ? project_path : undefined,
          );
          return text(await def.run(project, rest));
        } catch (error) {
          return { ...text(errorMessage(error)), isError: true };
        }
      },
    );
  }

  for (const def of RESOURCES) {
    server.registerResource(
      def.name,
      def.uri,
      {
        title: def.title,
        description: def.description,
        mimeType: def.mimeType,
      },
      async (uri): Promise<ReadResourceResult> => ({
        contents: [
          {
            uri: uri.href,
            mimeType: def.mimeType,
            text: await def.read(ctx.projectPath),
          },
        ],
      }),
    );
  }

  for (const def of PROMPTS) {
    const args: Shape = {};
    for (const a of def.arguments ?? []) {
      const field = z.string().describe(a.description);
      args[a.name] = a.required ? field : field.optional();
    }
    server.registerPrompt(
      def.name,
      { description: def.description, argsSchema: z.object(args) },
      (given: Record<string, unknown>) => {
        const strings: Record<string, string> = {};
        for (const [key, value] of Object.entries(given)) {
          if (typeof value === "string") strings[key] = value;
        }
        return {
          description: def.description,
          messages: [
            {
              role: "user",
              content: { type: "text", text: def.render(strings) },
            },
          ],
        };
      },
    );
  }

  return server;
}

/** Serve MCP on stdin/stdout until the client closes stdin. Nothing else may write to stdout. */
export async function runMcpServer(ctx: McpContext): Promise<void> {
  await new Promise<void>((done) => {
    process.stdin.once("end", () => done());
    process.stdin.once("close", () => done());
    serveStdio(() => createMcpServer(ctx), {
      onerror: (error) => process.stderr.write(`mcp: ${error.message}\n`),
    });
  });
}
