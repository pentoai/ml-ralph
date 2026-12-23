#!/usr/bin/env bun
/**
 * An ACP agent for the tests. STUB_ACP picks what it does, each mode a
 * behaviour seen in a real agent (codex-acp, pi-acp, opencode).
 */
import { appendFileSync } from "node:fs";

const mode = process.env.STUB_ACP ?? "ok";
const send = (m: object) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
const update = (u: object) =>
  send({ method: "session/update", params: { sessionId: "s", update: u } });
const say = (text: string) =>
  update({
    sessionUpdate: "agent_message_chunk",
    content: { type: "text", text },
  });
const call = (u: object) =>
  update({ sessionUpdate: "tool_call_update", toolCallId: "c1", ...u });

let answered: (outcome: string) => void = () => {
  // set while a permission request is open
};

function verdict() {
  say(
    '{"verdict":"approve","checks":{"leakage":"pass","protocol_change":"pass","rubrics":"pass"},"reason":"fine"}',
  );
}

/** What the turn does; returns the response to session/prompt */
async function turn(prompt: string): Promise<object> {
  if (process.env.STUB_ACP_LOG)
    appendFileSync(process.env.STUB_ACP_LOG, `${mode} ${process.cwd()}\n`);
  const review = prompt.includes("independent verifier");
  switch (mode) {
    case "limit":
      return {
        error: {
          code: -32003,
          message: "You've hit your usage limit.",
          data: { resetsAt: new Date(Date.now() + 3_600_000).toISOString() },
        },
      };
    case "error":
      return { error: { code: -32603, message: "Internal error: bad model" } };
    case "empty":
      return { result: { stopReason: "end_turn" } };
    case "refusal":
      return { result: { stopReason: "refusal" } };
    case "silent":
      return new Promise(() => {
        // never answers
      });
    case "exit":
      process.stderr.write("boom\n");
      process.exit(3);
      break;
    case "hidden":
      call({ kind: "execute", title: "run something", status: "completed" });
      return { result: { stopReason: "end_turn" } };
    case "holdout":
      call({
        kind: "read",
        title: "read",
        status: "in_progress",
        rawInput: { path: process.env.STUB_HOLDOUT },
      });
      return new Promise(() => {
        // the runner must kill it
      });
  }
  if (review && mode !== "writes") {
    verdict();
    return { result: { stopReason: "end_turn" } };
  }
  const tool = {
    toolCallId: "c1",
    title: "bash",
    kind: "execute",
    rawInput: {},
  };
  update({ sessionUpdate: "tool_call", status: "pending", ...tool });
  call({ status: "in_progress", rawInput: { command: ["echo", "hi"] } });
  const outcome = new Promise<string>((resolve) => {
    answered = resolve;
  });
  send({
    id: 0,
    method: "session/request_permission",
    params: {
      sessionId: "s",
      toolCall: tool,
      options: [
        { optionId: "yes", kind: "allow_once" },
        { optionId: "no", kind: "reject_once" },
      ],
    },
  });
  const allowed = (await outcome) === "yes";
  call({ status: allowed || mode === "writes" ? "completed" : "failed" });
  update({
    sessionUpdate: "usage_update",
    cost: { amount: 0.5, currency: "USD" },
  });
  say("done ");
  // The end of the message arrives after the turn's response, as opencode sends it
  setTimeout(() => say("<iteration_complete>"), 60);
  return { result: { stopReason: "end_turn" } };
}

let buffer = "";
for await (const chunk of Bun.stdin.stream()) {
  buffer += new TextDecoder().decode(chunk);
  const lines = buffer.split("\n");
  buffer = lines.pop() ?? "";
  for (const line of lines) {
    const m = JSON.parse(line);
    if (m.method === "initialize") {
      process.stdout.write("a log line that is not JSON\n");
      send({ id: m.id, result: { protocolVersion: mode === "v9" ? 9 : 1 } });
    } else if (m.method === "session/new") {
      if (mode === "hang") continue;
      send(
        mode === "signed-out"
          ? {
              id: m.id,
              error: { code: -32000, message: "Authentication required" },
            }
          : { id: m.id, result: { sessionId: "s" } },
      );
    } else if (m.method === "session/prompt") {
      void turn(m.params.prompt[0].text).then((r) => send({ id: m.id, ...r }));
    } else if (m.id === 0) {
      answered(m.result?.outcome?.optionId ?? "cancelled");
    }
  }
}
