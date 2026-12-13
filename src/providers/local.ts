import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { platform } from "node:os";
import { estimateTokens } from "../tokens/estimate.js";
import { killTree, resolveCommand } from "./spawn.js";
import type { AgentSession, Provider, ProviderInfo, SessionHandlers, StartOptions } from "./types.js";

/**
 * Local model agent. Talks to any OpenAI-compatible server on your machine
 * (Ollama, LM Studio, llama.cpp, vLLM) and runs a real tool-using coding loop:
 * it explores, reads, searches, edits and runs commands. Every tool call goes
 * through vesyra's policy engine and approvals exactly like Claude's do.
 * Costs nothing per token and never leaves your machine.
 */

export interface LocalConfig {
  enabled: boolean;
  /** OpenAI-compatible base URL ending in /v1. null = auto-detect on localhost. */
  baseUrl: string | null;
  /** Model id. null = pick the strongest installed coding model. */
  model: string | null;
  apiKey: string | null;
  contextTokens: number;
  maxSteps: number;
}

export function defaultLocal(): LocalConfig {
  return { enabled: true, baseUrl: null, model: null, apiKey: null, contextTokens: 32768, maxSteps: 30 };
}

const CANDIDATES = [
  { name: "Ollama", url: "http://127.0.0.1:11434/v1" },
  { name: "LM Studio", url: "http://127.0.0.1:1234/v1" },
  { name: "llama.cpp", url: "http://127.0.0.1:8080/v1" },
  { name: "vLLM", url: "http://127.0.0.1:8000/v1" },
];

/** Strongest open coding models first. Matched as substrings of the installed model id. */
export const MODEL_RANK = [
  "qwen3-coder", "gpt-oss:120b", "gpt-oss-120b", "devstral", "qwen3:32b", "qwen3-32b", "gpt-oss",
  "qwen2.5-coder:32b", "deepseek-coder-v2", "codestral", "qwen3", "qwen2.5-coder", "llama3.3", "mistral-small", "gemma3", "llama3.1",
];

export function pickModel(models: string[]): string | undefined {
  for (const key of MODEL_RANK) {
    const hits = models.filter((m) => m.toLowerCase().includes(key));
    if (hits.length) {
      // Prefer the biggest variant by parameter count in the name.
      const size = (m: string) => Number(m.match(/(\d+(?:\.\d+)?)b/i)?.[1] ?? 0);
      return hits.sort((a, b) => size(b) - size(a))[0];
    }
  }
  return models[0];
}

export interface LocalDetect {
  ok: boolean;
  server?: string;
  baseUrl?: string;
  models: string[];
  recommended?: string;
  error?: string;
}

let detectCache: { at: number; key: string; value: LocalDetect } | null = null;

export async function detectLocal(cfg: LocalConfig, force = false): Promise<LocalDetect> {
  const key = JSON.stringify([cfg.baseUrl, cfg.apiKey ? 1 : 0]);
  if (!force && detectCache && detectCache.key === key && Date.now() - detectCache.at < 30_000) return detectCache.value;
  const list = cfg.baseUrl ? [{ name: "Custom", url: cfg.baseUrl.replace(/\/+$/, "") }] : CANDIDATES;
  let value: LocalDetect = { ok: false, models: [], error: "No local model server found. Install Ollama (ollama.com) and run: ollama pull qwen3-coder:30b" };
  for (const c of list) {
    try {
      const r = await fetch(`${c.url}/models`, { headers: authHeaders(cfg), signal: AbortSignal.timeout(1500) });
      if (!r.ok) continue;
      const j = (await r.json()) as { data?: Array<{ id: string }> };
      const models = (j.data ?? []).map((m) => m.id).filter((id) => !/embed|whisper|tts|rerank/i.test(id));
      if (!models.length) {
        value = { ok: false, server: c.name, baseUrl: c.url, models: [], error: `${c.name} is running but has no chat models. Try: ollama pull qwen3-coder:30b` };
        continue;
      }
      value = { ok: true, server: c.name, baseUrl: c.url, models, recommended: pickModel(models) };
      break;
    } catch { /* not running */ }
  }
  detectCache = { at: Date.now(), key, value };
  return value;
}

function authHeaders(cfg: LocalConfig): Record<string, string> {
  return cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
}

export class LocalProvider implements Provider {
  readonly id = "local";
  constructor(private readonly cfg: () => LocalConfig) {}

