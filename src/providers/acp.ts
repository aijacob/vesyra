import type { ChildProcess } from "node:child_process";
import type { AcpAgentConfig } from "../config.js";
import { estimateTokens } from "../tokens/estimate.js";
import { killTree, onJsonLines, resolveCommand, spawnAgent } from "./spawn.js";
import type { AgentSession, Provider, ProviderInfo, SessionHandlers, StartOptions } from "./types.js";
import { probeVersion } from "./version.js";

/**
 * Agent Client Protocol (ACP) adapter: JSON-RPC 2.0 over stdio.
 * Works with any ACP agent (Gemini CLI, OpenCode, and others). Permission
 * requests come back to vesyra's policy engine. vesyra advertises no
 * filesystem or terminal capabilities, so the agent cannot ask vesyra to read
 * or write files on its behalf.
 */
export class AcpProvider implements Provider {
  constructor(private readonly cfg: () => AcpAgentConfig) {}
  get id(): string { return `acp:${this.cfg().id}`; }

  async info(): Promise<ProviderInfo> {
    const c = this.cfg();
    const path = resolveCommand(c.command);
    const version = path ? await probeVersion(path) : undefined;
    return {
      id: this.id,
      name: c.name,
      available: !!path,
      path: path ?? undefined,
      version,
      note: path ? "ACP agent. Token counts are estimated locally." : `Install ${c.name} (\`${c.command}\`) to use it.`,
      liveApprovals: true,
      reportsUsage: false,
      persistentSystem: false,
      models: ["default"],
    };
  }

  start(opts: StartOptions, h: SessionHandlers): AgentSession {
    const c = this.cfg();
    const path = resolveCommand(c.command);
    if (!path) throw new Error(`${c.name} is not installed or not on PATH.`);
    return new AcpSession(path, c.args, opts, h);
  }
}

interface Pending { resolve: (v: unknown) => void; reject: (e: Error) => void }

class AcpSession implements AgentSession {
  private child: ChildProcess;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private sessionId: string | undefined;
  private ready: Promise<void>;
  private _busy = false;
  private _alive = true;
  private firstPromptSent = false;
  private replyText = "";
  private toolTitles = new Map<string, string>();

  constructor(path: string, args: string[], private readonly opts: StartOptions, private readonly h: SessionHandlers) {
    this.child = spawnAgent(path, args, { cwd: opts.cwd });
    this.child.on("error", (e) => this.fail(`Could not start agent: ${e.message}`));
    this.child.on("exit", (code) => {
      this._alive = false;
      for (const p of this.pending.values()) p.reject(new Error("agent exited"));
      this.pending.clear();
      if (this._busy) {
        this._busy = false;
        h.onEvent({ type: "turn-end", ok: false, error: `Agent exited (${code ?? "signal"}).` });
      }
      h.onEvent({ type: "exit", code });
    });
    this.child.stdin?.on("error", () => { /* exit handler reports */ });
    onJsonLines(this.child.stdout!, (m) => void this.onMessage(m));
    this.ready = this.handshake();
  }

  get busy(): boolean { return this._busy; }
  get alive(): boolean { return this._alive; }

  private fail(msg: string): void {
    this._alive = false;
    if (this._busy) {
      this._busy = false;
      this.h.onEvent({ type: "turn-end", ok: false, error: msg });
    } else this.h.onEvent({ type: "notice", text: msg });
  }

