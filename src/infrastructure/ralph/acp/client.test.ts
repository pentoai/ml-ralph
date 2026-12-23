/** The ACP client and its translation to claude's stream-json, against a stub agent process */

import { describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { parseStreamLine } from "../stream-parse.ts";
import {
  type AcpOptions,
  permissionOption,
  probeAcp,
  runAcp,
} from "./client.ts";
import { AcpEvents } from "./events.ts";

const STUB = Bun.fileURLToPath(
  import.meta.resolve("../../../../tests/fixtures/stub-acp.ts"),
);

const options = (
  mode: string,
  extra: Partial<AcpOptions> = {},
): AcpOptions => ({
  argv: [process.execPath, STUB],
  cwd: tmpdir(),
  env: { ...process.env, STUB_ACP: mode },
  allow: () => true,
  ...extra,
});

async function run(mode: string, extra: Partial<AcpOptions> = {}) {
  const lines: Record<string, unknown>[] = [];
  const result = await runAcp(
    options(mode, { onLine: (l) => lines.push(JSON.parse(l)), ...extra }),
    "do it",
  );
  return { result, lines };
}
const failure = async (mode: string, extra: Partial<AcpOptions> = {}) => {
  const { result } = await run(mode, extra);
  if (result.ok) throw new Error("expected a failure");
  return result.failure;
};

describe("runAcp", () => {
  test("prints the turn as claude's stream-json, including text sent after the response", async () => {
    const { result, lines } = await run("ok");
    expect(result).toEqual({ ok: true });
    expect(lines.at(-1)).toEqual({
      type: "result",
      result: "done <iteration_complete>",
      is_error: false,
      total_cost_usd: 0.5,
    });
    const events = lines.flatMap(
      (l) => parseStreamLine(JSON.stringify(l), null).outputs,
    );
    expect(events.map((e) => [e.type, e.content])).toEqual([
      ["tool_call", "echo hi"],
      ["tool_result", "success"],
      ["text", "done <iteration_complete>"],
    ]);
    // The permission request repeated the call with an empty input: not printed again
    expect(events[0]?.toolName).toBe("Bash");
  });

  test("a refused permission is answered with the reject option", async () => {
    const { lines } = await run("ok", { allow: () => false });
    expect(JSON.stringify(lines)).toContain('"is_error":true');
  });

  test("a quota error is a usage limit, retried a minute after the reset it states", async () => {
    const f = await failure("limit");
    expect(f.class).toBe("usage_limit");
    const inMinutes = ((f.reset_at ?? 0) - Date.now()) / 60_000;
    expect(inMinutes).toBeGreaterThan(59);
    expect(inMinutes).toBeLessThan(62);
  });

  test("silence with no tool running counts as a usage limit", async () => {
    const f = await failure("silent", { stallMs: 200 });
    expect(f.class).toBe("usage_limit");
    expect(f.message).toContain("no output");
  });

  test("every other bad end is an error that says what happened", async () => {
    const said = await Promise.all(
      ["error", "empty", "refusal", "exit", "v9"].map(async (m) => {
        const f = await failure(m);
        expect(f.class).toBe("error");
        return f.message;
      }),
    );
    expect(said[0]).toContain("bad model");
    expect(said[1]).toContain("without doing anything");
    expect(said[2]).toContain("refusal");
    expect(said[3]).toContain("exited with code 3: boom");
    expect(said[4]).toContain("speaks ACP 9");
  });

  test("a veto ends the turn", async () => {
    const f = await failure("hidden", { veto: (e) => e.unseen });
    expect(f.message).toBe("execute (run something)");
  });
});

describe("probeAcp", () => {
  test("tells ready, signed out, hanging and missing agents apart", async () => {
    const [ready, out, hang, missing] = await Promise.all([
      probeAcp(options("ok")),
      probeAcp(options("signed-out")),
      probeAcp(options("hang", { startMs: 700 })),
      probeAcp(options("ok", { argv: ["/nonexistent/agent"] })),
    ]);
    expect(ready).toEqual({ ok: true });
    expect(out).toMatchObject({ ok: false, failure: { class: "auth" } });
    expect(JSON.stringify(hang)).toContain("did not start a session");
    expect(missing).toMatchObject({ ok: false, failure: { class: "error" } });
  });
});

describe("AcpEvents", () => {
  const inputs = (lines: string[]) =>
    lines
      .map((l) => JSON.parse(l))
      .filter((l) => l.type === "assistant")
      .map((l) => l.message.content[0].input);

  test("prints a call again when its input changes, so the guards see the final one", () => {
    const events = new AcpEvents();
    const report = (rawInput: object) =>
      events.tool({ toolCallId: "a", kind: "read", rawInput });
    expect(inputs(report({}))).toEqual([]);
    expect(inputs(report({ path: "a.csv" }))).toEqual([
      { path: "a.csv", file_path: "a.csv" },
    ]);
    expect(report({ path: "a.csv" })).toEqual([]);
    expect(inputs(report({ path: "b.csv" }))).toHaveLength(1);
  });

  test("paths from locations and diffs are part of the input", () => {
    const [input] = inputs(
      new AcpEvents().tool({
        toolCallId: "a",
        kind: "edit",
        locations: [{ path: "/p/x" }],
        content: [{ type: "diff", path: "/p/y" }],
      }),
    );
    expect(input).toEqual({ file_path: "/p/x", paths: ["/p/x", "/p/y"] });
  });

  test("pi's commands are read from the title; its tool name is not a command", () => {
    const events = new AcpEvents({ titledCommands: true });
    const call = { toolCallId: "a", kind: "execute" };
    expect(inputs(events.tool({ ...call, title: "bash" }))).toEqual([]);
    expect(inputs(events.tool({ ...call, title: "cat x" }))).toEqual([
      { command: "cat x", title: "cat x" },
    ]);
    events.tool({ ...call, status: "completed" });
    expect(events.unseen).toBeNull();
    // Without the option a title is only a description
    const other = new AcpEvents();
    other.tool({ ...call, title: "cat x", status: "completed" });
    expect(other.unseen).toBe("execute (cat x)");
  });

  test("records the first finished tool that is not read-only", () => {
    const events = new AcpEvents();
    const done = { status: "completed", rawInput: { path: "x" } };
    events.tool({ toolCallId: "a", kind: "read", ...done });
    events.tool({ toolCallId: "b", kind: "edit", ...done, status: "failed" });
    expect(events.wrote).toBeNull();
    events.tool({ toolCallId: "c", kind: "edit", title: "x", ...done });
    expect(events.wrote).toBe("edit (x)");
  });

  test("ignores malformed updates", () => {
    const events = new AcpEvents();
    for (const u of [null, 1, {}, { sessionUpdate: "tool_call" }])
      expect(events.update(u)).toEqual([]);
    expect(events.active).toBe(false);
  });
});

test("permissionOption prefers a lasting yes, a single no, and cancels when neither is offered", () => {
  const all = [
    "allow_once",
    "allow_always",
    "reject_always",
    "reject_once",
  ].map((kind) => ({ kind, optionId: kind }));
  expect(permissionOption(all, true)).toBe("allow_always");
  expect(permissionOption(all, false)).toBe("reject_once");
  expect(permissionOption(undefined, true)).toBeNull();
});
