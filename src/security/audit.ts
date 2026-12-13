import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { ensureDir, sha256 } from "../util.js";
import { redactDeep } from "./redact.js";

/**
 * Append-only, hash-chained audit log. Each line carries the hash of the
 * previous line, so deleting or editing any entry breaks the chain and
 * `vesyra audit verify` reports exactly where.
 */

export interface AuditEntry {
  seq: number;
  ts: string;
  event: string;
  actor: string;
  data: Record<string, unknown>;
  prev: string;
  hash: string;
}

const GENESIS = "0".repeat(64);

function entryHash(e: Omit<AuditEntry, "hash">): string {
  return sha256(JSON.stringify([e.seq, e.ts, e.event, e.actor, e.data, e.prev]));
}

export class AuditLog {
  private last = GENESIS;
  private seq = 0;

  constructor(private readonly file: string) {
    ensureDir(dirname(file));
    if (existsSync(file)) {
      const lines = readFileSync(file, "utf8").trimEnd().split("\n").filter(Boolean);
      const tail = lines.at(-1);
      if (tail) {
        try {
          const e = JSON.parse(tail) as AuditEntry;
          this.last = e.hash;
          this.seq = e.seq;
        } catch { /* a corrupt tail is reported by verify() */ }
      }
    }
  }

  record(event: string, actor: string, data: Record<string, unknown> = {}): AuditEntry {
    const base = {
      seq: this.seq + 1,
      ts: new Date().toISOString(),
      event,
      actor,
      data: redactDeep(data),
      prev: this.last,
    };
    const entry: AuditEntry = { ...base, hash: entryHash(base) };
    appendFileSync(this.file, JSON.stringify(entry) + "\n", { mode: 0o600 });
    this.last = entry.hash;
    this.seq = entry.seq;
    return entry;
  }

  tail(n = 50): AuditEntry[] {
    if (!existsSync(this.file)) return [];
    return readFileSync(this.file, "utf8").trimEnd().split("\n").filter(Boolean).slice(-n).map((l) => {
      try { return JSON.parse(l) as AuditEntry; } catch { return null; }
    }).filter((x): x is AuditEntry => x !== null);
  }

  static verify(file: string): { ok: boolean; count: number; brokenAt?: number; reason?: string } {
    if (!existsSync(file)) return { ok: true, count: 0 };
    const lines = readFileSync(file, "utf8").trimEnd().split("\n").filter(Boolean);
    let prev = GENESIS;
    for (let i = 0; i < lines.length; i++) {
      let e: AuditEntry;
      try {
        e = JSON.parse(lines[i]!) as AuditEntry;
      } catch {
        return { ok: false, count: lines.length, brokenAt: i + 1, reason: "unparseable line" };
      }
      if (e.prev !== prev) return { ok: false, count: lines.length, brokenAt: i + 1, reason: "chain link mismatch (entry removed or reordered)" };
      const { hash, ...rest } = e;
      if (entryHash(rest) !== hash) return { ok: false, count: lines.length, brokenAt: i + 1, reason: "hash mismatch (entry edited)" };
      if (e.seq !== i + 1) return { ok: false, count: lines.length, brokenAt: i + 1, reason: "sequence gap" };
      prev = hash;
    }
    return { ok: true, count: lines.length };
  }
}
