import type { ChildProcess } from "node:child_process";
import { randomId } from "../util.js";
import type { Usage } from "../tokens/ledger.js";
import { killTree, MODEL_RE, onJsonLines, resolveCommand, spawnAgent, UUIDISH_RE } from "./spawn.js";
import type { AgentSession, Provider, ProviderInfo, SessionHandlers, StartOptions } from "./types.js";
import { probeVersion } from "./version.js";

/**
 * Claude Code adapter.
 *
 * Runs one long-lived `claude -p` process per thread in bidirectional
 * stream-json mode. Keeping the process warm means every turn reuses Claude's
 * prompt cache (cache reads bill at roughly a tenth of fresh input), and the
 * `--permission-prompt-tool stdio` channel routes every permission prompt to
 * vesyra's policy engine and your phone.
 */
export class ClaudeProvider implements Provider {
  readonly id = "claude";
  constructor(private readonly command: () => string) {}

  async info(): Promise<ProviderInfo> {
    const path = resolveCommand(this.command());
    const version = path ? await probeVersion(path) : undefined;
    return {
      id: this.id,
      name: "Claude Code",
      available: !!path,
      path: path ?? undefined,
      version,
      note: path ? undefined : "Install Claude Code and run `claude auth login`.",
      liveApprovals: true,
      reportsUsage: true,
      persistentSystem: true,
      models: ["default", "fable", "opus", "sonnet", "haiku"],
      efforts: ["default", "low", "medium", "high", "xhigh", "max"],
    };
  }

  start(opts: StartOptions, h: SessionHandlers): AgentSession {
    const path = resolveCommand(this.command());
    if (!path) throw new Error("Claude Code is not installed or not on PATH.");
    return new ClaudeSession(path, opts, h);
  }
}

class ClaudeSession implements AgentSession {
  private child: ChildProcess;
  private _busy = false;
  private _alive = true;
  private seenMessages = new Set<string>();
  private stderrTail = "";

  constructor(path: string, private readonly opts: StartOptions, private readonly h: SessionHandlers) {
    const args = [
      "-p",
      "--output-format", "stream-json",
      "--input-format", "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool", "stdio",
    ];
    if (opts.model && opts.model !== "default") {
      if (!MODEL_RE.test(opts.model)) throw new Error("Invalid model name.");
      args.push("--model", opts.model);
    }
    if (opts.effort && opts.effort !== "default") {
      if (!/^(low|medium|high|xhigh|max)$/.test(opts.effort)) throw new Error("Invalid effort.");
      args.push("--effort", opts.effort);
    }
    // Plan mode is enforced natively by Claude as well as by vesyra's policy.
    // Never pass bypassPermissions: vesyra's hard denies must always see every call.
    if (opts.mode === "plan") args.push("--permission-mode", "plan");
    if (opts.resumeId) {
      if (!UUIDISH_RE.test(opts.resumeId)) throw new Error("Invalid session id.");
      args.push("--resume", opts.resumeId);
    }

    this.child = spawnAgent(path, args, { cwd: opts.cwd });
    this.child.on("error", (e) => {
      this._alive = false;
      this._busy = false;
      h.onEvent({ type: "turn-end", ok: false, error: `Could not start Claude Code: ${e.message}` });
    });
    this.child.on("exit", (code) => {
      this._alive = false;
      if (this._busy) {
        this._busy = false;
        const tail = this.stderrTail.trim().split("\n").slice(-3).join(" ").slice(0, 400);
        h.onEvent({ type: "turn-end", ok: false, error: `Claude Code exited (${code ?? "signal"}). ${tail}`.trim() });
      }
      h.onEvent({ type: "exit", code });
    });
    this.child.stderr?.on("data", (d) => {
      this.stderrTail = (this.stderrTail + String(d)).slice(-4000);
    });
    this.child.stdin?.on("error", () => { /* process gone; exit handler reports */ });
    onJsonLines(this.child.stdout!, (m) => this.handle(m));

    this.write({
      type: "control_request",
      request_id: randomId(),
      request: { subtype: "initialize", hooks: null, ...(opts.systemAppend ? { appendSystemPrompt: opts.systemAppend } : {}) },
    });
  }

  get busy(): boolean { return this._busy; }
  get alive(): boolean { return this._alive; }

  private write(obj: unknown): void {
    if (!this._alive || !this.child.stdin?.writable) return;
    this.child.stdin.write(JSON.stringify(obj) + "\n");
  }

  send(prompt: string): void {
    if (this._busy) throw new Error("A turn is already running.");
    this._busy = true;
    this.write({
      type: "user",
      message: { role: "user", content: [{ type: "text", text: prompt }] },
      parent_tool_use_id: null,
      session_id: "",
    });
  }

