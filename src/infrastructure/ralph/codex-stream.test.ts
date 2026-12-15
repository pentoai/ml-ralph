/**
 * codex-stream: `codex exec --json` events become the claude stream-json
 * lines the runner parses, so the StreamEvent kinds, the result markers and
 * the holdout guard behave the same for both agents.
 */

import { describe, expect, test } from "bun:test";
import { claudeLines, codexLines } from "./codex-stream.ts";
import { type HoldoutNeedles, holdoutNeedles } from "./holdout-guard.ts";
import {
  parseStreamLine,
  type StreamEvent,
  type ToolCallRef,
} from "./stream-parse.ts";

const ev = (value: unknown) => JSON.stringify(value);
const item = (type: "item.started" | "item.completed", value: unknown) =>
  ev({ type, item: value });

/** Codex lines through the translator and the claude parser, as the runner does */
function run(lines: string[], needles: HoldoutNeedles = []) {
  const codex = codexLines();
  const outputs: StreamEvent[] = [];
  let last: ToolCallRef | null = null;
  let result = "";
  const access: string[] = [];
  for (const line of lines) {
    for (const l of codex.translate(line)) {
      const parsed = parseStreamLine(l, last, needles);
      last = parsed.lastToolCall;
      outputs.push(...parsed.outputs);
      if (parsed.result) result += parsed.result;
      if (parsed.holdoutAccess) access.push(parsed.holdoutAccess.toolName);
      expect(parsed.costUsd).toBeUndefined();
    }
  }
  return { outputs, result, access, fatalError: codex.fatalError };
}

