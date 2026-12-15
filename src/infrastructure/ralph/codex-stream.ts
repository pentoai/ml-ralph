/**
 * Codex stream - `codex exec --json` events as claude stream-json lines
 *
 * The runner parses claude's stream-json (stream-parse.ts) and its guards look
 * for tool calls in that shape. Rather than a second parser, each Codex event
 * is rewritten into the claude records it corresponds to, so tool calls,
 * results, text, the `<iteration_complete>` / `<candidate_complete>` markers
 * and every guard work the same for both agents:
 *
 *   item.started / item.completed  command_execution → Bash tool_use + tool_result
 *                                  file_change       → Edit tool_use + tool_result
 *                                  mcp_tool_call     → mcp__<server>__<tool>
 *                                  web_search        → WebSearch
 *   item.completed agent_message   → assistant text, kept for the turn's result
 *   item.completed error, error, turn.failed → an error event (only
 *                                  turn.failed is kept as the failure cause)
 *   turn.completed                 → a result event (no total_cost_usd: Codex reports none)
 *
 * Unknown event and item types (reasoning, todo_list, thread.started, ...)
 * yield nothing. A known type with an unexpected shape is surfaced as text,
 * never thrown, so one malformed event cannot end the runner loop.
 */

type Rec = Record<string, unknown>;

/** Rewrites one agent stdout line into the claude stream-json lines it stands for */
export interface LineTranslator {
  translate(line: string): string[];
  /**
   * The error that ended the agent's turn, if its stream reported one
   * (Codex states a 401 only there). Transient errors, such as Codex's
   * reconnect notices, are shown but never kept here.
   */
  readonly fatalError: string | null;
}

/** claude's own output needs no rewriting */
export const claudeLines = (): LineTranslator => ({
  translate: (line) => [line],
  fatalError: null,
});

const isRec = (v: unknown): v is Rec =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const str = (v: unknown): string => (typeof v === "string" ? v : "");

const TOOL_ITEMS = new Set([
  "command_execution",
  "file_change",
  "mcp_tool_call",
  "web_search",
]);
const MESSAGE_ITEMS = new Set(["agent_message", "assistant_message"]);

const assistant = (block: Rec): Rec => ({
  type: "assistant",
  message: { content: [block] },
});

const textRecord = (text: string): Rec => assistant({ type: "text", text });

/** The claude tool name and input for a Codex tool item */
function toolCall(item: Rec): { name: string; input: Rec } {
  switch (item.type) {
    case "command_execution":
      return { name: "Bash", input: { command: str(item.command) } };
    case "file_change": {
      if (!Array.isArray(item.changes)) throw new Error("changes");
      const paths = item.changes.map((c) => (isRec(c) ? str(c.path) : ""));
      return {
        name: "Edit",
        input: { file_path: paths.join(", "), changes: item.changes },
      };
    }
    case "mcp_tool_call":
      return {
        name: `mcp__${str(item.server)}__${str(item.tool)}`,
        input: isRec(item.arguments)
          ? item.arguments
          : { arguments: item.arguments },
      };
    default:
      return { name: "WebSearch", input: { query: str(item.query) } };
  }
}

function toolFailed(item: Rec): boolean {
  if (item.status === "failed") return true;
  if (item.type === "command_execution") {
    return typeof item.exit_code === "number" && item.exit_code !== 0;
  }
  return item.type === "mcp_tool_call" && Boolean(item.error);
}

/** Per agent process: which tool items have started, and the turn's messages */
class CodexLines implements LineTranslator {
  private started = new Set<string>();
  private messages: string[] = [];
  fatalError: string | null = null;

  translate(line: string): string[] {
    if (!line.trim()) return [];
    let event: unknown;
    try {
      event = JSON.parse(line);
    } catch {
      return [line];
    }
    if (!isRec(event)) return [line];
    try {
      return this.records(event).map((r) => JSON.stringify(r));
    } catch {
      return [JSON.stringify(textRecord(line))];
    }
  }

  private records(event: Rec): Rec[] {
    switch (event.type) {
      case "item.started":
        return this.itemStarted(this.item(event));
      case "item.completed":
        return this.itemCompleted(this.item(event));
      case "turn.completed": {
        const result = this.messages.join("\n\n");
        this.messages = [];
        return [{ type: "result", result }];
      }
      case "turn.failed": {
        const record = this.error(
          isRec(event.error) ? event.error.message : "",
        );
        this.fatalError = record.message as string;
        return [record];
      }
      case "error":
        return [this.error(event.message)];
      default:
        return [];
    }
  }

  private item(event: Rec): Rec {
    if (!isRec(event.item)) throw new Error("item");
    return event.item;
  }

  private error(message: unknown): Rec {
    const text = str(message) || "codex reported an error";
    return { type: "error", message: text };
  }

  private toolUse(item: Rec): Rec {
    const { name, input } = toolCall(item);
    return assistant({ type: "tool_use", id: str(item.id), name, input });
  }

  private itemStarted(item: Rec): Rec[] {
    if (!TOOL_ITEMS.has(str(item.type))) return [];
    this.started.add(str(item.id));
    return [this.toolUse(item)];
  }

  private itemCompleted(item: Rec): Rec[] {
    const type = str(item.type);
    if (MESSAGE_ITEMS.has(type)) {
      const text = str(item.text);
      if (!text) return [];
      this.messages.push(text);
      return [textRecord(text)];
    }
    if (type === "error") return [this.error(item.message)];
    if (!TOOL_ITEMS.has(type)) return [];
    const id = str(item.id);
    // A tool item that completes without a start event (some only ever complete) still shows its call
    const call = this.started.delete(id) ? [] : [this.toolUse(item)];
    const result = {
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: id, is_error: toolFailed(item) },
        ],
      },
    };
    return [...call, result];
  }
}

/** A fresh translator for one `codex exec --json` process */
export const codexLines = (): LineTranslator => new CodexLines();