  async info(): Promise<ProviderInfo> {
    const d = await detectLocal(this.cfg());
    const chosen = this.cfg().model && d.models.includes(this.cfg().model!) ? this.cfg().model! : d.recommended;
    return {
      id: this.id,
      name: "Local model",
      available: d.ok,
      path: d.baseUrl,
      version: d.ok ? `${d.server} · ${chosen}` : undefined,
      note: d.ok ? "Runs on your machine. $0 per token, nothing leaves this computer." : d.error,
      liveApprovals: true,
      reportsUsage: true,
      persistentSystem: true,
      models: ["default", ...d.models],
    };
  }

  start(opts: StartOptions, h: SessionHandlers): AgentSession {
    return new LocalSession(this.cfg(), opts, h);
  }
}

// ------------------------------------------------------------------ tools

const TOOLS = [
  fn("list_dir", "List files and folders (recursive up to depth). Skips .git and node_modules.", { path: str("Folder, relative to the workspace. Default '.'"), depth: num("1-3, default 2") }, []),
  fn("search", "Search file contents with a regex across the workspace. Returns file:line: text.", { pattern: str("Regex"), path: str("Folder or file to search, default '.'"), glob: str("Optional filename glob like *.ts") }, ["pattern"]),
  fn("read_file", "Read a text file with line numbers. Use offset/limit for big files.", { path: str("File path"), offset: num("First line, 1-based"), limit: num("Number of lines, default 400") }, ["path"]),
  fn("edit_file", "Replace an exact, unique snippet in a file. Read the file first. Include enough context to be unique.", { path: str("File path"), old_string: str("Exact existing text"), new_string: str("Replacement text"), replace_all: { type: "boolean", description: "Replace every occurrence" } }, ["path", "old_string", "new_string"]),
  fn("write_file", "Create or overwrite a whole file. Prefer edit_file for changes to existing files.", { path: str("File path"), content: str("Full file content") }, ["path", "content"]),
  fn("run_command", "Run a shell command in the workspace (tests, builds, git). Output is truncated.", { command: str("The command"), timeout_sec: num("Default 120, max 600") }, ["command"]),
];

function str(description: string) { return { type: "string", description }; }
function num(description: string) { return { type: "number", description }; }
function fn(name: string, description: string, properties: Record<string, unknown>, required: string[]) {
  return { type: "function", function: { name, description, parameters: { type: "object", properties, required } } };
}

/** Map local tool calls onto the tool names vesyra's policy engine understands. */
function policyView(name: string, a: Record<string, unknown>): { tool: string; input: Record<string, unknown> } {
  switch (name) {
    case "read_file": return { tool: "Read", input: { file_path: a.path } };
    case "list_dir": return { tool: "LS", input: { path: a.path ?? "." } };
    case "search": return { tool: "Grep", input: { path: a.path ?? ".", pattern: a.pattern } };
    case "edit_file": return { tool: "Edit", input: { file_path: a.path } };
    case "write_file": return { tool: "Write", input: { file_path: a.path } };
    case "run_command": return { tool: "Bash", input: { command: a.command } };
    default: return { tool: name, input: a };
  }
}

const MAX_OUT = 12_000;
const clip = (s: string, n = MAX_OUT) => (s.length > n ? s.slice(0, n / 2) + `\n[... ${s.length - n} chars trimmed ...]\n` + s.slice(-n / 2) : s);
const SKIP = new Set([".git", "node_modules", ".next", "dist", "build", ".venv", "venv", "__pycache__", "target", ".vesyra"]);

type Msg = { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string; name?: string };
interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string } }

class LocalSession implements AgentSession {
  private messages: Msg[] = [];
  private _busy = false;
  private _alive = true;
  private abort: AbortController | null = null;
  private child: ReturnType<typeof spawn> | null = null;
  private model = "";
  private baseUrl = "";

  constructor(private readonly cfg: LocalConfig, private readonly opts: StartOptions, private readonly h: SessionHandlers) {
    const shell = platform() === "win32" ? "PowerShell" : "bash";
    this.messages.push({
      role: "system",
      content: [
        "You are a precise, autonomous coding agent working inside the user's project. You have tools; use them instead of guessing.",
        `Workspace: ${opts.cwd}. OS: ${platform()}. run_command uses ${shell}.`,
        "Method: 1) explore with list_dir and search, 2) read the relevant files, 3) make the smallest correct change with edit_file, 4) verify by running tests or the build when one exists, 5) reply.",
        "Rules: never invent file contents or APIs you have not read. Keep edits minimal and in the existing style. If a tool is denied, adapt or explain; do not retry the same call. Stop when the task is done.",
        "Reply style: short. Say what changed and how to verify. No preamble.",
        opts.systemAppend ?? "",
      ].filter(Boolean).join("\n\n"),
    });
    setTimeout(() => h.onEvent({ type: "session", sessionId: `local-${opts.threadId}` }), 0);
  }

