import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { Config, ModelPrice } from "../config.js";
import { dayKey } from "../util.js";

export interface Usage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageRecord extends Usage {
  ts: number;
  day: string;
  threadId: string;
  provider: string;
  model: string;
  costUsd: number;
  costKnown: boolean;
  estimated: boolean;
  /** Tokens avoided by the slimmer and by cache hits. */
  savedSlim: number;
  savedCache: number;
}

export interface Totals extends Usage {
  costUsd: number;
  savedSlim: number;
  savedCache: number;
  turns: number;
}

export const zeroUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
export const zeroTotals = (): Totals => ({ ...zeroUsage(), costUsd: 0, savedSlim: 0, savedCache: 0, turns: 0 });

export function addInto(t: Totals, r: Partial<UsageRecord> & Usage): Totals {
  t.input += r.input;
  t.output += r.output;
  t.cacheRead += r.cacheRead;
  t.cacheWrite += r.cacheWrite;
  t.costUsd += r.costUsd ?? 0;
  t.savedSlim += r.savedSlim ?? 0;
  t.savedCache += r.savedCache ?? 0;
  t.turns += 1;
  return t;
}

export function priceFor(model: string, prices: Record<string, ModelPrice>): ModelPrice | undefined {
  if (prices[model]) return prices[model];
  // Allow family keys like "opus" or "gpt-5" to match longer model ids.
  const key = Object.keys(prices).sort((a, b) => b.length - a.length).find((k) => model.toLowerCase().includes(k.toLowerCase()));
  return key ? prices[key] : undefined;
}

export function costFromPrice(u: Usage, p: ModelPrice): number {
  return (
    (u.input * p.input +
      u.output * p.output +
      u.cacheRead * (p.cacheRead ?? p.input * 0.1) +
      u.cacheWrite * (p.cacheWrite ?? p.input * 1.25)) /
    1_000_000
  );
}

/** Context fill: how much of the model window the last request used. */
export function contextFill(u: Usage, windowTokens = 200_000): number {
  return Math.min(1, (u.input + u.cacheRead + u.cacheWrite) / windowTokens);
}

export class Ledger {
  private today: Totals = zeroTotals();
  private todayKey = dayKey();

  constructor(private readonly file: string, private readonly cfg: () => Config) {
    for (const r of this.read(1)) if (r.day === this.todayKey) addInto(this.today, r);
  }

  record(r: Omit<UsageRecord, "ts" | "day" | "costUsd" | "costKnown"> & { costUsd?: number }): UsageRecord {
    let costUsd = r.costUsd ?? 0;
    let costKnown = r.costUsd !== undefined;
    if (!costKnown) {
      const p = priceFor(r.model, this.cfg().tokens.prices);
      if (p) {
        costUsd = costFromPrice(r, p);
        costKnown = true;
      }
    }
    const rec: UsageRecord = { ...r, ts: Date.now(), day: dayKey(), costUsd, costKnown };
    appendFileSync(this.file, JSON.stringify(rec) + "\n", { mode: 0o600 });
    if (rec.day !== this.todayKey) {
      this.todayKey = rec.day;
      this.today = zeroTotals();
    }
    addInto(this.today, rec);
    return rec;
  }

  todayTotals(): Totals {
    if (dayKey() !== this.todayKey) {
      this.todayKey = dayKey();
      this.today = zeroTotals();
    }
    return { ...this.today };
  }

  read(days = 7): UsageRecord[] {
    if (!existsSync(this.file)) return [];
    const cutoff = Date.now() - days * 86_400_000;
    const out: UsageRecord[] = [];
    for (const line of readFileSync(this.file, "utf8").split("\n")) {
      if (!line) continue;
      try {
        const r = JSON.parse(line) as UsageRecord;
        if (r.ts >= cutoff) out.push(r);
      } catch { /* skip corrupt lines */ }
    }
    return out;
  }

  summary(days = 7): { byDay: Record<string, Totals>; byProvider: Record<string, Totals>; total: Totals } {
    const byDay: Record<string, Totals> = {};
    const byProvider: Record<string, Totals> = {};
    const total = zeroTotals();
    for (const r of this.read(days)) {
      addInto((byDay[r.day] ??= zeroTotals()), r);
      addInto((byProvider[r.provider] ??= zeroTotals()), r);
      addInto(total, r);
    }
    return { byDay, byProvider, total };
  }
}

export interface BudgetStatus {
  level: "ok" | "warn" | "block";
  message?: string;
}

export function checkBudget(cfg: Config, today: Totals, thread: Totals): BudgetStatus {
  const { dailyBudgetUsd, threadTokenBudget, warnAt } = cfg.tokens;
  const threadTokens = thread.input + thread.output + thread.cacheWrite;
  if (dailyBudgetUsd !== null && today.costUsd >= dailyBudgetUsd) {
    return { level: "block", message: `Daily budget of $${dailyBudgetUsd.toFixed(2)} reached ($${today.costUsd.toFixed(2)} spent). Raise it in settings to continue.` };
  }
  if (threadTokenBudget !== null && threadTokens >= threadTokenBudget) {
    return { level: "block", message: `This thread hit its ${threadTokenBudget.toLocaleString()} token budget. Start a fresh thread (handoff is compact) or raise the budget.` };
  }
  if (dailyBudgetUsd !== null && today.costUsd >= dailyBudgetUsd * warnAt) {
    return { level: "warn", message: `${Math.round((today.costUsd / dailyBudgetUsd) * 100)}% of today's budget used.` };
  }
  if (threadTokenBudget !== null && threadTokens >= threadTokenBudget * warnAt) {
    return { level: "warn", message: `${Math.round((threadTokens / threadTokenBudget) * 100)}% of this thread's token budget used.` };
  }
  return { level: "ok" };
}
