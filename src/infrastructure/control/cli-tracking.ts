/**
 * The tracking commands of the CLI: snapshot, board and submit.
 * Thin renderings of snapshot.ts, board.ts and submit.ts.
 */

import { resolve } from "node:path";
import { buildBoard } from "./board.ts";
import { type CliResult, fail, json, ok } from "./cli-result.ts";
import { takeSnapshot } from "./snapshot.ts";
import type { Submission } from "./submissions.ts";
import { refreshSubmissions, submitIncumbent } from "./submit.ts";

export const TRACKING_COMMANDS = ["snapshot", "board", "submit"] as const;

export const TRACKING_HELP: Record<string, string> = {
  snapshot:
    "Usage: ml-ralph snapshot [--project <path>] [--out <file>]\n  One JSON document: status, results, the research log, GPU jobs and Kaggle submissions.",
  board:
    "Usage: ml-ralph board <snapshot.json | project dir>... [--out board.html]\n  One static page with a tab per run.",
  submit:
    "Usage: ml-ralph submit [--competition <slug>] [--build '<command>'] [--message <text>] [--dry-run] [--project <path>]\n       ml-ralph submit --refresh\n  Builds the incumbent's submission at its commit ($ML_RALPH_SUBMISSION is the file to write),\n  sends it to Kaggle and records the scores outside the project. --competition and --build are\n  remembered after the first submit.",
};

interface TrackingArgs {
  flags: Map<string, string | true>;
  rest: string[];
  project: string;
  cwd: string;
}

const text = (flags: Map<string, string | true>, name: string) => {
  const value = flags.get(name);
  return typeof value === "string" ? value : undefined;
};

const describe = (s: Submission) =>
  `${s.eval_id} (${s.sha.slice(0, 7)}) · search ${s.search_score ?? "—"} · public ${s.public_score ?? "—"} · private ${s.private_score ?? "—"} · ${s.status}`;

async function snapshot({ flags, project, cwd }: TrackingArgs) {
  const result = await takeSnapshot(project);
  if (!result.ok) return fail(result.error);
  const out = text(flags, "--out");
  if (!out) return json(result.snapshot);
  const path = resolve(cwd, out);
  await Bun.write(path, `${JSON.stringify(result.snapshot, null, 2)}\n`);
  return ok(`Snapshot of ${result.snapshot.name} written to ${path}`);
}

async function board({ flags, rest, project, cwd }: TrackingArgs) {
  const sources =
    rest.length > 0 ? rest.map((s) => resolve(cwd, s)) : [project];
  const result = await buildBoard(
    sources,
    resolve(cwd, text(flags, "--out") ?? "board.html"),
  );
  if (!result.ok) return fail(result.error);
  return ok(`Board with ${result.runs.join(", ")} written to ${result.path}`);
}

async function submit({ flags, project }: TrackingArgs) {
  if (flags.has("--refresh")) {
    const result = await refreshSubmissions(project);
    if (!result.ok) return fail(result.error);
    return flags.has("--json")
      ? json(result.submissions)
      : ok(
          [
            `${result.updated} submission(s) scored since the last look.`,
            ...result.submissions.map(describe),
          ].join("\n"),
        );
  }
  const competition = text(flags, "--competition");
  const build = text(flags, "--build");
  const message = text(flags, "--message");
  const result = await submitIncumbent(project, {
    ...(competition ? { competition } : {}),
    ...(build ? { build } : {}),
    ...(message ? { message } : {}),
    dryRun: flags.has("--dry-run"),
  });
  if (!result.ok) return fail(result.error);
  if (flags.has("--json")) return json(result);
  if (!result.submission) {
    return ok(
      `Dry run: the submission file is ${result.file}; nothing was sent.`,
    );
  }
  return ok(
    `Submitted ${describe(result.submission)}${result.submission.status === "pending" ? "\nKaggle has not scored it yet: `ml-ralph submit --refresh` fetches the scores later." : ""}`,
  );
}

const HANDLERS: Record<
  (typeof TRACKING_COMMANDS)[number],
  (args: TrackingArgs) => Promise<CliResult>
> = { snapshot, board, submit };

/** null: not a tracking command */
export function runTrackingCommand(
  command: string,
  args: TrackingArgs,
): Promise<CliResult> | null {
  const handler = HANDLERS[command as keyof typeof HANDLERS];
  return handler ? handler(args) : null;
}