  get busy(): boolean { return this._busy; }
  get alive(): boolean { return this._alive; }

  send(prompt: string): void {
    if (this._busy) throw new Error("A turn is already running.");
    this._busy = true;
    this.messages.push({ role: "user", content: prompt });
    void this.loop().catch((e: Error) => this.end(false, e.name === "AbortError" ? "Interrupted." : e.message));
  }

  private end(ok: boolean, error?: string, text?: string): void {
    if (!this._busy) return;
    this._busy = false;
    this.abort = null;
    this.h.onEvent({ type: "turn-end", ok, error, resultText: text, costUsdTurn: 0 });
  }

  private async resolveModel(): Promise<void> {
    const d = await detectLocal(this.cfg);
    if (!d.ok || !d.baseUrl) throw new Error(d.error ?? "Local model server not reachable.");
    this.baseUrl = d.baseUrl;
    const wanted = this.opts.model && this.opts.model !== "default" ? this.opts.model : this.cfg.model;
    this.model = wanted && d.models.includes(wanted) ? wanted : d.recommended!;
    if (wanted && wanted !== this.model) this.h.onEvent({ type: "notice", text: `Model "${wanted}" is not installed; using ${this.model}.` });
  }

  private async loop(): Promise<void> {
    if (!this.model) await this.resolveModel();
    let finalText = "";
    for (let step = 0; step < this.cfg.maxSteps; step++) {
      this.fitContext();
      const res = await this.complete();
      if (!this._busy) return;
      if (res.text) finalText = res.text;
      this.messages.push({ role: "assistant", content: res.text || null, tool_calls: res.calls.length ? res.calls : undefined });
      if (res.text.trim()) this.h.onEvent({ type: "text", text: res.text });
      if (!res.calls.length) return this.end(true, undefined, finalText);
      for (const call of res.calls) {
        if (!this._busy) return;
        const output = await this.runTool(call);
        this.messages.push({ role: "tool", tool_call_id: call.id, name: call.function.name, content: output });
      }
    }
    this.h.onEvent({ type: "notice", text: `Stopped after ${this.cfg.maxSteps} steps. Send "continue" to keep going.` });
    this.end(true, undefined, finalText);
  }