  interrupt(): void {
    if (!this._busy) return;
    this.write({ type: "control_request", request_id: randomId(), request: { subtype: "interrupt" } });
    // If the CLI ignores the interrupt, kill it; the thread resumes the session next turn.
    setTimeout(() => { if (this._busy) this.close(); }, 5000).unref();
  }

  close(): void {
    if (!this._alive) return;
    try { this.child.stdin?.end(); } catch { /* ignore */ }
    killTree(this.child);
  }

  private async handle(m: Record<string, unknown>): Promise<void> {
    const type = m.type as string;
    if (type === "control_request") return this.onControl(m);
    if (type === "control_response" || type === "keep_alive") return;

    if (type === "system" && m.subtype === "init") {
      this.h.onEvent({ type: "session", sessionId: String(m.session_id ?? ""), model: typeof m.model === "string" ? m.model : undefined });
      return;
    }

    if (type === "stream_event") {
      const ev = m.event as Record<string, unknown> | undefined;
      const delta = ev?.delta as Record<string, unknown> | undefined;
      if (ev?.type === "content_block_delta" && delta?.type === "text_delta" && typeof delta.text === "string") {
        this.h.onEvent({ type: "text-delta", text: delta.text });
      }
      return;
    }

    if (type === "assistant") {
      const msg = m.message as Record<string, unknown> | undefined;
      if (!msg || m.parent_tool_use_id) {
        // Subagent traffic: count its usage but keep the transcript clean.
        if (msg) this.usageOf(msg);
        return;
      }
      for (const block of (msg.content as Array<Record<string, unknown>>) ?? []) {
        if (block.type === "text" && typeof block.text === "string") this.h.onEvent({ type: "text", text: block.text });
        else if (block.type === "thinking" && typeof block.thinking === "string") this.h.onEvent({ type: "thinking", text: block.thinking });
        else if (block.type === "tool_use") {
          this.h.onEvent({ type: "tool", id: String(block.id), name: String(block.name), input: (block.input as Record<string, unknown>) ?? {} });
        }
      }
      this.usageOf(msg);
      return;
    }

    if (type === "user") {
      const msg = m.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      if (Array.isArray(content)) {
        for (const block of content as Array<Record<string, unknown>>) {
          if (block.type !== "tool_result") continue;
          this.h.onEvent({ type: "tool-result", id: String(block.tool_use_id), output: flattenToolResult(block.content), isError: !!block.is_error });
        }
      }
      return;
    }

    if (type === "result") {
      this._busy = false;
      const ok = m.subtype === "success" && !m.is_error;
      this.h.onEvent({
        type: "turn-end",
        ok,
        error: ok ? undefined : String(m.result ?? m.subtype ?? "Claude reported an error"),
        costUsdCumulative: typeof m.total_cost_usd === "number" ? m.total_cost_usd : undefined,
        resultText: typeof m.result === "string" ? m.result : undefined,
      });
    }
  }

  private usageOf(msg: Record<string, unknown>): void {
    const u = msg.usage as Record<string, number> | undefined;
    const id = typeof msg.id === "string" ? msg.id : undefined;
    if (!u) return;
    // Claude streams one assistant event per content block, each carrying the
    // same message usage. Count each API message exactly once.
    if (id) {
      if (this.seenMessages.has(id)) return;
      this.seenMessages.add(id);
      if (this.seenMessages.size > 5000) this.seenMessages.clear();
    }
    const usage: Usage = {
      input: u.input_tokens ?? 0,
      output: u.output_tokens ?? 0,
      cacheRead: u.cache_read_input_tokens ?? 0,
      cacheWrite: u.cache_creation_input_tokens ?? 0,
    };
    this.h.onEvent({ type: "usage", usage, messageId: id });
  }

  private async onControl(m: Record<string, unknown>): Promise<void> {
    const requestId = String(m.request_id ?? "");
    const req = (m.request as Record<string, unknown>) ?? {};
    if (req.subtype !== "can_use_tool") {
      this.write({ type: "control_response", response: { subtype: "error", request_id: requestId, error: `vesyra does not handle ${String(req.subtype)}` } });
      return;
    }
    const input = (req.input as Record<string, unknown>) ?? {};
    try {
      const ans = await this.h.requestApproval({ tool: String(req.tool_name ?? ""), input });
      this.write({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: ans.allow ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message: ans.message || "Denied in vesyra." },
        },
      });
    } catch (e) {
      this.write({ type: "control_response", response: { subtype: "success", request_id: requestId, response: { behavior: "deny", message: `vesyra error: ${(e as Error).message}` } } });
    }
  }
}

function flattenToolResult(c: unknown): string {
  if (typeof c === "string") return c;
  if (Array.isArray(c)) return c.map((x) => (x && typeof x === "object" && typeof (x as Record<string, unknown>).text === "string" ? (x as Record<string, string>).text : "")).join("\n");
  return "";
}
