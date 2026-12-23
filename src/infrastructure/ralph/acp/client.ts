/**
 * A minimal ACP (Agent Client Protocol, v1) client: one process, one session,
 * one prompt. https://agentclientprotocol.com
 *
 * It offers the agent no file system or terminal of its own, so the agent uses
 * its own tools in its own process, as claude does.
 */

import type { Subprocess } from "bun";
import { type AgentFailure, classifyRpcError } from "../agent-failure.ts";
import { AcpEvents } from "./events.ts";

type Json = Record<string, unknown>;
interface Message extends Json {
  id?: number | string;
  method?: string;
  params?: Json;
  result?: Json;
  error?: { code?: unknown; message?: unknown; data?: unknown };
}

export interface AcpOptions {
  /** The agent's command, e.g. ["opencode", "acp"] */
  argv: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  /** Whether to grant a permission request for a tool of this ACP kind */
  allow: (kind: string) => boolean;
  /** Called with each stream-json line as it is ready */
  onLine?: (line: string) => void;
  /** Checked after each update; a string ends the turn as an error */
  veto?: (events: AcpEvents) => string | null;
  /** The agent gives a command only as its tool call's title (see AcpEvents) */
  titledCommands?: boolean;
  /** How long the agent may be silent with no tool running (default 15 min) */
  stallMs?: number;
  /** How long initialize and session/new may take (default 60 s) */
  startMs?: number;
}

export type AcpResult = { ok: true } | { ok: false; failure: AgentFailure };

const STALL_MS = 15 * 60_000;
const START_MS = 60_000;
/** opencode sends the end of its last message after the turn's response: wait for this much quiet */
const DRAIN_QUIET_MS = 400;
const DRAIN_MAX_MS = 5000;
const EXIT_GRACE_MS = 2000;
const STDERR_TAIL = 400;

class TurnError extends Error {
  constructor(readonly failure: AgentFailure) {
    super(failure.message);
  }
}
const fail = (message: string): never => {
  throw new TurnError({ class: "error", message });
};

/** The option that answers a permission request; null cancels it */
export function permissionOption(
  options: unknown,
  allow: boolean,
): string | null {
  const wanted = allow
    ? ["allow_always", "allow_once"]
    : ["reject_once", "reject_always"];
  const list = Array.isArray(options) ? (options as Json[]) : [];
  for (const kind of wanted) {
    const id = list.find((o) => o?.kind === kind)?.optionId;
    if (typeof id === "string") return id;
  }
  return null;
}

export class AcpSession {
  private proc: Subprocess<"pipe", "pipe", "pipe">;
  private nextId = 0;
  private waiting = new Map<number, (m: Message) => void>();
  private stderr = "";
  private lastMessage = Date.now();
  private abort: (error: TurnError) => void = () => {
    // replaced below, before any message is read
  };
  /** Rejects when the agent exits, is vetoed or stalls; every wait races it */
  private aborted: Promise<never>;
  readonly events: AcpEvents;

