import { describe, expect, test } from "bun:test";
import {
  bootstrapScript,
  killCommandLine,
  runCommandLine,
  setupCommandLine,
} from "./scripts.ts";

/** bash -n: the script parses */
function parses(script: string): string {
  const r = Bun.spawnSync(["bash", "-n"], {
    stdin: Buffer.from(script),
    stderr: "pipe",
  });
  return r.exitCode === 0 ? "ok" : r.stderr.toString();
}

/** The body of a script the bootstrap installs */
function installed(script: string, name: string): string {
  const start = script.indexOf(`/usr/local/bin/${name}.new <<'ML_RALPH_EOF'\n`);
  const from = script.indexOf("\n", start) + 1;
  return script.slice(from, script.indexOf("ML_RALPH_EOF\n", from));
}

describe("pod scripts", () => {
  const boot = bootstrapScript(7, "/home/me/my project");

  test("the bootstrap and the scripts it installs are valid bash", () => {
    expect(parses(boot)).toBe("ok");
    for (const name of [
      "ml-ralph-run",
      "ml-ralph-watchdog",
      "ml-ralph-setup",
    ]) {
      const body = installed(boot, name);
      expect(body).toStartWith("#!/bin/bash\n");
      expect(parses(body)).toBe("ok");
    }
  });

  test("the watchdog starts with the idle minutes and holds nothing of the SSH session", () => {
    expect(boot).toContain(
      "then setsid nohup /usr/local/bin/ml-ralph-watchdog 7 >/dev/null 2>&1 < /dev/null & fi",
    );
    expect(installed(boot, "ml-ralph-watchdog")).toContain(
      "runpodctl stop pod",
    );
  });

  test("the project path links to its mirror on the volume, quoted", () => {
    expect(boot).toContain(
      "ln -s '/workspace/ml-ralph-mirror/home/me/my project' '/home/me/my project'",
    );
  });

  test("command lines quote every word", () => {
    expect(
      runCommandLine("t", "/p q", { A: "x y" }, ["sh", "-c", "echo 'hi'"]),
    ).toBe(
      "'ml-ralph-run' 't' '/p q' 'A=x y' '--' 'sh' '-c' 'echo '\\''hi'\\'''",
    );
    expect(killCommandLine("t")).toContain("kill -TERM -- -");
    expect(setupCommandLine("/p")).toBe("'ml-ralph-setup' '/p' ''");
  });
});

test.skipIf(!Bun.which("setsid"))(
  "ml-ralph-run runs the command in its cwd with the env, records then clears its pid, and keeps the exit code",
  async () => {
    const boot = bootstrapScript(7, "/p");
    const body = installed(boot, "ml-ralph-run")
      .replaceAll("/tmp/ml-ralph-exec", "$EXEC")
      .replaceAll("/workspace/ml-ralph-cache", "$EXEC/cache");
    const dir = (await import("node:os")).tmpdir();
    const exec = `${dir}/rp-run-${Date.now()}`;
    const r = Bun.spawnSync(
      [
        "bash",
        "-c",
        body,
        "ml-ralph-run",
        "tok",
        dir,
        "GREETING=hi there",
        "--",
        "sh",
        "-c",
        'echo "$GREETING from $(pwd) cache $ML_RALPH_CACHE_DIR"; ls "$EXEC"; exit 4',
      ],
      { env: { ...process.env, EXEC: exec }, stdout: "pipe", stderr: "pipe" },
    );
    expect(r.exitCode).toBe(4);
    // No GPU here: the usage line still comes, with zeros for the GPU
    expect(r.stderr.toString()).toMatch(
      /^\[pod-usage\] \{"wall_s":\d+,"gpu_util_mean":0\.0,"gpu_util_max":0,"gpu_mem_peak_mib":0,"gpu_mem_total_mib":0,"cpu_load_mean":[\d.]+,"vcpus":[\d.]+\}\n$/m,
    );
    const out = r.stdout.toString();
    expect(out).toContain("hi there from");
    expect(out).toContain("tok.pid");
    const { readdirSync } = await import("node:fs");
    expect(out).toContain(`cache ${exec}/cache`);
    expect(readdirSync(exec).sort()).toEqual(["cache", "last-active"]);
  },
);
