import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { PermissionMode } from "../security/policy.js";
import type { Totals, Usage } from "../tokens/ledger.js";
import { ensureDir, readJson, writeJson } from "../util.js";

export type ThreadStatus = "idle" | "running" | "waiting" | "error";

export interface ThreadMeta {
  id: string;
  title: string;
  /** Directory the agent runs in (the worktree path when isolated). */
  cwd: string;
  /** Directory the user picked. */
  baseCwd: string;
  /** Git root (or cwd when not a repo); key for project memory. */
  projectRoot: string;
  isGit: boolean;
  provider: string;
  model: string;
  mode: PermissionMode;
  effort: string;
  sessions: Record<string, string>;
  lastProvider?: string;
  pendingHandoff?: boolean;
  worktree?: { path: string; branch: string };
  createdAt: number;
  updatedAt: number;
  archived: boolean;
  status: ThreadStatus;
  totals: Totals;
  lastTurnUsage?: Usage;
  costCursor: Record<string, number>;
  allowList: string[];
  autoEditGranted: boolean;
  /** Per-thread auto-switch override. undefined follows the global setting. */
  autoRoute?: boolean;
  lastError?: string;
}

export type ThreadEvent = { id: string; ts: number } & (
  | { kind: "user"; text: string; slim?: { saved: number; notes: string[] }; cached?: boolean }
  | { kind: "assistant"; text: string; cached?: boolean }
  | { kind: "thinking"; text: string }
  | {
      kind: "tool";
      toolId: string;
      name: string;
      summary: string;
      status: "running" | "done" | "error" | "denied" | "waiting";
      output?: string;
      decision?: { decision: string; reason: string; by: string };
    }
  | { kind: "notice"; level: "info" | "warn" | "error"; text: string }
  | { kind: "turn"; ok: boolean; usage: Usage; costUsd: number | null; savedSlim: number; savedCache: number; durationMs: number; estimated: boolean; provider: string; model: string }
);

export class ThreadStore {
  private metas = new Map<string, ThreadMeta>();

  constructor(private readonly dir: string) {
    ensureDir(dir);
    for (const f of readdirSync(dir)) {
      if (!f.endsWith(".json")) continue;
      const m = readJson<ThreadMeta | null>(join(dir, f), null);
      if (m?.id) {
        // A crash mid-turn leaves "running"; nothing is running after a restart.
        if (m.status === "running" || m.status === "waiting") m.status = "idle";
        this.metas.set(m.id, m);
      }
    }
  }

  all(): ThreadMeta[] {
    return [...this.metas.values()].sort((a, b) => b.updatedAt - a.updatedAt);
  }

  get(id: string): ThreadMeta | undefined {
    return this.metas.get(id);
  }

  save(meta: ThreadMeta): void {
    meta.updatedAt = Date.now();
    this.metas.set(meta.id, meta);
    writeJson(join(this.dir, `${meta.id}.json`), meta);
  }

  append(threadId: string, ev: ThreadEvent): void {
    appendFileSync(join(this.dir, `${threadId}.jsonl`), JSON.stringify(ev) + "\n", { mode: 0o600 });
  }

  /** Events in order; later writes of the same id replace earlier ones in place. */
  events(threadId: string, limit = 2000): ThreadEvent[] {
    const f = join(this.dir, `${threadId}.jsonl`);
    if (!existsSync(f)) return [];
    const order: string[] = [];
    const byId = new Map<string, ThreadEvent>();
    for (const line of readFileSync(f, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const e = JSON.parse(line) as ThreadEvent;
        if (!byId.has(e.id)) order.push(e.id);
        byId.set(e.id, e);
      } catch { /* skip */ }
    }
    return order.slice(-limit).map((id) => byId.get(id)!);
  }

  remove(threadId: string): void {
    this.metas.delete(threadId);
    for (const ext of [".json", ".jsonl"]) {
      try { rmSync(join(this.dir, threadId + ext)); } catch { /* ignore */ }
    }
  }
}
