import { estimateTokens } from "../tokens/estimate.js";
import { randomId } from "../util.js";
import type { AgentSession, Provider, ProviderInfo, SessionHandlers, StartOptions } from "./types.js";

/**
 * In-browser model. A paired browser with WebGPU loads an open model (WebLLM)
 * and offers itself as an engine host; vesyra sends it chat jobs over the
 * existing WebSocket and streams the reply back into the thread. No install,
 * no API key, $0 per token. Chat only (no tools), so it suits basic questions,
 * explanations and drafting; the local and cloud agents do the heavy lifting.
 */

export interface BrowserModelOption {
  id: string;
  label: string;
  vramMB: number;
  note: string;
}

/** Curated, strongest-first options from WebLLM's prebuilt list. */
export const BROWSER_MODELS: BrowserModelOption[] = [
  { id: "Qwen3.5-9B-q4f16_1-MLC", label: "Qwen3.5 9B (strongest)", vramMB: 6433, note: "Desktop GPU with 8GB+" },
  { id: "Qwen2.5-Coder-7B-Instruct-q4f16_1-MLC", label: "Qwen2.5 Coder 7B (code)", vramMB: 5107, note: "Desktop GPU with 6GB+" },
  { id: "Qwen3-8B-q4f16_1-MLC", label: "Qwen3 8B", vramMB: 5696, note: "Desktop GPU with 6GB+" },
  { id: "Qwen3.5-4B-q4f16_1-MLC", label: "Qwen3.5 4B (balanced)", vramMB: 3868, note: "Most laptops" },
  { id: "Qwen3-4B-q4f16_1-MLC", label: "Qwen3 4B", vramMB: 3432, note: "Most laptops" },
  { id: "Qwen3.5-2B-q4f16_1-MLC", label: "Qwen3.5 2B (light)", vramMB: 2245, note: "Phones and tablets" },
  { id: "Llama-3.2-3B-Instruct-q4f16_1-MLC", label: "Llama 3.2 3B", vramMB: 2264, note: "Phones and tablets" },
  { id: "Qwen3-1.7B-q4f16_1-MLC", label: "Qwen3 1.7B (tiny)", vramMB: 2037, note: "Older phones" },
];

interface Host {
  connId: string;
  device: string;
  model: string;
  contextTokens: number;
  since: number;
  send: (msg: Record<string, unknown>) => void;
}

interface Job {
  host: Host;
  onDelta: (t: string) => void;
  onDone: (usage?: { prompt_tokens?: number; completion_tokens?: number }) => void;
  onError: (msg: string) => void;
}

export class BrowserHub {
  private hosts = new Map<string, Host>();
  private jobs = new Map<string, Job>();
  onChange: () => void = () => {};

  register(h: Omit<Host, "since">): void {
    this.hosts.set(h.connId, { ...h, since: Date.now() });
    this.onChange();
  }

  unregister(connId: string): void {
    if (!this.hosts.delete(connId)) return;
    for (const [id, j] of this.jobs) {
      if (j.host.connId === connId) {
        this.jobs.delete(id);
        j.onError("The browser running the model disconnected.");
      }
    }
    this.onChange();
  }

  list(): Array<Omit<Host, "send" | "connId">> {
    return [...this.hosts.values()].map(({ send: _s, connId: _c, ...rest }) => rest);
  }

  /** Newest host wins: it's usually the device you're looking at. */
  pick(): Host | undefined {
    return [...this.hosts.values()].sort((a, b) => b.since - a.since)[0];
  }

  run(messages: Array<{ role: string; content: string }>, maxTokens: number, job: Omit<Job, "host">): { id: string; host: Host } | null {
    const host = this.pick();
    if (!host) return null;
    const id = randomId(8);
    this.jobs.set(id, { ...job, host });
    host.send({ t: "engine.run", jobId: id, messages, maxTokens });
    return { id, host };
  }

  abort(jobId: string): void {
    const j = this.jobs.get(jobId);
    if (!j) return;
    j.host.send({ t: "engine.abort", jobId });
  }

  /** Messages coming back from the host browser. Only the host that owns a job may answer it. */
  fromHost(connId: string, m: Record<string, unknown>): void {
    const id = String(m.jobId ?? "");
    const j = this.jobs.get(id);
    if (!j || j.host.connId !== connId) return;
    if (m.t === "engine.delta" && typeof m.text === "string") j.onDelta(m.text.slice(0, 20_000));
    else if (m.t === "engine.done") {
      this.jobs.delete(id);
      j.onDone((m.usage as { prompt_tokens?: number; completion_tokens?: number }) ?? undefined);
    } else if (m.t === "engine.error") {
      this.jobs.delete(id);
      j.onError(String(m.message ?? "The browser model failed.").slice(0, 500));
    }
  }
}