  constructor(private options: AcpOptions) {
    this.events = new AcpEvents({ titledCommands: options.titledCommands });
    this.aborted = new Promise((_, reject) => {
      this.abort = reject;
    });
    this.aborted.catch(() => {
      // handled by whichever wait is racing it
    });
    this.proc = Bun.spawn(options.argv, {
      cwd: options.cwd,
      env: options.env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    void this.readStderr();
    void this.readStdout();
  }

  /** Start a session; an agent that is not signed in fails here, before any model call */
  async open(): Promise<string> {
    const startMs = this.options.startMs ?? START_MS;
    const timer = setTimeout(
      () =>
        this.abort(
          new TurnError({
            class: "error",
            message: `the agent did not start a session within ${startMs / 1000} s${this.said()}`,
          }),
        ),
      startMs,
    );
    try {
      const init = await this.request("initialize", {
        protocolVersion: 1,
        clientCapabilities: {},
        clientInfo: { name: "ml-ralph", version: "1" },
      });
      if (init.protocolVersion !== 1) {
        fail(`the agent speaks ACP ${String(init.protocolVersion)}, not 1`);
      }
      const session = await this.request("session/new", {
        cwd: this.options.cwd,
        mcpServers: [],
      });
      return String(session.sessionId);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Run one prompt to the end of its turn */
  async prompt(sessionId: string, prompt: string): Promise<void> {
    const stallMs = this.options.stallMs ?? STALL_MS;
    this.lastMessage = Date.now();
    const watch = setInterval(
      () => {
        if (this.events.running || Date.now() - this.lastMessage < stallMs)
          return;
        // Some agents (opencode) retry a rate limit for ever without saying so
        this.abort(
          new TurnError({
            class: "usage_limit",
            message: `no output for ${Math.round(stallMs / 60_000)} min with no tool running, which usually means a rate limit the agent is retrying`,
            reset_at: Date.now() + STALL_MS,
          }),
        );
      },
      Math.min(stallMs / 4, 5000),
    );
    try {
      const { stopReason } = await this.request("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      await this.drain();
      if (stopReason === "refusal" || stopReason === "cancelled")
        fail(`the agent ended its turn: ${stopReason}`);
      if (!this.events.active)
        fail(`the agent ended its turn without doing anything${this.said()}`);
    } finally {
      clearInterval(watch);
    }
  }

  /** End the agent's process: close its stdin, then SIGTERM, then SIGKILL */
  async close(): Promise<void> {
    try {
      await this.proc.stdin.end();
    } catch {
      // it already exited
    }
    for (const signal of ["SIGTERM", "SIGKILL"] as const) {
      const gone = await Promise.race([
        this.proc.exited.then(() => true),
        Bun.sleep(EXIT_GRACE_MS).then(() => false),
      ]);
      if (gone) return;
      this.proc.kill(signal);
    }
  }

  kill(): void {
    this.proc.kill("SIGKILL");
  }

  private said(): string {
    const tail = this.stderr.trim().slice(-STDERR_TAIL);
    return tail ? `: ${tail}` : "";
  }

  private async drain(): Promise<void> {
    const deadline = Date.now() + DRAIN_MAX_MS;
    const ended = Date.now();
    while (Date.now() < deadline) {
      const quietSince = Math.max(this.lastMessage, ended);
      if (Date.now() - quietSince >= DRAIN_QUIET_MS) return;
      await Promise.race([Bun.sleep(50), this.aborted]);
    }
  }

  private send(message: Json): void {
    try {
      this.proc.stdin.write(
        `${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`,
      );
      this.proc.stdin.flush();
    } catch {
      // the agent exited: `aborted` says so
    }
  }

  private async request(method: string, params: Json): Promise<Json> {
    const id = ++this.nextId;
    const answer = new Promise<Message>((resolve) => {
      this.waiting.set(id, resolve);
    });
    this.send({ id, method, params });
    const reply = await Promise.race([answer, this.aborted]);
    if (reply.error) throw new TurnError(classifyRpcError(reply.error));
    return reply.result ?? {};
  }

  private async readStderr(): Promise<void> {
    const decoder = new TextDecoder();
    for await (const chunk of this.proc.stderr) {
      this.stderr = (
        this.stderr + decoder.decode(chunk, { stream: true })
      ).slice(-4000);
    }
  }

  private async readStdout(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of this.proc.stdout) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";
      for (const line of lines) this.receive(line);
    }
    const code = await this.proc.exited;
    this.abort(
      new TurnError({
        class: "error",
        message: `the agent exited with code ${code}${this.said()}`,
      }),
    );
  }

  private receive(line: string): void {
    let message: Message;
    try {
      message = JSON.parse(line) as Message;
    } catch {
      // Only JSON-RPC belongs on stdout; anything else is a log line
      return;
    }
    this.lastMessage = Date.now();
    if (message.method === undefined) {
      this.waiting.get(Number(message.id))?.(message);
      this.waiting.delete(Number(message.id));
    } else if (message.method === "session/update") {
      this.emit(this.events.update(message.params?.update));
    } else if (message.id !== undefined) {
      this.answer(message);
    }
  }

  private emit(lines: string[]): void {
    for (const line of lines) this.options.onLine?.(line);
    const reason = this.options.veto?.(this.events);
    if (reason) this.abort(new TurnError({ class: "error", message: reason }));
  }

  /** Answer the agent's own requests: a permission by policy, anything else as unsupported */
  private answer({ id, method, params }: Message): void {
    if (method !== "session/request_permission") {
      this.send({ id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    // Printed first: a guard that fires on it kills this process group
    this.emit(this.events.tool(params?.toolCall));
    const optionId = permissionOption(
      params?.options,
      this.options.allow(this.events.kindOf(params?.toolCall)),
    );
    this.send({
      id,
      result: {
        outcome: optionId
          ? { outcome: "selected", optionId }
          : { outcome: "cancelled" },
      },
    });
  }
}

const failureFrom = (error: unknown): AgentFailure =>
  error instanceof TurnError
    ? error.failure
    : {
        class: "error",
        message: error instanceof Error ? error.message : String(error),
      };

/** Whether the agent can start a session (installed, signed in); makes no model call */
export async function probeAcp(options: AcpOptions): Promise<AcpResult> {
  let session: AcpSession | undefined;
  try {
    session = new AcpSession(options);
    await session.open();
    return { ok: true };
  } catch (error) {
    return { ok: false, failure: failureFrom(error) };
  } finally {
    await session?.close();
  }
}

/** Run one prompt in a new session, handing each stream-json line to `onLine`, the result line last */
export async function runAcp(
  options: AcpOptions,
  prompt: string,
  onSession?: (session: AcpSession) => void,
): Promise<AcpResult> {
  let session: AcpSession | undefined;
  try {
    session = new AcpSession(options);
    onSession?.(session);
    await session.prompt(await session.open(), prompt);
    for (const line of session.events.flush()) options.onLine?.(line);
    options.onLine?.(session.events.result());
    return { ok: true };
  } catch (error) {
    for (const line of session?.events.flush() ?? []) options.onLine?.(line);
    return { ok: false, failure: failureFrom(error) };
  } finally {
    await session?.close();
  }
}
