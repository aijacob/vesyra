import type { PermissionMode } from "../security/policy.js";
import type { Usage } from "../tokens/ledger.js";

export type AgentEvent =
  | { type: "session"; sessionId: string; model?: string }
  | { type: "text-delta"; text: string }
  | { type: "text"; text: string }
  | { type: "thinking"; text: string }
  | { type: "tool"; id: string; name: string; input: Record<string, unknown>; title?: string }
  | { type: "tool-result"; id: string; output: string; isError: boolean }
  | { type: "usage"; usage: Usage; messageId?: string; estimated?: boolean }
  | { type: "turn-end"; ok: boolean; error?: string; costUsdCumulative?: number; costUsdTurn?: number; resultText?: string }
  | { type: "notice"; text: string }
  | { type: "exit"; code: number | null };

export interface ApprovalAsk {
  tool: string;
  input: Record<string, unknown>;
  kindHint?: string;
  title?: string;
}

export interface ApprovalAnswer {
  allow: boolean;
  message?: string;
}

export interface StartOptions {
  threadId: string;
  cwd: string;
  model?: string;
  mode: PermissionMode;
  effort?: string;
  resumeId?: string;
  /** System-prompt addendum: terse style + pinned project memory. */
  systemAppend?: string;
}

export interface SessionHandlers {
  onEvent(e: AgentEvent): void;
  requestApproval(req: ApprovalAsk): Promise<ApprovalAnswer>;
}

export interface AgentSession {
  readonly busy: boolean;
  readonly alive: boolean;
  send(prompt: string): void;
  interrupt(): void;
  close(): void;
}

export interface ProviderInfo {
  id: string;
  name: string;
  available: boolean;
  path?: string;
  version?: string;
  note?: string;
  /** True if the agent asks vesyra before each risky tool call. */
  liveApprovals: boolean;
  /** True if the agent reports real token usage. */
  reportsUsage: boolean;
  /** True if the system addendum is applied once per session (vs per message). */
  persistentSystem: boolean;
  models: string[];
  efforts?: string[];
}

export interface Provider {
  readonly id: string;
  info(): Promise<ProviderInfo>;
  start(opts: StartOptions, handlers: SessionHandlers): AgentSession;
}