describe("codexLines", () => {
  test("a command, a message and the turn's end map to tool call, tool result, text and a result with the markers", () => {
    const { outputs, result } = run([
      ev({ type: "thread.started", thread_id: "t" }),
      ev({ type: "turn.started" }),
      item("item.completed", { id: "r", type: "reasoning", text: "hmm" }),
      item("item.started", {
        id: "c1",
        type: "command_execution",
        command: "bash -lc ls",
        status: "in_progress",
      }),
      item("item.completed", {
        id: "c1",
        type: "command_execution",
        command: "bash -lc ls",
        aggregated_output: "a\n",
        exit_code: 0,
        status: "completed",
      }),
      item("item.completed", {
        id: "m",
        type: "agent_message",
        text: 'Done. <iteration_complete> <candidate_complete eval_id="eval-1">',
      }),
      ev({
        type: "turn.completed",
        usage: { input_tokens: 10, output_tokens: 2 },
      }),
    ]);
    expect(outputs.map((o) => o.type)).toEqual([
      "tool_call",
      "tool_result",
      "text",
    ]);
    expect(outputs[0]).toMatchObject({
      toolName: "Bash",
      content: "bash -lc ls",
      toolInput: { command: "bash -lc ls" },
    });
    expect(outputs[1]).toMatchObject({ content: "success", isError: false });
    expect(result).toContain("<iteration_complete>");
    expect(result).toContain('<candidate_complete eval_id="eval-1">');
  });

  test("a failed command, file change and MCP call are failed tool results", () => {
    const { outputs } = run([
      item("item.completed", {
        id: "c",
        type: "command_execution",
        command: "false",
        exit_code: 1,
        status: "completed",
      }),
      item("item.completed", {
        id: "f",
        type: "file_change",
        changes: [{ path: "/p/a.py", kind: "update" }],
        status: "failed",
      }),
      item("item.started", {
        id: "x",
        type: "mcp_tool_call",
        server: "s",
        tool: "t",
        arguments: { q: 1 },
        status: "in_progress",
      }),
      item("item.completed", {
        id: "x",
        type: "mcp_tool_call",
        server: "s",
        tool: "t",
        error: { message: "boom" },
        status: "completed",
      }),
      item("item.completed", {
        id: "w",
        type: "web_search",
        query: "grpo",
      }),
    ]);
    // A tool item seen only at completion still shows its call first
    expect(outputs.map((o) => `${o.type}:${o.toolName ?? o.content}`)).toEqual([
      "tool_call:Bash",
      "tool_result:failed",
      "tool_call:Edit",
      "tool_result:failed",
      "tool_call:mcp__s__t",
      "tool_result:failed",
      "tool_call:WebSearch",
      "tool_result:success",
    ]);
    expect(outputs[2]?.content).toBe("/p/a.py");
    expect(outputs[4]?.toolInput).toEqual({ q: 1 });
  });

  test("errors and a failed turn are error events; only the failed turn is kept as the cause", () => {
    const { outputs, fatalError } = run([
      ev({ type: "error", message: "Reconnecting... 1/5" }),
      item("item.completed", { id: "e", type: "error", message: "fallback" }),
      ev({ type: "turn.failed", error: { message: "401 Unauthorized" } }),
    ]);
    expect(outputs).toEqual([
      { type: "error", content: "Reconnecting... 1/5", isError: true },
      { type: "error", content: "fallback", isError: true },
      { type: "error", content: "401 Unauthorized", isError: true },
    ]);
    expect(fatalError).toBe("401 Unauthorized");
  });

  test("transient errors (reconnect notices, error items) are never kept as the cause", () => {
    const { outputs, fatalError } = run([
      ev({ type: "error", message: "Reconnecting... 1/5 (401 Unauthorized)" }),
      item("item.completed", { id: "e", type: "error", message: "fallback" }),
      ev({ type: "turn.completed" }),
    ]);
    expect(outputs.filter((o) => o.type === "error")).toHaveLength(2);
    expect(fatalError).toBeNull();
  });

  test("unknown event and item types are skipped, not fatal", () => {
    const { outputs, result } = run([
      ev({ type: "session.configured", model: "x" }),
      ev({ type: "item.updated", item: { id: "t", type: "todo_list" } }),
      item("item.completed", { id: "t", type: "todo_list", items: [] }),
      item("item.started", { id: "n", type: "new_kind_of_item" }),
      ev([1, 2]),
      "",
    ]);
    expect(outputs).toEqual([{ type: "text", content: "[1,2]" }]);
    expect(result).toBe("");
  });

  test("a known type with an unexpected shape is surfaced as text, and so is a non-JSON line", () => {
    const bad = ev({ type: "item.completed", item: "oops" });
    const badChanges = item("item.started", {
      id: "f",
      type: "file_change",
      changes: "nope",
    });
    const { outputs } = run([bad, badChanges, "plain stderr-ish text"]);
    expect(outputs).toEqual([
      { type: "text", content: bad },
      { type: "text", content: badChanges },
      { type: "text", content: "plain stderr-ish text" },
    ]);
  });

  test("an empty agent message adds nothing, and each turn's result holds only its own messages", () => {
    const codex = codexLines();
    const msg = (text: string) =>
      codex.translate(item("item.completed", { type: "agent_message", text }));
    expect(msg("")).toEqual([]);
    msg("one");
    expect(codex.translate(ev({ type: "turn.completed" }))).toEqual([
      ev({ type: "result", result: "one" }),
    ]);
    msg("two");
    expect(codex.translate(ev({ type: "turn.completed" }))).toEqual([
      ev({ type: "result", result: "two" }),
    ]);
  });

  test("the holdout guard flags a Codex command and file change that name the holdout", () => {
    const needles = holdoutNeedles("/sealed/holdout.csv");
    const { access } = run(
      [
        item("item.started", {
          id: "c",
          type: "command_execution",
          command: "bash -lc 'head ~/x; cat /sealed/holdout.csv'",
        }),
        item("item.completed", {
          id: "f",
          type: "file_change",
          changes: [{ path: "/sealed/holdout.csv", kind: "update" }],
          status: "completed",
        }),
        item("item.started", {
          id: "ok",
          type: "command_execution",
          command: "cat /sealed/holdout.csv-train",
        }),
      ],
      needles,
    );
    expect(access).toEqual(["Bash", "Edit"]);
  });

  test("a Codex tool call becomes the same assistant tool_use record claude prints, so any guard on tool calls (holdout, records) reads it unchanged", () => {
    const [line] = codexLines().translate(
      item("item.started", {
        id: "c",
        type: "command_execution",
        command: "cat ~/.config/ml-ralph/records/x/incumbent.json",
      }),
    );
    expect(JSON.parse(line as string)).toEqual({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id: "c",
            name: "Bash",
            input: {
              command: "cat ~/.config/ml-ralph/records/x/incumbent.json",
            },
          },
        ],
      },
    });
  });

  test("claudeLines passes claude's own lines through", () => {
    const lines = claudeLines();
    expect(lines.translate('{"type":"result"}')).toEqual(['{"type":"result"}']);
    expect(lines.fatalError).toBeNull();
  });
});
