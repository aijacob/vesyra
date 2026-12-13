import type { ChildProcess } from "node:child_process";
import { killTree, MODEL_RE, onJsonLines, resolveCommand, spawnAgent, UUIDISH_RE } from "./spawn.js";
import type { AgentSession, Provider, ProviderInfo, SessionHandlers, StartOptions } from "./types.js";
import { probeVersion } from "./version.js";

/**
 * Codex CLI adapter (`codex exec --json`).
 *
 * Codex's non-interactive mode cannot pause for approvals, so safety comes from
 * its OS sandbox instead: plan/ask map to read-only, auto-edit maps to
 * workspace-write, and danger-full-access is only reachable when the user has
 * set security.allowFullAccess. Every command Codex runs is still checked by
 * vesyra's policy engine after the fact and flagged in the transcript.
 */
export class CodexProvider implements Provider {
  readonly id = "codex";
  constructor(private readonly command: () => string) {}

  async info(): Promise<ProviderInfo> {
    const path = resolveCommand(this.command());
    const version = path ? await probeVersion(path) : undefined;
    return {
      id: this.id,
      name: "Codex",
      available: !!path,
      path: path ?? undefined,
      version,
      note: path ? "Runs in Codex's OS sandbox: read-only in Plan/Ask, workspace-write in Auto-edit." : "Install the Codex CLI and run `codex login`.",
      liveApprovals: false,
      reportsUsage: true,
      persistentSystem: false,
      models: ["default", "gpt-5.5-codex", "gpt-5.5", "gpt-5-codex-mini"],
      efforts: ["default"],
    };
  }

  start(opts: StartOptions, h: SessionHandlers): AgentSession {
    const path = resolveCommand(this.command());
    if (!path) throw new Error("Codex CLI is not installed or not on PATH.");
    return new CodexSession(path, opts, h);
  }
}

function sandboxFor(mode: StartOptions["mode"]): string {
  switch (mode) {
    case "auto-edit": return "workspace-write";
    case "full": return "danger-full-access";
    default: return "read-only";
  }
}

class CodexSession implements AgentSession {
  private child: ChildProcess | null = null;
  private threadId: string | undefined;
  private _alive = true;
  private noticeSent = false;

  constructor(private readonly path: string, private readonly opts: StartOptions, private readonly h: SessionHandlers) {
    this.threadId = opts.resumeId;
  }

  get busy(): boolean { return this.child !== null; }
  get alive(): boolean { return this._alive; }

  send(prompt: string): void {
    if (this.child) throw new Error("A turn is already running.");
    const args = ["exec", "--json", "--skip-git-repo-check"];
    if (this.threadId) {
      if (!UUIDISH_RE.test(this.threadId)) throw new Error("Invalid session id.");
      args.push("resume", this.threadId, "-");
    } else {
      args.push("--sandbox", sandboxFor(this.opts.mode));
      if (this.opts.model && this.opts.model !== "default") {
        if (!MODEL_RE.test(this.opts.model)) throw new Error("Invalid model name.");
        args.push("--model", this.opts.model);
      }
      args.push("-");
    }
    if (!this.noticeSent && this.opts.mode === "ask") {
      this.noticeSent = true;
      this.h.onEvent({ type: "notice", text: "Codex can't pause for approvals in this mode, so it runs read-only. Switch to Auto-edit to let it write inside the workspace (still sandboxed)." });
    }

    const child = spawnAgent(this.path, args, { cwd: this.opts.cwd });
    this.child = child;
    let stderr = "";
    let ended = false;
    const end = (ok: boolean, error?: string) => {
      if (ended) return;
      ended = true;
      this.child = null;
      this.h.onEvent({ type: "turn-end", ok, error });
    };

    child.on("error", (e) => end(false, `Could not start Codex: ${e.message}`));
    child.stderr?.on("data", (d) => (stderr = (stderr + String(d)).slice(-4000)));
    child.on("exit", (code) => end(code === 0, code === 0 ? undefined : `Codex exited (${code ?? "signal"}). ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 400)}`));
    onJsonLines(child.stdout!, (m) => this.handle(m, end));

    const body = this.opts.systemAppend && !this.threadId ? `${this.opts.systemAppend}\n\n---\n\n${prompt}` : prompt;
    child.stdin?.on("error", () => { /* exit handler reports */ });
    child.stdin?.end(body);
  }

  private handle(m: Record<string, unknown>, end: (ok: boolean, error?: string) => void): void {
    const type = String(m.type ?? "");
    if (type === "thread.started" && typeof m.thread_id === "string") {
      this.threadId = m.thread_id;
      this.h.onEvent({ type: "session", sessionId: m.thread_id });
      return;
    }
    if (type === "item.started" || type === "item.completed") {
      const item = (m.item as Record<string, unknown>) ?? {};
      const id = String(item.id ?? "");
      const kind = String(item.type ?? item.item_type ?? "");
      if (kind === "agent_message" && type === "item.completed") this.h.onEvent({ type: "text", text: String(item.text ?? "") });
      else if (kind === "reasoning" && type === "item.completed") this.h.onEvent({ type: "thinking", text: String(item.text ?? "") });
      else if (kind === "command_execution") {
        if (type === "item.started") this.h.onEvent({ type: "tool", id, name: "shell", input: { command: String(item.command ?? "") } });
        else this.h.onEvent({ type: "tool-result", id, output: String(item.aggregated_output ?? ""), isError: typeof item.exit_code === "number" && item.exit_code !== 0 });
      } else if (kind === "file_change" && type === "item.completed") {
        const changes = Array.isArray(item.changes) ? (item.changes as Array<Record<string, unknown>>) : [];
        this.h.onEvent({ type: "tool", id, name: "Edit", input: { file_path: changes.map((c) => String(c.path ?? "")).join(", ") }, title: changes.map((c) => `${c.kind ?? "edit"} ${c.path ?? ""}`).join(", ") });
        this.h.onEvent({ type: "tool-result", id, output: "", isError: item.status === "failed" });
      } else if (kind === "mcp_tool_call") {
        if (type === "item.started") this.h.onEvent({ type: "tool", id, name: `mcp__${item.server ?? "server"}__${item.tool ?? "tool"}`, input: {} });
        else this.h.onEvent({ type: "tool-result", id, output: "", isError: item.status === "failed" });
      } else if (kind === "error") {
        this.h.onEvent({ type: "notice", text: String(item.message ?? "Codex reported an error") });
      }
      return;
    }
    if (type === "turn.completed") {
      const u = (m.usage as Record<string, number>) ?? {};
      const cached = u.cached_input_tokens ?? 0;
      this.h.onEvent({ type: "usage", usage: { input: Math.max(0, (u.input_tokens ?? 0) - cached), output: u.output_tokens ?? 0, cacheRead: cached, cacheWrite: 0 } });
      end(true);
      return;
    }
    if (type === "turn.failed") {
      const err = (m.error as Record<string, unknown>) ?? {};
      end(false, String(err.message ?? "Codex turn failed"));
      return;
    }
    if (type === "error") end(false, String(m.message ?? "Codex error"));
  }

  interrupt(): void {
    if (this.child) killTree(this.child, "SIGINT");
  }

  close(): void {
    this._alive = false;
    if (this.child) killTree(this.child);
  }
}
