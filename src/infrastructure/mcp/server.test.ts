import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { ITERATION_ENV } from "../ralph/budget.ts";
import { createMcpServer, RESOURCES, TOOLS } from "./server.ts";

let project: string;
let other: string;
let client: Client;
let closeServer: () => Promise<void>;

/**
 * Connect a v2 SDK client in memory. "modern" pins the 2026-07-28 revision;
 * "legacy" is a 2025-era client that opens with `initialize`. Both go through
 * `serveStdio`, which picks the era the way `ml-ralph mcp` does.
 */
async function connect(era: "modern" | "legacy") {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const handle = serveStdio(() => createMcpServer({ projectPath: project }), {
    transport: serverSide,
  });
  closeServer = () => handle.close();
  client = new Client(
    { name: "test", version: "1.0.0" },
    era === "modern"
      ? { versionNegotiation: { mode: { pin: "2026-07-28" } } }
      : {},
  );
  await client.connect(clientSide);
}

beforeEach(async () => {
  project = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-mcp-")));
  other = await realpath(await mkdtemp(join(tmpdir(), "ml-ralph-mcp-other-")));
  await connect("modern");
});

afterEach(async () => {
  delete process.env[ITERATION_ENV];
  await client.close();
  await closeServer();
  await rm(project, { recursive: true, force: true });
  await rm(other, { recursive: true, force: true });
});

const callTool = async (name: string, args: Record<string, unknown> = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const [first] = result.content as Array<{ type: string; text: string }>;
  return { text: first?.text ?? "", isError: result.isError === true };
};

describe("MCP protocol", () => {
  test("a 2026-07-28 client and a 2025-era client both get the server's identity, instructions and tools", async () => {
    expect(client.getNegotiatedProtocolVersion()).toBe("2026-07-28");
    expect(client.getServerVersion()).toMatchObject({ name: "ml-ralph" });
    expect(client.getInstructions()).toContain("status");
    const modern = (await client.listTools()).tools.map((t) => t.name);

    await client.close();
    await closeServer();
    await connect("legacy");
    expect(client.getNegotiatedProtocolVersion()).not.toBe("2026-07-28");
    expect(client.getInstructions()).toContain("status");
    expect((await client.listTools()).tools.map((t) => t.name)).toEqual(modern);
  });

  test("every tool has a title, a description and an object schema that offers project_path; read-only tools say so", async () => {
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(TOOLS.length);
    for (const tool of tools) {
      expect(tool.title).toBeTruthy();
      expect(tool.description?.length ?? 0).toBeGreaterThan(20);
      expect(tool.inputSchema.type).toBe("object");
      expect(tool.inputSchema.properties).toHaveProperty("project_path");
    }
    const readOnly = tools
      .filter((t) => t.annotations?.readOnlyHint)
      .map((t) => t.name);
    expect(readOnly).toEqual([
      "status",
      "results",
      "events",
      "output",
      "report",
      "jobs",
      "tail_job",
      "pods",
    ]);
    const hint = tools.find((t) => t.name === "hint");
    expect(hint?.inputSchema.required).toEqual(["text"]);
  });
});

