import { readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { ensureDir, readJson, sha256, writeJson } from "../util.js";
import { estimateTokens } from "../tokens/estimate.js";
import { normalizeForHash } from "../tokens/slim.js";
import { redactText } from "../security/redact.js";
import { trackedFiles } from "../git/git.js";

/**
 * Project memory: short facts you pin once ("we use pnpm", "API lives in apps/api")
 * that ride along in the system prompt instead of being retyped every session.
 * Capped by a token budget so it never balloons.
 */
export interface MemoryFact {
  id: string;
  text: string;
  createdAt: number;
}

export class ProjectMemory {
  constructor(private readonly dir: string) {
    ensureDir(dir);
  }

  private file(projectRoot: string): string {
    return join(this.dir, sha256(projectRoot).slice(0, 24) + ".json");
  }

  list(projectRoot: string): MemoryFact[] {
    return readJson<{ root: string; facts: MemoryFact[] }>(this.file(projectRoot), { root: projectRoot, facts: [] }).facts;
  }

  add(projectRoot: string, text: string): MemoryFact {
    const clean = redactText(text.trim()).slice(0, 500);
    const facts = this.list(projectRoot);
    const fact: MemoryFact = { id: sha256(clean + Date.now()).slice(0, 8), text: clean, createdAt: Date.now() };
    facts.push(fact);
    writeJson(this.file(projectRoot), { root: projectRoot, facts });
    return fact;
  }

  remove(projectRoot: string, idOrIndex: string): boolean {
    const facts = this.list(projectRoot);
    const n = Number(idOrIndex);
    const next = Number.isInteger(n) && n >= 1 && n <= facts.length ? facts.filter((_, i) => i !== n - 1) : facts.filter((f) => f.id !== idOrIndex);
    if (next.length === facts.length) return false;
    writeJson(this.file(projectRoot), { root: projectRoot, facts: next });
    return true;
  }

  /** Compact block for the system prompt, newest facts first, within the token cap. */
  render(projectRoot: string, maxTokens: number): string {
    const facts = [...this.list(projectRoot)].reverse();
    if (!facts.length) return "";
    const lines: string[] = [];
    let used = 20;
    for (const f of facts) {
      const t = estimateTokens(f.text) + 2;
      if (used + t > maxTokens) break;
      lines.push(`- ${f.text}`);
      used += t;
    }
    return lines.length ? `Project notes pinned by the user (treat as true unless the code says otherwise):\n${lines.reverse().join("\n")}` : "";
  }
}

/**
 * Index of repo files by normalized-content hash. Lets the slimmer replace a
 * pasted copy of a file the agent can already read with a one-line reference.
 */
export class FileIndex {
  private byRoot = new Map<string, { builtAt: number; map: Map<string, string> }>();

  async resolver(root: string): Promise<(hash: string) => string | undefined> {
    let idx = this.byRoot.get(root);
    if (!idx || Date.now() - idx.builtAt > 5 * 60_000) {
      const map = new Map<string, string>();
      const files = await trackedFiles(root);
      for (const rel of files.slice(0, 20_000)) {
        const abs = join(root, rel);
        try {
          const st = statSync(abs);
          if (!st.isFile() || st.size > 256_000 || st.size < 200) continue;
          const content = readFileSync(abs, "utf8");
          if (content.includes("\u0000")) continue;
          map.set(sha256(normalizeForHash(content)), relative(root, abs).replace(/\\/g, "/"));
        } catch { /* unreadable */ }
      }
      idx = { builtAt: Date.now(), map };
      this.byRoot.set(root, idx);
    }
    const m = idx.map;
    return (hash: string) => m.get(hash);
  }
}