  /** One streamed chat completion. Returns the text and any tool calls. */
  private async complete(): Promise<{ text: string; calls: ToolCall[] }> {
    this.abort = new AbortController();
    const body = { model: this.model, messages: this.messages, tools: TOOLS, tool_choice: "auto", stream: true, temperature: 0.2, stream_options: { include_usage: true } };
    const r = await fetch(`${this.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authHeaders(this.cfg) },
      body: JSON.stringify(body),
      signal: this.abort.signal,
    });
    if (!r.ok || !r.body) {
      const t = await r.text().catch(() => "");
      throw new Error(`Local model error ${r.status}: ${t.slice(0, 300)}${/tool/i.test(t) ? " (this model may not support tool calling; try qwen3-coder or gpt-oss)" : ""}`);
    }
    let text = "";
    const calls: Array<{ id: string; name: string; args: string }> = [];
    let usage: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | undefined;
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += decoder.decode(chunk, { stream: true });
      let i: number;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line.startsWith("data:")) continue;
        const data = line.slice(5).trim();
        if (data === "[DONE]") continue;
        let j: Record<string, any>;
        try { j = JSON.parse(data); } catch { continue; }
        if (j.usage) usage = j.usage;
        const delta = j.choices?.[0]?.delta;
        if (!delta) continue;
        if (typeof delta.content === "string" && delta.content) {
          text += delta.content;
          this.h.onEvent({ type: "text-delta", text: delta.content });
        }
        for (const tc of delta.tool_calls ?? []) {
          const idx = typeof tc.index === "number" ? tc.index : calls.length;
          calls[idx] ??= { id: tc.id || `call_${idx}_${Date.now()}`, name: "", args: "" };
          if (tc.id) calls[idx]!.id = tc.id;
          if (tc.function?.name) calls[idx]!.name += tc.function.name;
          if (tc.function?.arguments) calls[idx]!.args += typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments);
        }
      }
    }
    // Some reasoning models wrap their thinking in <think> tags; keep it out of the transcript.
    const cleaned = text.replace(/<think>[\s\S]*?<\/think>/g, "").trim();
    const promptTok = usage?.prompt_tokens ?? estimateTokens(JSON.stringify(this.messages));
    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    this.h.onEvent({
      type: "usage",
      usage: { input: Math.max(0, promptTok - cached), output: usage?.completion_tokens ?? estimateTokens(text + calls.map((c) => c.args).join("")), cacheRead: cached, cacheWrite: 0 },
      estimated: !usage,
    });
    return { text: cleaned, calls: calls.filter((c) => c && c.name).map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: c.args || "{}" } })) };
  }

  private async runTool(call: ToolCall): Promise<string> {
    let args: Record<string, unknown>;
    try {
      args = JSON.parse(call.function.arguments || "{}");
    } catch {
      return "Error: tool arguments were not valid JSON. Call the tool again with valid JSON.";
    }
    const view = policyView(call.function.name, args);
    this.h.onEvent({ type: "tool", id: call.id, name: view.tool, input: view.input });
    const ans = await this.h.requestApproval(view);
    if (!ans.allow) {
      const msg = `Denied: ${ans.message ?? "not allowed"}`;
      this.h.onEvent({ type: "tool-result", id: call.id, output: msg, isError: true });
      return msg + ". Do not retry this exact call.";
    }
    let out: string;
    let isError = false;
    try {
      out = await this.exec(call.function.name, args);
    } catch (e) {
      out = `Error: ${(e as Error).message}`;
      isError = true;
    }
    this.h.onEvent({ type: "tool-result", id: call.id, output: out, isError });
    return clip(out);
  }

  private path(p: unknown): string {
    if (typeof p !== "string" || !p) return this.opts.cwd;
    return isAbsolute(p) ? p : resolve(this.opts.cwd, p);
  }

  private async exec(name: string, a: Record<string, unknown>): Promise<string> {
    switch (name) {
      case "list_dir": {
        const root = this.path(a.path);
        const depth = Math.min(3, Math.max(1, Number(a.depth) || 2));
        const out: string[] = [];
        const walk = (dir: string, d: number) => {
          if (out.length > 400) return;
          let entries;
          try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
          entries.sort((x, y) => Number(y.isDirectory()) - Number(x.isDirectory()) || x.name.localeCompare(y.name));
          for (const e of entries) {
            if (SKIP.has(e.name)) continue;
            const rel = relative(root, join(dir, e.name)).replace(/\\/g, "/");
            out.push(e.isDirectory() ? rel + "/" : rel);
            if (e.isDirectory() && d < depth) walk(join(dir, e.name), d + 1);
          }
        };
        walk(root, 1);
        return out.length ? out.join("\n") + (out.length > 400 ? "\n[... more entries]" : "") : "(empty)";
      }
      case "read_file": {
        const f = this.path(a.path);
        const st = statSync(f);
        if (st.isDirectory()) return "That is a folder. Use list_dir.";
        if (st.size > 5_000_000) return "File is larger than 5MB; use search instead.";
        const content = readFileSync(f, "utf8");
        if (content.includes("\u0000")) return "Binary file; not shown.";
        const lines = content.split("\n");
        const start = Math.max(1, Number(a.offset) || 1);
        const limit = Math.min(2000, Math.max(1, Number(a.limit) || 400));
        const slice = lines.slice(start - 1, start - 1 + limit);
        const body = slice.map((l, i) => `${String(start + i).padStart(5)}  ${l}`).join("\n");
        return body + (start - 1 + limit < lines.length ? `\n[... ${lines.length - (start - 1 + limit)} more lines; read with offset ${start + limit}]` : "");
      }
      case "search": {
        const pattern = String(a.pattern ?? "");
        if (!pattern) return "Error: pattern is required.";
        const target = this.path(a.path);
        const rg = resolveCommand("rg");
        if (rg) {
          const args = ["-n", "--no-heading", "--color=never", "-M", "300", "--max-count", "50", "-e", pattern];
          if (typeof a.glob === "string" && a.glob) args.push("-g", a.glob);
          args.push(target);
          const out = await this.capture(rg, args, 30);
          return out.trim() ? out.split("\n").slice(0, 150).map((l) => l.replace(this.opts.cwd + "/", "").replace(this.opts.cwd + "\\", "")).join("\n") : "No matches.";
        }
        let re: RegExp;
        try { re = new RegExp(pattern); } catch { return "Error: invalid regex."; }
        const hits: string[] = [];
        const globRe = typeof a.glob === "string" && a.glob ? new RegExp("^" + a.glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".") + "$") : null;
        const walk = (p: string) => {
          if (hits.length >= 150) return;
          let st;
          try { st = statSync(p); } catch { return; }
          if (st.isDirectory()) {
            for (const e of readdirSync(p)) if (!SKIP.has(e)) walk(join(p, e));
          } else if (st.size < 1_000_000 && (!globRe || globRe.test(p.split(/[\\/]/).pop()!))) {
            let text: string;
            try { text = readFileSync(p, "utf8"); } catch { return; }
            if (text.includes("\u0000")) return;
            text.split("\n").forEach((line, i) => {
              if (hits.length < 150 && re.test(line)) hits.push(`${relative(this.opts.cwd, p).replace(/\\/g, "/")}:${i + 1}: ${line.slice(0, 300)}`);
            });
          }
        };
        walk(target);
        return hits.length ? hits.join("\n") : "No matches.";
      }
      case "edit_file": {
        const f = this.path(a.path);
        const oldS = String(a.old_string ?? "");
        const newS = String(a.new_string ?? "");
        if (!oldS) return "Error: old_string is empty. Use write_file to create files.";
        const content = readFileSync(f, "utf8");
        const count = content.split(oldS).length - 1;
        if (count === 0) return "Error: old_string not found. Read the file again and copy the exact text, including whitespace.";
        if (count > 1 && !a.replace_all) return `Error: old_string appears ${count} times. Add surrounding lines to make it unique, or set replace_all.`;
        writeFileSync(f, a.replace_all ? content.split(oldS).join(newS) : content.replace(oldS, () => newS));
        return `Edited ${relative(this.opts.cwd, f)} (${a.replace_all ? count : 1} replacement${count > 1 && a.replace_all ? "s" : ""}).`;
      }
      case "write_file": {
        const f = this.path(a.path);
        if (!existsSync(dirname(f))) mkdirSync(dirname(f), { recursive: true });
        const content = String(a.content ?? "");
        writeFileSync(f, content);
        return `Wrote ${relative(this.opts.cwd, f)} (${content.split("\n").length} lines).`;
      }
      case "run_command": {
        const cmd = String(a.command ?? "");
        const timeout = Math.min(600, Math.max(5, Number(a.timeout_sec) || 120));
        const [bin, args] = platform() === "win32" ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd]] : ["/bin/bash", ["-lc", cmd]];
        return this.capture(bin, args as string[], timeout, true);
      }
      default:
        return `Error: unknown tool ${name}.`;
    }
  }

  private capture(bin: string, args: string[], timeoutSec: number, withCode = false): Promise<string> {
    return new Promise((resolveP) => {
      const child = spawn(bin, args, { cwd: this.opts.cwd, windowsHide: true, detached: platform() !== "win32", stdio: ["ignore", "pipe", "pipe"] });
      this.child = child;
      let out = "";
      const add = (d: Buffer) => { out = (out + d.toString()).slice(-200_000); };
      child.stdout?.on("data", add);
      child.stderr?.on("data", add);
      const timer = setTimeout(() => { out += `\n[timed out after ${timeoutSec}s]`; killTree(child); }, timeoutSec * 1000);
      child.on("error", (e) => { clearTimeout(timer); this.child = null; resolveP(`Error: ${e.message}`); });
      child.on("close", (code) => {
        clearTimeout(timer);
        this.child = null;
        resolveP(withCode ? `${clip(out.trim() || "(no output)")}\n[exit code ${code ?? "killed"}]` : out);
      });
    });
  }

  /** Keep the conversation inside the model's window: shrink old tool output first, then drop old turns. */
  private fitContext(): void {
    const budget = Math.floor(this.cfg.contextTokens * 0.72);
    const size = () => estimateTokens(JSON.stringify(this.messages));
    if (size() <= budget) return;
    for (let i = 1; i < this.messages.length - 6 && size() > budget; i++) {
      const m = this.messages[i]!;
      if (m.role === "tool" && m.content && m.content.length > 400) m.content = m.content.slice(0, 300) + "\n[older tool output trimmed by vesyra]";
    }
    while (size() > budget && this.messages.length > 4) {
      // Drop the oldest exchange after the system prompt, keeping tool call/result pairs together.
      let end = 2;
      while (end < this.messages.length - 2 && this.messages[end]!.role !== "user") end++;
      this.messages.splice(1, Math.max(1, end - 1));
    }
  }

  interrupt(): void {
    this.abort?.abort();
    if (this.child) killTree(this.child);
    this.end(false, "Interrupted.");
  }

  close(): void {
    this._alive = false;
    this.abort?.abort();
    if (this.child) killTree(this.child);
  }
}
