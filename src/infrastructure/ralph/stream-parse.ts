/**
 * Stream parsing - claude's stream-json output, one line at a time, as the
 * events the runner and the UI show. Pure: no process or file access.
 */

import { type AgentFailure, failureOf } from "./agent-failure.ts";
import {
  findHoldoutToolUse,
  findStoreToolUse,
  type HoldoutNeedles,
  type RunnerStore,
  type StoreNeedles,
} from "./holdout-guard.ts";

export interface StreamEvent {
  type: "text" | "tool_call" | "tool_result" | "error" | "iteration_marker";
  content: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  isError?: boolean;
  agentName?: string;
  /** With --workers 2: the worker whose session produced the event */
  worker?: number;
  teamEvent?:
    | "team_create"
    | "teammate_spawn"
    | "teammate_message"
    | "task_update";
}

export interface ToolCallRef {
  name: string;
  input: Record<string, unknown>;
}

/**
 * Convert one parsed stream-json object into StreamEvents.
 * Pure: takes the previous tool call (for pairing with tool_result) and
 * returns the events to emit plus the updated tool call.
 */
export function parseStreamEvent(
  event: Record<string, unknown>,
  lastToolCall: ToolCallRef | null,
): { outputs: StreamEvent[]; lastToolCall: ToolCallRef | null } {
  const outputs: StreamEvent[] = [];
  const eventType = event.type as string;

  if (eventType === "assistant") {
    const message = event.message as Record<string, unknown> | undefined;
    const content = (message?.content as Array<Record<string, unknown>>) || [];

    for (const block of content) {
      const blockType = block.type as string;

      if (blockType === "text") {
        const text = block.text as string;
        if (text) {
          outputs.push({ type: "text", content: text });
        }
      } else if (blockType === "tool_use") {
        const toolName = block.name as string;
        const toolInput = block.input as Record<string, unknown>;

        // Track last tool call for pairing with tool_result
        lastToolCall = { name: toolName, input: toolInput };

        let description = "";
        if (toolName === "Bash") {
          description =
            (toolInput.description as string) ||
            (toolInput.command as string)?.slice(0, 50) ||
            "";
        } else if (
          toolName === "Read" ||
          toolName === "Write" ||
          toolName === "Edit"
        ) {
          description = toolInput.file_path as string;
        } else if (toolName === "Glob" || toolName === "Grep") {
          description = toolInput.pattern as string;
        }

        // Detect team tools and enrich the event
        let agentName: string | undefined;
        let teamEvent: StreamEvent["teamEvent"];

        if (toolName === "TeamCreate") {
          teamEvent = "team_create";
          agentName = "lead";
          description = (toolInput.team_name as string) || "team";
        } else if (toolName === "Task" && toolInput.team_name) {
          teamEvent = "teammate_spawn";
          agentName = (toolInput.name as string) || "teammate";
          description = (toolInput.description as string) || "";
        } else if (toolName === "SendMessage") {
          teamEvent = "teammate_message";
          agentName = (toolInput.recipient as string) || "teammate";
          description =
            (toolInput.summary as string) ||
            (toolInput.content as string)?.slice(0, 50) ||
            "";
        } else if (toolName === "TaskUpdate") {
          teamEvent = "task_update";
          agentName = "lead";
          description = (toolInput.status as string) || "";
        } else if (toolName === "TaskCreate") {
          teamEvent = "task_update";
          agentName = "lead";
          description = (toolInput.subject as string) || "";
        }

        outputs.push({
          type: "tool_call",
          content: description,
          toolName,
          toolInput,
          agentName,
          teamEvent,
        });
      }
    }
  } else if (eventType === "user") {
    const message = event.message as Record<string, unknown> | undefined;
    const content = (message?.content as Array<Record<string, unknown>>) || [];

    for (const block of content) {
      if ((block.type as string) === "tool_result") {
        const isError = block.is_error as boolean;

        // Enrich tool_result with team context from the last tool_call
        let agentName: string | undefined;
        let teamEvent: StreamEvent["teamEvent"];

        if (lastToolCall) {
          if (lastToolCall.name === "Task" && lastToolCall.input.team_name) {
            teamEvent = "teammate_message";
            agentName = (lastToolCall.input.name as string) || "teammate";
          } else if (lastToolCall.name === "TeamCreate") {
            teamEvent = "team_create";
            agentName = "lead";
          } else if (lastToolCall.name === "SendMessage") {
            teamEvent = "teammate_message";
            agentName = (lastToolCall.input.recipient as string) || "teammate";
          } else if (
            lastToolCall.name === "TaskUpdate" ||
            lastToolCall.name === "TaskCreate"
          ) {
            teamEvent = "task_update";
            agentName = "lead";
          }
        }

        outputs.push({
          type: "tool_result",
          content: isError ? "failed" : "success",
          isError,
          agentName,
          teamEvent,
        });
      }
    }
  }
  // "result" and other event types emit nothing here

  return { outputs, lastToolCall };
}

interface ParsedStreamLine {
  outputs: StreamEvent[];
  lastToolCall: ToolCallRef | null;
  /** Final result text, set only for a "result" event */
  result?: string;
  /** Set when a tool_use input contains a holdout needle; the tool's name only */
  holdoutAccess?: { toolName: string };
  /** Set when a tool_use input names one of the runner's stores; the tool's name and the store only */
  recordsAccess?: { toolName: string; store: RunnerStore };
  /** total_cost_usd of a "result" event, when it is a finite non-negative number */
  costUsd?: number;
  /** Why an ACP agent's turn failed (its bridge's last line) */
  failure?: AgentFailure;
}

/**
 * Parse one raw stdout line from `claude --output-format stream-json`.
 * Blank lines yield no output; non-JSON lines are surfaced as text. With
 * holdout `needles`, a tool_use whose input contains one is flagged in
 * `holdoutAccess`, whatever else the line parses to; with `stores`, one that
 * names a runner store is flagged in `recordsAccess`.
 */
export function parseStreamLine(
  line: string,
  lastToolCall: ToolCallRef | null,
  needles: HoldoutNeedles = [],
  stores: readonly StoreNeedles[] = [],
): ParsedStreamLine {
  if (!line.trim()) return { outputs: [], lastToolCall };

  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch {
    return { outputs: [{ type: "text", content: line }], lastToolCall };
  }

  if (typeof event !== "object" || event === null || Array.isArray(event)) {
    return { outputs: [{ type: "text", content: line }], lastToolCall };
  }

  const record = event as Record<string, unknown>;
  const failure = failureOf(record);
  if (failure) return { outputs: [], lastToolCall, failure };
  const access = findHoldoutToolUse(record, needles);
  const storeAccess = findStoreToolUse(record, stores);
  const flag = {
    ...(access ? { holdoutAccess: access } : {}),
    ...(storeAccess ? { recordsAccess: storeAccess } : {}),
  };
  let parsed: ReturnType<typeof parseStreamEvent>;
  try {
    parsed = parseStreamEvent(record, lastToolCall);
  } catch {
    // Valid JSON with an unexpected shape: surface the raw line instead of aborting the loop
    return {
      outputs: [{ type: "text", content: line }],
      lastToolCall,
      ...flag,
    };
  }
  if (record.type === "result") {
    const cost = record.total_cost_usd;
    const costUsd =
      typeof cost === "number" && Number.isFinite(cost) && cost >= 0
        ? { costUsd: cost }
        : {};
    return {
      ...parsed,
      result: (record.result as string) || "",
      ...costUsd,
      ...flag,
    };
  }
  return { ...parsed, ...flag };
}