  private write(obj: unknown): void {
    if (this.child.stdin?.writable) this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    this.write({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  private async handshake(): Promise<void> {
    await this.request("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } });
    let loaded = false;
    if (this.opts.resumeId) {
      try {
        await this.request("session/load", { sessionId: this.opts.resumeId, cwd: this.opts.cwd, mcpServers: [] });
        this.sessionId = this.opts.resumeId;
        loaded = true;
      } catch { /* agent may not support loading; start fresh */ }
    }
    if (!loaded) {
      const r = (await this.request("session/new", { cwd: this.opts.cwd, mcpServers: [] })) as { sessionId?: string };
      if (!r?.sessionId) throw new Error("Agent did not return a session id.");
      this.sessionId = r.sessionId;
    }
    this.h.onEvent({ type: "session", sessionId: this.sessionId! });
  }

  send(prompt: string): void {
    if (this._busy) throw new Error("A turn is already running.");
    this._busy = true;
    this.replyText = "";
    const body = !this.firstPromptSent && this.opts.systemAppend && !this.opts.resumeId ? `${this.opts.systemAppend}\n\n---\n\n${prompt}` : prompt;
    this.firstPromptSent = true;
    this.ready
      .then(() => this.request("session/prompt", { sessionId: this.sessionId, prompt: [{ type: "text", text: body }] }))
      .then((r) => {
        const stop = (r as { stopReason?: string })?.stopReason ?? "end_turn";
        this._busy = false;
        this.h.onEvent({ type: "usage", usage: { input: estimateTokens(body), output: estimateTokens(this.replyText), cacheRead: 0, cacheWrite: 0 }, estimated: true });
        this.h.onEvent({ type: "turn-end", ok: stop !== "refusal", error: stop === "refusal" ? "The agent refused." : undefined });
      })
      .catch((e: Error) => {
        this._busy = false;
        this.h.onEvent({ type: "turn-end", ok: false, error: e.message });
      });
  }

  private async onMessage(m: Record<string, unknown>): Promise<void> {
    // Response to one of our requests.
    if (typeof m.id === "number" && ("result" in m || "error" in m) && !("method" in m)) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      if (m.error) p.reject(new Error(String((m.error as Record<string, unknown>).message ?? "ACP error")));
      else p.resolve(m.result);
      return;
    }
    const method = String(m.method ?? "");
    const params = (m.params as Record<string, unknown>) ?? {};

    if (method === "session/update") {
      const u = (params.update as Record<string, unknown>) ?? {};
      const kind = String(u.sessionUpdate ?? "");
      const content = u.content as Record<string, unknown> | undefined;
      if (kind === "agent_message_chunk" && content?.type === "text") {
        this.replyText += String(content.text ?? "");
        this.h.onEvent({ type: "text-delta", text: String(content.text ?? "") });
      } else if (kind === "agent_thought_chunk" && content?.type === "text") {
        this.h.onEvent({ type: "thinking", text: String(content.text ?? "") });
      } else if (kind === "tool_call") {
        const id = String(u.toolCallId ?? "");
        const title = String(u.title ?? u.kind ?? "tool");
        this.toolTitles.set(id, title);
        this.h.onEvent({ type: "tool", id, name: title, input: (u.rawInput as Record<string, unknown>) ?? {}, title });
      } else if (kind === "tool_call_update" && (u.status === "completed" || u.status === "failed")) {
        const parts = Array.isArray(u.content) ? (u.content as Array<Record<string, unknown>>) : [];
        const out = parts.map((p) => {
          const c = p.content as Record<string, unknown> | undefined;
          return c?.type === "text" ? String(c.text ?? "") : p.type === "diff" ? `diff ${String(p.path ?? "")}` : "";
        }).filter(Boolean).join("\n");
        this.h.onEvent({ type: "tool-result", id: String(u.toolCallId ?? ""), output: out, isError: u.status === "failed" });
      }
      return;
    }

    if (method === "session/request_permission" && typeof m.id !== "undefined") {
      const tc = (params.toolCall as Record<string, unknown>) ?? {};
      const options = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
      const title = String(tc.title ?? this.toolTitles.get(String(tc.toolCallId)) ?? "tool");
      const input = { ...((tc.rawInput as Record<string, unknown>) ?? {}) };
      if (Array.isArray(tc.locations)) input.locations = tc.locations;
      const ans = await this.h.requestApproval({ tool: title, input, kindHint: typeof tc.kind === "string" ? tc.kind : undefined, title });
      const pick = options.find((o) => o.kind === (ans.allow ? "allow_once" : "reject_once")) ?? options.find((o) => String(o.kind ?? "").startsWith(ans.allow ? "allow" : "reject"));
      this.write({ jsonrpc: "2.0", id: m.id, result: { outcome: pick ? { outcome: "selected", optionId: pick.optionId } : { outcome: "cancelled" } } });
      return;
    }

    if (typeof m.id !== "undefined" && method) {
      // We advertised no fs/terminal capabilities; refuse anything else.
      this.write({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: `vesyra does not provide ${method}` } });
    }
  }

  interrupt(): void {
    if (this._busy && this.sessionId) this.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
  }

  close(): void {
    this._alive = false;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    killTree(this.child);
  }
}
