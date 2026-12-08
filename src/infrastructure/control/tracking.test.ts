import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ITERATION_ENV } from "../ralph/budget.ts";
import { runGit } from "../ralph/git.ts";
import { evalsDir, incumbentFile } from "../ralph/records.ts";
import { buildBoard, renderBoard } from "./board.ts";
import { deriveRun } from "./board-data.ts";
import { runControlCommand } from "./cli.ts";
import { parseSnapshot, type Snapshot, takeSnapshot } from "./snapshot.ts";
import {
  readSubmissions,
  readSubmitConfig,
  type Submission,
  writeSubmissions,
} from "./submissions.ts";
import {
  parseCsv,
  parseSubmissionList,
  refreshSubmissions,
  submitIncumbent,
} from "./submit.ts";

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv",
  seeds: [0, 1],
  protocol: "p",
  success_threshold: 0.95,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 30,
  baseline_score: 0.8,
};

const T0 = Date.parse("2026-12-01T10:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();

let project: string;
let configHome: string;
let env: Record<string, string>;

beforeEach(async () => {
  project = await mkdtemp(join(tmpdir(), "ml-ralph-track-"));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-track-config-"));
  env = { XDG_CONFIG_HOME: configHome, PATH: process.env.PATH ?? "" };
});

afterEach(async () => {
  await rm(project, { recursive: true, force: true });
  await rm(configHome, { recursive: true, force: true });
});

const writeJson = async (rel: string, value: unknown) => {
  await mkdir(join(project, rel, ".."), { recursive: true });
  await writeFile(join(project, rel), JSON.stringify(value));
};

/** The runner's records live outside the project, in the records store */
const writeIncumbent = async (value: unknown) =>
  Bun.write(await incumbentFile(project), JSON.stringify(value));

async function scoredEval(id: string, mean: number, sha: string) {
  await Bun.write(
    join(await evalsDir(project), id, "metrics.json"),
    JSON.stringify({
      eval_id: id,
      status: "ok",
      contract_hash: "c",
      evaluate_hash: "e",
      candidate: `candidates/${id}`,
      split: "cv",
      created_at: at(0),
      sha,
      scores: [
        { seed: 0, score: mean - 0.001 },
        { seed: 1, score: mean + 0.001 },
      ],
      mean,
      std: 0.0014,
    }),
  );
}

const EVENTS = [
  {
    ts: at(0),
    type: "phase",
    worker: 1,
    phase: "UNDERSTAND",
    summary: "w1 starts",
  },
  {
    ts: at(1),
    type: "phase",
    worker: 2,
    phase: "UNDERSTAND",
    summary: "w2 starts",
  },
  {
    ts: at(5),
    type: "hypothesis",
    worker: 1,
    id: "h1",
    claim: "target encoding helps",
    expected_delta: 0.01,
    rubrics: [],
    kill_criterion: "k",
  },
  {
    ts: at(6),
    type: "hypothesis",
    worker: 2,
    id: "h2",
    claim: "dart <boosting>",
    expected_delta: 0.01,
    rubrics: [],
    kill_criterion: "k",
  },
  {
    ts: at(7),
    type: "hypothesis",
    worker: 1,
    id: "h3",
    claim: "never tried",
    expected_delta: 0.01,
    rubrics: [],
    kill_criterion: "k",
  },
  {
    ts: at(10),
    type: "phase",
    worker: 1,
    phase: "EXECUTE",
    summary: "w1 runs",
  },
  {
    ts: at(20),
    type: "eval",
    worker: 1,
    eval_id: "e1",
    status: "ok",
    candidate: "candidates/e1",
    sha: "aaaaaaa1",
    mean: 0.91,
    std: 0.0014,
  },
  {
    ts: at(21),
    type: "experiment",
    worker: 1,
    name: "te",
    hypothesis_id: "h1",
    eval_id: "e1",
    metrics: { auc: 0.91 },
  },
  {
    ts: at(25),
    type: "eval",
    worker: 2,
    eval_id: "e2",
    status: "ok",
    candidate: "candidates/e2",
    sha: "bbbbbbb2",
    mean: 0.89,
    std: 0.0014,
  },
  {
    ts: at(26),
    type: "experiment",
    worker: 2,
    name: "dart",
    hypothesis_id: "h2",
    eval_id: "e2",
    metrics: { auc: 0.99 },
  },
  {
    ts: at(27),
    type: "decision",
    worker: 2,
    hypothesis_id: "h2",
    action: "reject",
    reason: "no gain",
  },
  {
    ts: at(30),
    type: "budget_status",
    worker: 1,
    run_id: "r",
    iteration: 1,
    usd_spent: 1,
    elapsed_minutes: 30,
  },
  {
    ts: at(35),
    type: "budget_status",
    worker: 2,
    run_id: "r",
    iteration: 1,
    usd_spent: 2,
    elapsed_minutes: 35,
  },
  {
    ts: at(36),
    type: "promotion",
    verdict: "promoted",
    reason: "beats baseline",
    candidate_eval_id: "e1",
    candidate_mean: 0.91,
  },
  {
    ts: at(37),
    type: "promotion",
    verdict: "rejected",
    reason: "below incumbent",
    candidate_eval_id: "e2",
    candidate_mean: 0.89,
  },
  {
    ts: at(50),
    type: "eval",
    eval_id: "e3",
    status: "ok",
    candidate: "ablation/e3",
    sha: "ccccccc3",
    mean: 0.9,
    std: 0.0014,
  },
];

async function fixture() {
  await writeJson(".ml-ralph/prd.json", { project: "S6E11 fraud" });
  await writeJson(".ml-ralph/eval/contract.json", CONTRACT);
  await writeFile(
    join(project, ".ml-ralph/log.jsonl"),
    `${EVENTS.map((e) => JSON.stringify(e)).join("\n")}\nnot json\n`,
  );
  await scoredEval("e1", 0.91, "aaaaaaa1");
  await scoredEval("e2", 0.89, "bbbbbbb2");
  await scoredEval("e3", 0.9, "ccccccc3");
  await writeIncumbent({
    eval_id: "e1",
    candidate: "candidates/e1",
    ref: "aaaaaaa1",
    verifier_id: "v1",
    promoted_at: at(36),
  });
  await writeJson(".ml-ralph/budget/gpu-jobs/job_1.json", {
    job_id: "job_1",
    run_id: "r",
    gpus: 1,
    pid: 1,
    started_at: T0 + 12 * 60_000,
    last_seen: T0 + 18 * 60_000,
    ended_at: T0 + 18 * 60_000,
  });
  await writeFile(join(project, ".ml-ralph/budget/gpu-jobs/torn.json"), "{");
  await writeSubmissions(project, [submission({ public_score: 0.905 })], env);
}

const submission = (extra: Partial<Submission> = {}): Submission => ({
  ts: at(40),
  competition: "playground-series-s6e11",
  eval_id: "e1",
  sha: "aaaaaaa1",
  search_score: 0.91,
  public_score: null,
  private_score: null,
  kaggle_ref: "1",
  status: "complete",
  description: "ml-ralph e1 aaaaaaa [mlr:x]",
  ...extra,
});

async function snap(): Promise<Snapshot> {
  const result = await takeSnapshot(project, env, new Date(at(60)));
  if (!result.ok) throw new Error(result.error);
  return result.snapshot;
}

describe("snapshot", () => {
  test("collects status, results, events, GPU jobs and submissions", async () => {
    await fixture();
    const s = await snap();
    expect(s.name).toBe("S6E11 fraud");
    expect(s.taken_at).toBe(at(60));
    expect(s.results.evals.map((e) => e.eval_id)).toEqual(["e3", "e2", "e1"]);
    expect(s.results.incumbent?.eval_id).toBe("e1");
    expect(s.events).toHaveLength(EVENTS.length);
    expect(s.gpu_jobs.map((j) => j.job_id)).toEqual(["job_1"]);
    expect(s.submissions[0]?.public_score).toBe(0.905);
    expect(parseSnapshot(JSON.parse(JSON.stringify(s))).ok).toBe(true);
  });

  test("is named after the directory without a PRD", async () => {
    const s = await snap();
    expect(s.name).toBe(project.split("/").at(-1) as string);
    expect(s.events).toEqual([]);
  });

  test("is refused inside a research session: it carries Kaggle scores", async () => {
    const result = await takeSnapshot(project, {
      ...env,
      [ITERATION_ENV]: "1",
    });
    expect(result.ok).toBe(false);
  });

  test("parseSnapshot names what is wrong", () => {
    expect(parseSnapshot([]).ok).toBe(false);
    const bad = parseSnapshot({ version: 1, name: "x", events: {} });
    expect(bad.ok ? "" : bad.error).toContain("status, results, events");
  });
});

describe("board data", () => {
  test("scores, lanes, ideas and merges come from runner records", async () => {
    await fixture();
    const run = deriveRun(await snap());
    expect(run.evals.map((e) => [e.eval_id, e.worker])).toEqual([
      ["e1", 1],
      ["e2", 2],
      ["e3", null],
    ]);
    // The agent claimed 0.99 for e2; the runner scored 0.89
    expect(run.evals.find((e) => e.eval_id === "e2")?.mean).toBe(0.89);
    expect(run.promoted).toEqual([
      { t: T0 + 36 * 60_000, score: 0.91, eval_id: "e1" },
    ]);
    expect(run.merges).toEqual([{ t: T0 + 35 * 60_000, iteration: 1 }]);
    expect(run.lanes.map((l) => l.worker)).toEqual([1, 2]);
    const w1 = run.lanes[0]?.segments ?? [];
    expect(w1.map((s) => [s.phase, s.end])).toEqual([
      ["UNDERSTAND", T0 + 10 * 60_000],
      ["EXECUTE", T0 + 30 * 60_000],
    ]);
    expect(run.gpu_jobs).toHaveLength(1);
    const ideas = run.ideas.map((r) => [
      r.hypothesis_id,
      r.eval?.eval_id ?? null,
    ]);
    expect(ideas).toEqual([
      ["h3", null],
      ["h1", "e1"],
      ["h2", "e2"],
      [null, "e3"],
    ]);
    const h2 = run.ideas.find((r) => r.hypothesis_id === "h2");
    expect(h2?.runner).toBe("rejected: below incumbent");
    expect(h2?.agent).toBe("reject: no gain");
    // A live run's timeline reaches the snapshot; an idle one ends at its last record
    expect(run.t1).toBe(T0 + 50 * 60_000);
  });

  test("a single-worker run has one lane and no merges", async () => {
    await writeJson(".ml-ralph/eval/contract.json", CONTRACT);
    await writeFile(
      join(project, ".ml-ralph/log.jsonl"),
      [
        { ts: at(0), type: "phase", phase: "UNDERSTAND", summary: "s" },
        {
          ts: at(5),
          type: "budget_status",
          run_id: "r",
          iteration: 1,
          usd_spent: 1,
          elapsed_minutes: 5,
        },
        { ts: at(6), type: "phase", phase: "EXECUTE", summary: "s" },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const run = deriveRun(await snap());
    expect(run.lanes).toHaveLength(1);
    expect(run.lanes[0]?.worker).toBeNull();
    expect(run.lanes[0]?.segments.at(-1)?.end).toBe(run.t1);
    expect(run.merges).toEqual([]);
  });
});

describe("board page", () => {
  test("renders a tab per run with the charts and tables", async () => {
    await fixture();
    const s = await snap();
    const html = renderBoard(
      [s, { ...s, name: "Second <run>" }],
      new Date(at(61)),
    );
    expect(html).toStartWith("<!doctype html>");
    expect(html).toContain('id="tab0" checked');
    expect(html).toContain("Second &lt;run&gt;");
    expect(html).not.toContain("<script");
    expect(html.match(/class="dot w1"/g)).toHaveLength(2);
    expect(html.match(/class="kaggle"/g)).toHaveLength(2);
    expect(html).toContain('class="incumbent"');
    expect(html).toContain('class="merge"');
    expect(html).toContain('class="gpu"');
    expect(html).toContain("dart &lt;boosting&gt;");
    expect(html).toContain("0.9050");
  });

  test("a long idle stretch is collapsed by default, with a toggle back to real time", async () => {
    await fixture();
    const s = await snap();
    const later = (h: number) => new Date(T0 + h * 3_600_000).toISOString();
    const resumed = {
      ...s,
      events: [
        ...s.events,
        {
          ts: later(30),
          type: "phase",
          worker: 1,
          phase: "EXECUTE",
          summary: "run 2",
        },
        {
          ts: later(31),
          type: "budget_status",
          worker: 1,
          run_id: "r2",
          iteration: 1,
        },
      ],
    } as unknown as Snapshot;
    const html = renderBoard([resumed]);
    expect(html).toContain('id="collapse0" checked');
    expect(html).toContain("Collapse idle periods (29.");
    expect(html).toContain('class="t-compact"');
    expect(html).toContain('class="t-real"');
    expect(html.match(/class="gap"/g)).toHaveLength(2);
    expect(html).not.toContain("<script");
    // Without a gap there is one set of charts and no toggle
    expect(renderBoard([s])).not.toContain('class="collapse"');
  });

  test("an empty project still renders", async () => {
    const html = renderBoard([await snap()]);
    expect(html).toContain("No runner-scored eval yet.");
    expect(html).toContain("No hypothesis or eval yet.");
    expect(html).toContain("Nothing submitted to Kaggle yet");
  });

  test("buildBoard reads snapshot files and project directories", async () => {
    await fixture();
    const file = join(configHome, "s.json");
    await Bun.write(file, JSON.stringify(await snap()));
    const out = join(configHome, "board.html");
    const result = await buildBoard([file, project], out, env);
    expect(result.ok && result.runs).toEqual(["S6E11 fraud", "S6E11 fraud"]);
    expect(await Bun.file(out).text()).toContain('id="tab1"');

    expect((await buildBoard([], out, env)).ok).toBe(false);
    await Bun.write(file, "{");
    const broken = await buildBoard([file], out, env);
    expect(broken.ok ? "" : broken.error).toContain("not a readable JSON file");
    await Bun.write(file, "{}");
    const foreign = await buildBoard([file], out, env);
    expect(foreign.ok ? "" : foreign.error).toContain(
      "not an ml-ralph snapshot",
    );
  });
});

describe("Kaggle submission listing", () => {
  test("parses quoted CSV", () => {
    expect(parseCsv('a,"b,c","d ""e"""\r\n1,2,3\n\n')).toEqual([
      ["a", "b,c", 'd "e"'],
      ["1", "2", "3"],
    ]);
  });

  test("reads the columns by name and normalises the status", () => {
    const csv = [
      "ref,fileName,date,description,status,publicScore,privateScore",
      '7,s.csv,d,"ml-ralph e1, [mlr:x]",SubmissionStatus.COMPLETE,0.91,',
      "8,s.csv,d,other,SubmissionStatus.PENDING,,",
      "9,s.csv,d,bad,SubmissionStatus.ERROR,,",
    ].join("\n");
    expect(parseSubmissionList(csv)).toEqual([
      {
        ref: "7",
        description: "ml-ralph e1, [mlr:x]",
        status: "complete",
        public_score: 0.91,
        private_score: null,
      },
      {
        ref: "8",
        description: "other",
        status: "pending",
        public_score: null,
        private_score: null,
      },
      {
        ref: "9",
        description: "bad",
        status: "error",
        public_score: null,
        private_score: null,
      },
    ]);
    expect(parseSubmissionList("")).toEqual([]);
    expect(parseSubmissionList("a,b\n1,2")).toEqual([]);
  });
});

const STUB = `#!/bin/sh
echo "$*" >> "$KAGGLE_LOG"
if [ "$2" = "submit" ]; then
  prev=""
  for a in "$@"; do
    if [ "$prev" = "-m" ]; then printf '%s' "$a" > "$KAGGLE_STATE"; fi
    prev="$a"
  done
  [ -n "$KAGGLE_REFUSE" ] && { echo "403 rules not accepted" >&2; exit 1; }
  exit 0
fi
if [ "$2" = "submissions" ]; then
  [ -n "$KAGGLE_LIST_FAIL" ] && { echo "401" >&2; exit 1; }
  echo 'ref,fileName,date,description,status,publicScore,privateScore'
  [ -f "$KAGGLE_STATE" ] && printf '42,s.csv,d,"%s",%s,0.905,0.9\\n' "$(cat "$KAGGLE_STATE")" "\${KAGGLE_STATUS:-SubmissionStatus.COMPLETE}"
  exit 0
fi
exit 2
`;

describe("submit", () => {
  let kaggle: string;
  let firstSha: string;

  const git = async (...args: string[]) => {
    const r = await runGit(project, [
      "-c",
      "user.email=t@t",
      "-c",
      "user.name=t",
      "-c",
      "commit.gpgsign=false",
      ...args,
    ]);
    if (r.code !== 0) throw new Error(r.err);
    return r.out.trim();
  };

  beforeEach(async () => {
    kaggle = join(configHome, "kaggle");
    await writeFile(kaggle, STUB);
    await chmod(kaggle, 0o755);
    env = {
      ...env,
      KAGGLE_LOG: join(configHome, "kaggle.log"),
      KAGGLE_STATE: join(configHome, "kaggle.state"),
    };
    await git("init", "-q");
    await writeFile(join(project, "answer.csv"), "id,y\n1,0.1\n");
    await git("add", "-A");
    await git("commit", "-q", "-m", "first");
    firstSha = await git("rev-parse", "HEAD");
    await writeFile(join(project, "answer.csv"), "id,y\n1,0.2\n");
    await git("commit", "-qam", "second");
    await scoredEval("e1", 0.91, firstSha);
    await mkdir(join(project, ".ml-ralph"), { recursive: true });
    await writeIncumbent({
      eval_id: "e1",
      candidate: "candidates/e1",
      ref: firstSha,
      verifier_id: "v1",
      promoted_at: at(36),
    });
  });

  const options = (extra: Parameters<typeof submitIncumbent>[1] = {}) => ({
    env,
    kaggleBin: kaggle,
    waitMs: 2_000,
    pollMs: 10,
    competition: "playground-series-s6e11",
    build:
      'cp answer.csv "$ML_RALPH_SUBMISSION" && test -d "$ML_RALPH_PROJECT_DIR/.ml-ralph"',
    ...extra,
  });

  test("builds the incumbent at its commit, submits it and records the scores", async () => {
    const result = await submitIncumbent(
      project,
      options({ message: "first try" }),
    );
    if (!result.ok) throw new Error(result.error);
    expect(await Bun.file(result.file).text()).toBe("id,y\n1,0.1\n");
    expect(result.submission).toMatchObject({
      competition: "playground-series-s6e11",
      eval_id: "e1",
      sha: firstSha,
      search_score: 0.91,
      public_score: 0.905,
      private_score: 0.9,
      kaggle_ref: "42",
      status: "complete",
    });
    expect(result.submission?.description).toEndWith(" first try");
    expect(await readSubmissions(project, env)).toHaveLength(1);
    // The build ran in a worktree that is gone again
    expect(await git("worktree", "list")).not.toContain(".worktree");
    // The project and build are remembered
    expect(await readSubmitConfig(project, env)).toEqual({
      competition: "playground-series-s6e11",
      build: options().build,
    });
    const again = await submitIncumbent(project, {
      env,
      kaggleBin: kaggle,
      waitMs: 0,
      pollMs: 10,
    });
    expect(again.ok).toBe(true);
    expect(await readSubmissions(project, env)).toHaveLength(2);
  });

  test("a dry run builds the file and sends nothing", async () => {
    const result = await submitIncumbent(project, options({ dryRun: true }));
    expect(result.ok && result.submission).toBeNull();
    expect(await Bun.file(env.KAGGLE_LOG as string).exists()).toBe(false);
  });

  test("a pending submission is filled in by refresh", async () => {
    const pending = await submitIncumbent(
      project,
      options({
        env: { ...env, KAGGLE_STATUS: "SubmissionStatus.PENDING" },
        waitMs: 30,
      }),
    );
    expect(pending.ok && pending.submission?.status).toBe("pending");
    const refreshed = await refreshSubmissions(project, {
      env,
      kaggleBin: kaggle,
    });
    expect(refreshed.ok && refreshed.updated).toBe(1);
    expect((await readSubmissions(project, env))[0]?.public_score).toBe(0.905);
    const failing = await refreshSubmissions(project, {
      env: { ...env, KAGGLE_LIST_FAIL: "1" },
      kaggleBin: kaggle,
    });
    expect(failing.ok).toBe(true);
  });

  test("refuses what it cannot do", async () => {
    const first = await submitIncumbent(project, { env, kaggleBin: kaggle });
    expect(first.ok ? "" : first.error).toContain("--competition");

    const inside = await submitIncumbent(
      project,
      options({ env: { ...env, [ITERATION_ENV]: "1" } }),
    );
    expect(inside.ok).toBe(false);
    expect(
      (
        await refreshSubmissions(project, {
          env: { ...env, [ITERATION_ENV]: "1" },
        })
      ).ok,
    ).toBe(false);

    const failing = await submitIncumbent(
      project,
      options({ build: "exit 3" }),
    );
    expect(failing.ok ? "" : failing.error).toContain("exit 3");
    // A build that failed is not remembered
    expect(await readSubmitConfig(project, env)).toEqual({});
    const silent = await submitIncumbent(project, options({ build: "true" }));
    expect(silent.ok ? "" : silent.error).toContain("did not write");
    const refused = await submitIncumbent(
      project,
      options({ env: { ...env, KAGGLE_REFUSE: "1" } }),
    );
    expect(refused.ok ? "" : refused.error).toContain("403 rules not accepted");
    const missing = await submitIncumbent(
      project,
      options({ kaggleBin: join(configHome, "nope") }),
    );
    expect(missing.ok).toBe(false);

    await writeIncumbent({
      eval_id: "e1",
      candidate: "c",
      ref: "0".repeat(40),
      verifier_id: "v",
      promoted_at: at(1),
    });
    const badRef = await submitIncumbent(project, options());
    expect(badRef.ok ? "" : badRef.error).toContain("could not check out");
    await rm(await incumbentFile(project));
    const none = await submitIncumbent(project, options());
    expect(none.ok ? "" : none.error).toContain("no incumbent");
  });
});

describe("CLI", () => {
  const cli = (command: string, ...args: string[]) =>
    runControlCommand(command, [...args, "--project", project], configHome);

  test("snapshot, board and submit", async () => {
    await fixture();
    const before = process.env.XDG_CONFIG_HOME;
    process.env.XDG_CONFIG_HOME = configHome;
    try {
      const printed = await cli("snapshot");
      expect(JSON.parse(printed.stdout).name).toBe("S6E11 fraud");
      const written = await cli("snapshot", "--out", "s.json");
      expect(written.stdout).toContain(join(configHome, "s.json"));
      const board = await cli("board", "s.json", "--out", "b.html");
      expect(board.stdout).toContain("Board with S6E11 fraud");
      expect((await cli("board", "--out", "c.html")).code).toBe(0);
      expect((await cli("board", "missing.json")).code).toBe(1);
      const refresh = await cli("submit", "--refresh");
      expect(refresh.stdout).toContain("0 submission(s) scored");
      expect((await cli("submit", "--refresh", "--json")).code).toBe(0);
      const submit = await cli("submit");
      expect(submit.stderr).toContain("--competition");
      expect((await cli("submit", "--help")).stdout).toContain(
        "$ML_RALPH_SUBMISSION",
      );
    } finally {
      if (before === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = before;
    }
  });
});
