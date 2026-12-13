import { readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { ensureDir, readJson, sha256, writeJson } from "../util.js";
import { redactText } from "../security/redact.js";

/**
 * Response cache for read-only questions ("Ask" mode).
 *
 * The key includes the provider, model, a fingerprint of the exact working tree
 * (HEAD + diff + untracked files) and the slimmed prompt, so a cached answer is
 * only ever served for the identical question about the identical code. Any
 * edit anywhere in the repo invalidates it automatically.
 */

export interface CacheEntry {
  key: string;
  answer: string;
  provider: string;
  model: string;
  tokens: number;
  costUsd: number;
  createdAt: number;
  hits: number;
}

export class ResponseCache {
  constructor(private readonly dir: string, private readonly ttlHours: () => number, private readonly maxEntries: () => number) {
    ensureDir(dir);
  }

  static key(parts: { provider: string; model: string; fingerprint: string; cwd: string; prompt: string }): string {
    return sha256(JSON.stringify([parts.provider, parts.model, parts.fingerprint, parts.cwd, parts.prompt.trim()]));
  }

  private file(key: string): string {
    return join(this.dir, key.slice(0, 2), key + ".json");
  }

  get(key: string): CacheEntry | undefined {
    const e = readJson<CacheEntry | null>(this.file(key), null);
    if (!e) return undefined;
    if (Date.now() - e.createdAt > this.ttlHours() * 3_600_000) {
      try { rmSync(this.file(key)); } catch { /* already gone */ }
      return undefined;
    }
    e.hits++;
    writeJson(this.file(key), e);
    return e;
  }

  set(entry: Omit<CacheEntry, "createdAt" | "hits">): void {
    writeJson(this.file(entry.key), { ...entry, answer: redactText(entry.answer), createdAt: Date.now(), hits: 0 });
    this.prune();
  }

  stats(): { entries: number; bytes: number } {
    let entries = 0;
    let bytes = 0;
    for (const f of this.allFiles()) {
      entries++;
      try { bytes += statSync(f).size; } catch { /* ignore */ }
    }
    return { entries, bytes };
  }

  clear(): number {
    const files = this.allFiles();
    for (const f of files) try { rmSync(f); } catch { /* ignore */ }
    return files.length;
  }

  private allFiles(): string[] {
    const out: string[] = [];
    let shards: string[] = [];
    try { shards = readdirSync(this.dir); } catch { return out; }
    for (const s of shards) {
      try { for (const f of readdirSync(join(this.dir, s))) out.push(join(this.dir, s, f)); } catch { /* not a dir */ }
    }
    return out;
  }

  private prune(): void {
    const files = this.allFiles();
    if (files.length <= this.maxEntries()) return;
    const withTime = files.map((f) => { try { return { f, t: statSync(f).mtimeMs }; } catch { return { f, t: 0 }; } }).sort((a, b) => a.t - b.t);
    for (const { f } of withTime.slice(0, files.length - this.maxEntries())) try { rmSync(f); } catch { /* ignore */ }
  }
}