export class BrowserProvider implements Provider {
  readonly id = "browser";
  constructor(private readonly hub: BrowserHub) {}

  async info(): Promise<ProviderInfo> {
    const host = this.hub.pick();
    return {
      id: this.id,
      name: "Browser model",
      available: !!host,
      version: host ? `${host.model.replace(/-q4f16_1-MLC$/, "")} on ${host.device}` : undefined,
      note: host
        ? "Runs in a paired browser's GPU. $0 per token, chat only (no file tools)."
        : "Load a model in Settings → Local model → In this browser (needs WebGPU: Chrome, Edge, or Safari 26+).",
      liveApprovals: true,
      reportsUsage: true,
      persistentSystem: true,
      models: ["default"],
    };
  }

  start(opts: StartOptions, h: SessionHandlers): AgentSession {
    return new BrowserSession(this.hub, opts, h);
  }
}

class BrowserSession implements AgentSession {
  private history: Array<{ role: "user" | "assistant"; content: string }> = [];
  private _busy = false;
  private jobId: string | null = null;
  private readonly system: string;

  constructor(private readonly hub: BrowserHub, private readonly opts: StartOptions, private readonly h: SessionHandlers) {
    this.system = [
      "You are a concise, accurate assistant for a software developer, running locally in their browser.",
      "You cannot read files or run commands. If a task needs that, say so in one line and suggest switching to an agent with tools.",
      "Answer directly. Use short code snippets only when they help.",
      opts.systemAppend ?? "",
    ].filter(Boolean).join("\n\n");
    setTimeout(() => h.onEvent({ type: "session", sessionId: `browser-${opts.threadId}` }), 0);
  }

  get busy(): boolean { return this._busy; }
  get alive(): boolean { return true; }

  send(prompt: string): void {
    if (this._busy) throw new Error("A turn is already running.");
    const host = this.hub.pick();
    if (!host) {
      this.h.onEvent({ type: "turn-end", ok: false, error: "No browser has a model loaded. Open Settings → Local model on a WebGPU browser and load one." });
      return;
    }
    this._busy = true;
    this.history.push({ role: "user", content: prompt });
    const budget = Math.max(1024, Math.floor(host.contextTokens * 0.7));
    const maxTokens = Math.min(1024, Math.max(256, Math.floor(host.contextTokens * 0.25)));
    // Keep the newest turns that fit; the system prompt always stays.
    const msgs: Array<{ role: string; content: string }> = [];
    let used = estimateTokens(this.system);
    for (let i = this.history.length - 1; i >= 0; i--) {
      const t = estimateTokens(this.history[i]!.content);
      if (used + t > budget && msgs.length) break;
      const content = used + t > budget ? this.history[i]!.content.slice(-(budget - used) * 3) : this.history[i]!.content;
      msgs.unshift({ role: this.history[i]!.role, content });
      used += Math.min(t, budget);
    }
    let reply = "";
    const job = this.hub.run([{ role: "system", content: this.system }, ...msgs], maxTokens, {
      onDelta: (t) => {
        reply += t;
        this.h.onEvent({ type: "text-delta", text: t });
      },
      onDone: (u) => {
        this._busy = false;
        this.jobId = null;
        const clean = reply.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
        this.history.push({ role: "assistant", content: clean });
        this.h.onEvent({
          type: "usage",
          usage: { input: u?.prompt_tokens ?? used, output: u?.completion_tokens ?? estimateTokens(reply), cacheRead: 0, cacheWrite: 0 },
          estimated: !u?.prompt_tokens,
        });
        this.h.onEvent({ type: "turn-end", ok: true, costUsdTurn: 0, resultText: clean });
      },
      onError: (msg) => {
        this._busy = false;
        this.jobId = null;
        this.history.pop();
        this.h.onEvent({ type: "turn-end", ok: false, error: msg, costUsdTurn: 0 });
      },
    });
    this.jobId = job?.id ?? null;
  }

  interrupt(): void {
    if (this.jobId) this.hub.abort(this.jobId);
  }

  close(): void {
    this.interrupt();
  }
}