describe("MCP tools", () => {
  test("init then status works on the server's project, and project_path selects another", async () => {
    const init = await callTool("init", { name: "demo" });
    expect(init.isError).toBe(false);
    expect(JSON.parse(init.text).files_created.length).toBeGreaterThan(0);

    const here = JSON.parse((await callTool("status")).text);
    expect(here.project_path).toBe(project);
    expect(here.run.state).toBe("idle");
    expect(here.setup.checks[0]).toMatchObject({
      id: "initialized",
      status: "ok",
    });

    const there = JSON.parse(
      (await callTool("status", { project_path: other })).text,
    );
    expect(there.project_path).toBe(other);
    expect(there.setup.checks[0].status).toBe("missing");
  });

  test("a failed operation, invalid arguments and a relative project_path are tool errors", async () => {
    await callTool("init");
    const start = await callTool("start");
    expect(start.isError).toBe(true);
    expect(start.text).toContain("not ready to run");
    expect((await callTool("hint")).isError).toBe(true);
    expect(await callTool("stop")).toEqual({
      text: "no run is active",
      isError: true,
    });
    expect((await callTool("report")).isError).toBe(true);
    expect(await callTool("status", { project_path: "./x" })).toEqual({
      text: "project_path must be an absolute path",
      isError: true,
    });
    expect(
      (await callTool("resolve_contract_change", { decision: "maybe" }))
        .isError,
    ).toBe(true);
    expect((await callTool("start", { workers: 3 })).isError).toBe(true);
  });

  test("an unknown tool is refused", async () => {
    const outcome = await client
      .callTool({ name: "launch_missiles", arguments: {} })
      .then((r) => r.isError === true)
      .catch(() => true);
    expect(outcome).toBe(true);
  });

  test("snapshot, board and submit work on the project; paths must be absolute", async () => {
    await callTool("init", { name: "demo" });
    const snap = await callTool("snapshot");
    expect(snap.isError).toBe(false);
    expect(JSON.parse(snap.text).name).toBe("demo");

    const file = join(other, "snap.json");
    const written = await callTool("snapshot", { out: file });
    expect(JSON.parse(written.text)).toEqual({ path: file });

    const out = join(other, "board.html");
    const board = await callTool("board", { out, sources: [file, project] });
    expect(JSON.parse(board.text)).toMatchObject({
      path: out,
      runs: ["demo", "demo"],
    });
    expect(await Bun.file(out).text()).toContain("ml-ralph board");
    expect((await callTool("board", { out })).isError).toBe(false);
    const relative = await callTool("board", { out: "board.html" });
    expect(relative.isError).toBe(true);
    expect(relative.text).toContain("absolute");

    const refresh = await callTool("submit", { refresh: true });
    expect(JSON.parse(refresh.text)).toMatchObject({ updated: 0 });
    const submit = await callTool("submit", {
      competition: "c",
      build: "true",
      message: "m",
      dry_run: true,
    });
    expect(submit.isError).toBe(true);
    expect(submit.text).toContain("no incumbent");
  });

  test("control tools are refused inside a run's agent session; reading still works", async () => {
    await callTool("init");
    process.env[ITERATION_ENV] = "3";
    for (const [name, args] of [
      ["approve", {}],
      ["start", {}],
      ["stop", {}],
      ["hint", { text: "x" }],
      ["set_holdout", { holdout_path: "/tmp" }],
      ["resolve_contract_change", { decision: "relock" }],
      ["stop_job", { job_id: "job_1" }],
      ["snapshot", {}],
      ["submit", { refresh: true }],
    ] as const) {
      const result = await callTool(name, args);
      expect(result.isError).toBe(true);
      expect(result.text).toContain("agent session of a run");
    }
    expect((await callTool("status")).isError).toBe(false);
    expect((await callTool("results")).isError).toBe(false);
  });
});

describe("MCP resources and prompts", () => {
  test("every listed resource can be read, also before the project is initialized", async () => {
    const { resources } = await client.listResources();
    expect(resources.map((r) => r.uri)).toEqual(RESOURCES.map((r) => r.uri));
    for (const { uri, mimeType } of resources) {
      const { contents } = await client.readResource({ uri });
      const [content] = contents as Array<{
        uri: string;
        mimeType?: string;
        text: string;
      }>;
      expect(content?.uri).toBe(uri);
      expect(content?.mimeType).toBe(mimeType);
      expect(typeof content?.text).toBe("string");
      if (mimeType === "application/json") JSON.parse(content?.text ?? "");
    }
    expect(
      await client
        .readResource({ uri: "ml-ralph://nope" })
        .then(() => "read")
        .catch(() => "refused"),
    ).toBe("refused");
  });

  test("the manual names every tool, so an operator can find each action", async () => {
    const { contents } = await client.readResource({
      uri: "ml-ralph://manual",
    });
    const manual = (contents[0] as { text?: string } | undefined)?.text ?? "";
    for (const tool of TOOLS) {
      expect(manual).toContain(tool.name);
    }
  });

  test("prompts are listed and rendered with their arguments", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name)).toEqual(["setup", "monitor", "report"]);
    expect(prompts[0]?.arguments?.map((a) => a.name)).toEqual(["goal"]);
    const setup = await client.getPrompt({
      name: "setup",
      arguments: { goal: "beat 0.9 AUC on churn" },
    });
    const [message] = setup.messages;
    expect(message?.role).toBe("user");
    expect((message?.content as { text?: string } | undefined)?.text).toContain(
      "beat 0.9 AUC on churn",
    );
    expect(
      await client
        .getPrompt({ name: "nope" })
        .then(() => "got")
        .catch(() => "refused"),
    ).toBe("refused");
  });
});
