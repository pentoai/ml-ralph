import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentBinDir, createAgentBin, pathWithBin } from "./agent-bin.ts";

const run = (cmd: string[]) => {
  const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString().trim() };
};

describe("createAgentBin", () => {
  test("ml-ralph and bunx @pentoai/ml-ralph run the given CLI; other bunx calls go to bun x", async () => {
    const stubs = await mkdtemp(join(tmpdir(), "ml-ralph-agent-bin-test-"));
    const bun = join(stubs, "it's bun");
    await writeFile(bun, '#!/bin/sh\necho "$@"\n', { mode: 0o755 });
    const dir = await createAgentBin(bun, "/opt/ml ralph/index.tsx");

    expect(run([join(dir, "ml-ralph"), "eval", "a b"]).out).toBe(
      "/opt/ml ralph/index.tsx eval a b",
    );
    expect(
      run([join(dir, "bunx"), "@pentoai/ml-ralph@0.4.37", "log", "x"]).out,
    ).toBe("/opt/ml ralph/index.tsx log x");
    expect(run([join(dir, "bunx"), "@pentoai/ml-ralph", "job"]).out).toBe(
      "/opt/ml ralph/index.tsx job",
    );
    expect(run([join(dir, "bunx"), "cowsay", "hi"]).out).toBe("x cowsay hi");
  });

  test("the shared directory runs this installation's CLI", async () => {
    const dir = await agentBinDir();
    expect(await agentBinDir()).toBe(dir);
    const manual = run([join(dir, "ml-ralph"), "manual"]);
    expect(manual.code).toBe(0);
    expect(manual.out).toContain("ml-ralph");
  });
});

test("pathWithBin puts the directory first", () => {
  expect(pathWithBin("/bin-dir", "/usr/bin:/bin")).toBe(
    "/bin-dir:/usr/bin:/bin",
  );
  expect(pathWithBin("/bin-dir", undefined)).toBe("/bin-dir");
});
