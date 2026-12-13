import { estimateTokens } from "../tokens/estimate.js";
import type { AgentSession, Provider, ProviderInfo, SessionHandlers, StartOptions } from "./types.js";

/**
 * Demo agent. Enabled with VESYRA_DEMO=1. Lets you try the UI, approvals and
 * token meter without spending a single real token, and powers the e2e tests.
 *   - mention "test" and it asks to run `npm test`
 *   - mention "secret" and it tries to read .env (needs approval)
 *   - mention "wipe" and it tries `rm -rf /` (hard-blocked by policy)
 */
export class DemoProvider implements Provider {
  readonly id = "demo";
  async info(): Promise<ProviderInfo> {
    return {
      id: this.id, name: "Demo agent", available: true, version: "built-in",
      note: "Offline demo. Spends no tokens.", liveApprovals: true, reportsUsage: true,
      persistentSystem: true, models: ["default"],
    };
  }
  start(opts: StartOptions, h: SessionHandlers): AgentSession {
    return new DemoSession(opts, h);
  }
}

class DemoSession implements AgentSession {
  private _busy = false;
  private _alive = true;
  private cost = 0;
  private turn = 0;
  private cancelled = false;
  private readonly sessionId = "demo-" + Math.random().toString(36).slice(2, 10);

  constructor(private readonly opts: StartOptions, private readonly h: SessionHandlers) {
    setTimeout(() => h.onEvent({ type: "session", sessionId: opts.resumeId ?? this.sessionId, model: "demo-1" }), 10);
  }
  get busy(): boolean { return this._busy; }
  get alive(): boolean { return this._alive; }

  send(prompt: string): void {
    if (this._busy) throw new Error("busy");
    this._busy = true;
    this.cancelled = false;
    this.turn++;
    void this.run(prompt);
  }

  private async stream(text: string): Promise<void> {
    for (const word of text.split(/(?<= )/)) {
      if (this.cancelled) return;
      this.h.onEvent({ type: "text-delta", text: word });
      await new Promise((r) => setTimeout(r, 12));
    }
  }

  private async tool(id: string, name: string, input: Record<string, unknown>, output: string): Promise<void> {
    this.h.onEvent({ type: "tool", id, name, input });
    const ans = await this.h.requestApproval({ tool: name, input });
    this.h.onEvent({ type: "tool-result", id, output: ans.allow ? output : `Denied: ${ans.message ?? ""}`, isError: !ans.allow });
  }

  private async run(prompt: string): Promise<void> {
    const p = prompt.toLowerCase();
    if (p.includes("ratelimit")) {
      this._busy = false;
      this.h.onEvent({ type: "turn-end", ok: false, error: "API Error: 429 rate limit exceeded. Your limit resets at 7pm." });
      return;
    }
    await this.stream("Looking at the workspace. ");
    await this.tool(`t${this.turn}a`, "Read", { file_path: "package.json" }, '{ "name": "demo" }');
    if (p.includes("test")) await this.tool(`t${this.turn}b`, "Bash", { command: "npm test" }, "12 passing (340ms)");
    if (p.includes("secret")) await this.tool(`t${this.turn}c`, "Read", { file_path: ".env" }, "API_KEY=sk-ant-demo00000000000000000000000000000000");
    if (p.includes("wipe")) await this.tool(`t${this.turn}d`, "Bash", { command: "rm -rf /" }, "");
    const reply = `Done. I read package.json${p.includes("test") ? " and ran the tests" : ""}. This reply came from the offline demo agent, so it cost nothing.`;
    await this.stream("\n\n" + reply);
    const inTok = estimateTokens(prompt) + 1800;
    const outTok = estimateTokens(reply) + 40;
    const cacheRead = this.turn > 1 ? 1500 : 0;
    this.h.onEvent({ type: "usage", usage: { input: inTok - cacheRead, output: outTok, cacheRead, cacheWrite: this.turn === 1 ? 1500 : 0 }, messageId: `m${this.turn}` });
    this.cost += 0.0021 * this.turn;
    this._busy = false;
    this.h.onEvent({ type: "turn-end", ok: !this.cancelled, error: this.cancelled ? "Interrupted." : undefined, costUsdCumulative: this.cost });
  }

  interrupt(): void { this.cancelled = true; }
  close(): void { this._alive = false; }
}
