/**
 * Chat types - PRD creation conversation history
 */

import type { ChatPurpose, ChatRole } from "./enums.ts";

interface ToolCall {
  id: string;
  tool: string; // Tool name
  input: unknown; // Tool input
  output?: unknown; // Tool output (if completed)
  status: "running" | "completed" | "error";
}

interface ChatMessage {
  id: string; // UUID
  timestamp: string; // ISO timestamp
  role: ChatRole;
  content: string;

  // If assistant used tools
  toolCalls?: ToolCall[];
}

export interface ChatSession {
  id: string; // UUID
  purpose: ChatPurpose;
  createdAt: string; // ISO timestamp
  updatedAt: string; // ISO timestamp
  messages: ChatMessage[];
}
