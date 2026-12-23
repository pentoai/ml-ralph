/**
 * ACP session updates rewritten as claude's stream-json lines, so the runner's
 * parser, the holdout guard and the records guard read every agent alike.
 * Pure: no process or file access.
 */

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const hasKeys = (v: unknown): v is Json =>
  isObject(v) && Object.keys(v).length > 0;

/** Tool kinds that only look at things; a review may use no other */
const READ_KINDS = new Set(["read", "search", "think"]);
export const isReadKind = (kind: string) => READ_KINDS.has(kind);
/** Kinds whose input the guards must see: these touch files or run commands */
const GUARDED_KINDS = new Set([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "fetch",
]);
/** Kinds shown under claude's own tool names, which the TUI and logs know how to describe */
const CLAUDE_NAMES: Record<string, string> = {
  execute: "Bash",
  read: "Read",
  edit: "Edit",
};

interface ToolCall {
  kind: string;
  title: string;
  rawInput: Json;
  paths: string[];
  /** The input as last printed; null until the call has been printed */
  shown: string | null;
  ended: boolean;
}

const pathsOf = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.flatMap((v) => (isObject(v) && text(v.path) ? [text(v.path)] : []))
    : [];

/** The tool input as claude would name it, next to everything the agent reported */
function inputOf(call: ToolCall): Json {
  const raw = call.rawInput;
  const command = raw.command ?? raw.cmd;
  const file = raw.file_path ?? raw.filePath ?? raw.path ?? call.paths[0];
  return {
    ...raw,
    ...(command !== undefined
      ? { command: Array.isArray(command) ? command.join(" ") : command }
      : {}),
    ...(typeof file === "string" ? { file_path: file } : {}),
    ...(call.paths.length > 0 ? { paths: call.paths } : {}),
  };
}

export class AcpEvents {
  private calls = new Map<string, ToolCall>();
  private pending = "";
  /** The agent's text since its last tool call: what claude reports as the result */
  private message = "";
  private costUsd: number | undefined;
  /** The turn produced text or a tool call */
  active = false;
  /** The first tool that ran without the agent saying what it did: the guards could not check it */
  unseen: string | null = null;
  /** The first tool that finished and is not read-only */
  wrote: string | null = null;

  /** titledCommands: the agent (pi) gives a command only as the call's title, whole */
  constructor(private options: { titledCommands?: boolean } = {}) {}

  /** Tool calls still running: silence is expected while one is */
  get running(): boolean {
    return [...this.calls.values()].some((c) => !c.ended);
  }

  /** The stream-json lines for one `session/update` */
  update(update: unknown): string[] {
    if (!isObject(update)) return [];
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const chunk = isObject(update.content) ? text(update.content.text) : "";
        if (chunk) this.active = true;
        this.pending += chunk;
        this.message += chunk;
        return [];
      }
      case "tool_call":
      case "tool_call_update":
        return this.tool(update);
      case "usage_update": {
        const cost = isObject(update.cost) ? update.cost : {};
        // Cumulative for the session, like claude's total_cost_usd
        if (cost.currency === "USD" && typeof cost.amount === "number")
          this.costUsd = cost.amount;
        return [];
      }
      default:
        return [];
    }
  }

  /** A tool call as `tool_call`, `tool_call_update` or a permission request reports it; later reports only add */
  tool(report: unknown): string[] {
    if (!isObject(report) || !text(report.toolCallId)) return [];
    const id = text(report.toolCallId);
    const call = this.merge(id, report);
    this.active = true;
    const ended = report.status === "completed" || report.status === "failed";
    const lines = this.flush();
    this.message = "";
    const input = inputOf(call);
    const key = JSON.stringify(input);
    // Printed again whenever the input changes: the guards must see its final form
    if (hasKeys(input) ? key !== call.shown : ended && call.shown === null) {
      call.shown = key;
      lines.push(this.toolUse(id, call, input));
    }
    if (ended && !call.ended) {
      call.ended = true;
      lines.push(this.finish(id, call, report.status === "failed"));
    }
    return lines;
  }

  /** The kind of a call already reported (a permission request may leave it out) */
  kindOf(report: unknown): string {
    const id = isObject(report) ? text(report.toolCallId) : "";
    return this.calls.get(id)?.kind ?? "other";
  }

  private merge(id: string, report: Json): ToolCall {
    const call: ToolCall = this.calls.get(id) ?? {
      kind: "other",
      title: "",
      rawInput: {},
      paths: [],
      shown: null,
      ended: false,
    };
    this.calls.set(id, call);
    call.kind = text(report.kind) || call.kind;
    call.title = text(report.title) || call.title;
    // opencode's permission request repeats the call with an empty input
    if (hasKeys(report.rawInput)) call.rawInput = report.rawInput;
    else if (text(report.rawInput))
      call.rawInput = { input: text(report.rawInput) };
    else if (
      this.options.titledCommands &&
      call.kind === "execute" &&
      text(report.title) &&
      // Its name for the tool, sent before the command is known
      report.title !== "bash"
    )
      call.rawInput = { command: text(report.title) };
    const paths = [...pathsOf(report.locations), ...pathsOf(report.content)];
    call.paths = [...new Set([...call.paths, ...paths])];
    return call;
  }

  private toolUse(id: string, call: ToolCall, input: Json): string {
    return JSON.stringify({
      type: "assistant",
      message: {
        content: [
          {
            type: "tool_use",
            id,
            name: CLAUDE_NAMES[call.kind] ?? (call.title || call.kind),
            input: { ...input, ...(call.title ? { title: call.title } : {}) },
          },
        ],
      },
    });
  }

  private finish(id: string, call: ToolCall, failed: boolean): string {
    const label = `${call.kind} (${call.title || "untitled"})`;
    // A command needs its input; any other guarded kind may name its paths instead
    const visible =
      hasKeys(call.rawInput) ||
      (call.kind !== "execute" && call.paths.length > 0);
    if (GUARDED_KINDS.has(call.kind) && !visible) this.unseen ??= label;
    if (!failed && !isReadKind(call.kind)) this.wrote ??= label;
    return JSON.stringify({
      type: "user",
      message: {
        content: [{ type: "tool_result", tool_use_id: id, is_error: failed }],
      },
    });
  }

  /** The text not yet printed, as one assistant line */
  flush(): string[] {
    const chunk = this.pending;
    this.pending = "";
    if (!chunk.trim()) return [];
    return [
      JSON.stringify({
        type: "assistant",
        message: { content: [{ type: "text", text: chunk }] },
      }),
    ];
  }

  /** The closing `result` line */
  result(): string {
    return JSON.stringify({
      type: "result",
      result: this.message,
      is_error: false,
      ...(this.costUsd !== undefined ? { total_cost_usd: this.costUsd } : {}),
    });
  }
}
