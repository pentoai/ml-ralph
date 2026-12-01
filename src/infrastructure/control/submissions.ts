/**
 * Kaggle submissions of a project's promoted candidates
 *
 * Kept in the run store, outside the project, like the control queue: the
 * research agent must never see a leaderboard score, or the leaderboard
 * becomes a second search split it can tune against.
 *
 *   submissions.jsonl  one record per submission, rewritten when scores arrive
 *   submit.json        the competition and build command `submit` reuses
 */

import { mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { runDir } from "./run-store.ts";

type Env = Record<string, string | undefined>;

export interface Submission {
  ts: string;
  competition: string;
  eval_id: string;
  /** The commit the submission was built at */
  sha: string;
  /** The runner's search score of eval_id */
  search_score: number | null;
  public_score: number | null;
  private_score: number | null;
  /** Kaggle's id for the submission, when its listing reports one */
  kaggle_ref: string | null;
  /** pending: Kaggle had not scored it yet; `submit --refresh` fills the scores in */
  status: "pending" | "complete" | "error";
  /** The description sent with the submission; it carries a token that finds it again */
  description: string;
}

export interface SubmitConfig {
  competition: string;
  /** Shell command run at the incumbent's commit; it writes the file named by $ML_RALPH_SUBMISSION */
  build: string;
}

const submissionsPath = (dir: string) => join(dir, "submissions.jsonl");
const configPath = (dir: string) => join(dir, "submit.json");

async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await Bun.write(tmp, text);
  await rename(tmp, path);
}

export async function readSubmissions(
  projectPath: string,
  env: Env = process.env,
): Promise<Submission[]> {
  const file = Bun.file(submissionsPath(await runDir(projectPath, env)));
  if (!(await file.exists())) return [];
  const records: Submission[] = [];
  for (const line of (await file.text()).split("\n")) {
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line) as Partial<Submission> | null;
      if (typeof value?.eval_id === "string" && typeof value.ts === "string") {
        records.push(value as Submission);
      }
    } catch {
      // A torn line is not a record
    }
  }
  return records;
}

export async function writeSubmissions(
  projectPath: string,
  records: Submission[],
  env: Env = process.env,
): Promise<void> {
  const dir = await runDir(projectPath, env);
  await mkdir(dir, { recursive: true });
  await writeAtomic(
    submissionsPath(dir),
    records.map((r) => `${JSON.stringify(r)}\n`).join(""),
  );
}

export async function readSubmitConfig(
  projectPath: string,
  env: Env = process.env,
): Promise<Partial<SubmitConfig>> {
  try {
    const value = (await Bun.file(
      configPath(await runDir(projectPath, env)),
    ).json()) as Partial<SubmitConfig> | null;
    return {
      ...(typeof value?.competition === "string"
        ? { competition: value.competition }
        : {}),
      ...(typeof value?.build === "string" ? { build: value.build } : {}),
    };
  } catch {
    return {};
  }
}

export async function writeSubmitConfig(
  projectPath: string,
  config: SubmitConfig,
  env: Env = process.env,
): Promise<void> {
  const dir = await runDir(projectPath, env);
  await mkdir(dir, { recursive: true });
  await writeAtomic(configPath(dir), `${JSON.stringify(config, null, 2)}\n`);
}
