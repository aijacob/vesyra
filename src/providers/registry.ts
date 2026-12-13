import type { Config } from "../config.js";
import { AcpProvider } from "./acp.js";
import { ClaudeProvider } from "./claude.js";
import { CodexProvider } from "./codex.js";
import { DemoProvider } from "./demo.js";
import { LocalProvider } from "./local.js";
import { BrowserHub, BrowserProvider } from "./browser.js";
import type { Provider, ProviderInfo } from "./types.js";

export class ProviderRegistry {
  private providers = new Map<string, Provider>();
  private infoCache: { at: number; list: ProviderInfo[] } | null = null;

  constructor(private readonly cfg: () => Config, readonly hub: BrowserHub = new BrowserHub()) {
    this.rebuild();
  }

  rebuild(): void {
    this.providers.clear();
    const c = this.cfg();
    if (c.providers.claude.enabled) this.providers.set("claude", new ClaudeProvider(() => this.cfg().providers.claude.command));
    if (c.providers.codex.enabled) this.providers.set("codex", new CodexProvider(() => this.cfg().providers.codex.command));
    if (c.providers.local.enabled) this.providers.set("local", new LocalProvider(() => this.cfg().providers.local));
    if (c.providers.browser.enabled) this.providers.set("browser", new BrowserProvider(this.hub));
    for (const a of c.providers.acp) {
      const p = new AcpProvider(() => this.cfg().providers.acp.find((x) => x.id === a.id) ?? a);
      this.providers.set(p.id, p);
    }
    if (process.env.VESYRA_DEMO === "1") this.providers.set("demo", new DemoProvider());
    this.infoCache = null;
  }

  invalidate(): void {
    this.infoCache = null;
  }

  get(id: string): Provider | undefined {
    return this.providers.get(id);
  }

  async list(force = false): Promise<ProviderInfo[]> {
    if (!force && this.infoCache && Date.now() - this.infoCache.at < 60_000) return this.infoCache.list;
    const list = await Promise.all([...this.providers.values()].map((p) => p.info().catch((e: Error) => ({ id: p.id, name: p.id, available: false, note: e.message, liveApprovals: false, reportsUsage: false, persistentSystem: false, models: ["default"] }) as ProviderInfo)));
    this.infoCache = { at: Date.now(), list };
    return list;
  }
}
