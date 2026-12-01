import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runGit } from "../ralph/git.ts";
import { initRalph } from "../ralph/init.ts";
import { approvePrd, checkSetup, setHoldoutPath } from "./setup.ts";

const CONTRACT = {
  primary_metric: "auc",
  direction: "max",
  search_split: "cv",
  seeds: [0],
  protocol: "p",
  success_threshold: 0.9,
  holdout_gap_threshold: 0.02,
  eval_timeout_seconds: 30,
  baseline_score: 0.5,
};
const PRD = {
  project: "p",
  status: "draft",
  problem: "predict y",
  goal: "auc 0.9",
  success_criteria: ["auc >= 0.9"],
};

let project: string;
let configHome: string;
let env: Record<string, string>;
const found = { which: () => "/usr/bin/claude" };

const check = async (which: () => string | null = found.which) =>
  checkSetup(project, { env, which });
const statusOf = async (id: string) =>
  (await check()).checks.find((c) => c.id === id)?.status;
const writeJson = (rel: string, value: unknown) =>
  writeFile(join(project, rel), JSON.stringify(value));

async function complete() {
  await initRalph({ projectPath: project });
  await writeJson(".ml-ralph/prd.json", PRD);
  await mkdir(join(project, ".ml-ralph/eval"), { recursive: true });
  await writeJson(".ml-ralph/eval/contract.json", CONTRACT);
  await writeFile(join(project, ".ml-ralph/eval/evaluate.py"), "print(1)\n");
  await runGit(project, ["init", "-q"]);
  await runGit(project, ["add", "-A"]);
  await runGit(project, [
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "-m",
    "baseline",
  ]);
}

beforeEach(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-setup-")));
  configHome = await mkdtemp(join(tmpdir(), "ml-ralph-config-"));
  env = { XDG_CONFIG_HOME: configHome };
});

afterEach(async () => {
  await rm(project, { recursive: true, force: true });
  await rm(configHome, { recursive: true, force: true });
});

describe("checkSetup", () => {
  test("an empty directory is not ready, and the next step is to init", async () => {
    const report = await check();
    expect(report.ready).toBe(false);
    expect(report.checks[0]).toMatchObject({
      id: "initialized",
      status: "missing",
    });
    expect(report.next_step).toContain("ml-ralph init");
  });

  test("names the missing claude CLI", async () => {
    const report = await check(() => null);
    expect(report.checks.find((c) => c.id === "claude_cli")?.status).toBe(
      "missing",
    );
  });

  test("a complete project is ready once approved; holdout and budget are warnings, not blockers", async () => {
    await complete();
    let report = await check();
    expect(
      report.checks.filter((c) => c.status === "missing").map((c) => c.id),
    ).toEqual(["prd_approved"]);
    expect(report.next_step).toContain("ml-ralph approve");

    expect(await approvePrd(project)).toEqual({ ok: true, already: false });
    report = await check();
    expect(report.ready).toBe(true);
    expect(
      report.checks.filter((c) => c.status === "warning").map((c) => c.id),
    ).toEqual(["holdout", "budget"]);
    expect(report.next_step).toContain("ml-ralph start");
  });

  test("an invalid contract names the field at fault", async () => {
    await complete();
    await writeJson(".ml-ralph/eval/contract.json", {
      ...CONTRACT,
      direction: "up",
      baseline_score: undefined,
    });
    const contract = (await check()).checks.find(
      (c) => c.id === "eval_contract",
    );
    expect(contract?.status).toBe("missing");
    expect(contract?.detail).toContain("direction");
    expect(contract?.detail).toContain("baseline_score is required");
  });

  test("a project without a commit is not ready", async () => {
    await initRalph({ projectPath: project });
    expect(await statusOf("git")).toBe("missing");
  });

  test("an invalid budget cap blocks; a valid one is listed", async () => {
    await complete();
    await writeJson(".ml-ralph/config.json", { max_usd: -1 });
    expect(await statusOf("budget")).toBe("missing");
    await writeJson(".ml-ralph/config.json", { max_usd: 25 });
    const budget = (await check()).checks.find((c) => c.id === "budget");
    expect(budget).toMatchObject({ status: "ok", detail: "caps: max_usd=25" });
  });
});

describe("approvePrd", () => {
  test("refuses, listing every gap, until the PRD and the contract are complete", async () => {
    expect((await approvePrd(project)).ok).toBe(false);
    await initRalph({ projectPath: project, name: "p" });
    const result = await approvePrd(project);
    expect(result.ok).toBe(false);
    const error = result.ok ? "" : result.error;
    expect(error).toContain("problem is empty");
    expect(error).toContain("evaluate.py does not exist");
    expect(error).toContain("contract.json does not exist");
    const prd = JSON.parse(
      await readFile(join(project, ".ml-ralph/prd.json"), "utf8"),
    );
    expect(prd.status).toBe("draft");
  });

  test("sets only the status and is idempotent", async () => {
    await complete();
    await writeJson(".ml-ralph/prd.json", { ...PRD, custom: { kept: true } });
    expect(await approvePrd(project)).toEqual({ ok: true, already: false });
    expect(await approvePrd(project)).toEqual({ ok: true, already: true });
    const prd = JSON.parse(
      await readFile(join(project, ".ml-ralph/prd.json"), "utf8"),
    );
    expect(prd).toEqual({ ...PRD, status: "approved", custom: { kept: true } });
  });
});

describe("setHoldoutPath", () => {
  const configFile = () => join(configHome, "ml-ralph/config.json");

  test("stores the path for this project and keeps other entries", async () => {
    await complete();
    const holdout = join(configHome, "holdout.csv");
    await writeFile(holdout, "x\n");
    await mkdir(join(configHome, "ml-ralph"), { recursive: true });
    await writeFile(
      configFile(),
      JSON.stringify({ projects: { "/other": { holdout_path: "/o" } }, k: 1 }),
    );
    expect(await setHoldoutPath(project, holdout, env)).toEqual({ ok: true });
    const config = JSON.parse(await readFile(configFile(), "utf8"));
    expect(config.k).toBe(1);
    expect(config.projects["/other"]).toEqual({ holdout_path: "/o" });
    expect(config.projects[project]).toEqual({ holdout_path: holdout });
    expect(await statusOf("holdout")).toBe("ok");
  });

  test("refuses a relative path, a missing path and a path inside the project, leaving the config as it was", async () => {
    await complete();
    expect((await setHoldoutPath(project, "data/holdout.csv", env)).ok).toBe(
      false,
    );
    const missing = await setHoldoutPath(project, "/no/such/holdout", env);
    expect(missing.ok).toBe(false);
    expect(missing.ok ? "" : missing.error).not.toContain("/no/such/holdout");
    expect(await Bun.file(configFile()).exists()).toBe(false);

    const good = join(configHome, "holdout.csv");
    await writeFile(good, "x\n");
    await setHoldoutPath(project, good, env);
    const before = await readFile(configFile(), "utf8");
    const inside = await setHoldoutPath(
      project,
      join(project, ".ml-ralph/prd.json"),
      env,
    );
    expect(inside.ok ? "" : inside.error).toContain(
      "inside the project directory",
    );
    expect(await readFile(configFile(), "utf8")).toBe(before);
  });
});
