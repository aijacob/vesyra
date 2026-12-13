import type { PermissionMode } from "../security/policy.js";
import { estimateTokens } from "../tokens/estimate.js";

/**
 * Auto-switch router. Picks the agent, model and effort for each message from
 * user-defined rules so cheap work goes to cheap agents and hard work goes to
 * strong ones. Classification is local regex work: routing never spends a token.
 *
 * Stickiness controls how often routing runs, because every switch costs a
 * compact handoff and a cold prompt cache on the new agent:
 *   "message" - evaluate every message
 *   "thread"  - evaluate on a thread's first message, then only signal rules
 *   "signal"  - only budget/context signal rules and limit fallbacks
 */

export type TaskKind = "question" | "edit" | "debug" | "review" | "plan" | "long";
export const TASK_KINDS: TaskKind[] = ["question", "edit", "debug", "review", "plan", "long"];
export type Stickiness = "message" | "thread" | "signal";

export interface RouteRule {
  id: string;
  name: string;
  enabled: boolean;
  when: {
    kinds?: TaskKind[];
    /** Case-insensitive regex tested against the message. */
    keywords?: string;
    minTokens?: number;
    maxTokens?: number;
    modes?: PermissionMode[];
    /** 0-1 share of the daily USD budget already spent. Makes this a signal rule. */
    budgetUsedAbove?: number;
    /** 0-1 share of the context window used by the last request. Makes this a signal rule. */
    contextFillAbove?: number;
  };
  use: { provider: string; model?: string; effort?: string };
}

export interface RoutingConfig {
  enabled: boolean;
  stickiness: Stickiness;
  fallbackOnLimits: boolean;
  /** Providers to fall back to, in order, when the current one hits a limit. */
  fallbackOrder: string[];
  /** Regex matched against agent errors to detect rate or usage limits. */
  limitPattern: string;
  rules: RouteRule[];
}

export function defaultRouting(): RoutingConfig {
  return {
    enabled: false,
    stickiness: "thread",
    fallbackOnLimits: true,
    fallbackOrder: ["claude", "codex", "acp:gemini", "acp:opencode", "local", "browser"],
    limitPattern: "rate.?limit|usage limit|quota|overloaded|too many requests|\\b429\\b|credit balance|limit reached|resets? at",
    rules: [
      {
        id: "budget-exhausted", name: "Budget nearly gone: free local model", enabled: true,
        when: { budgetUsedAbove: 0.95 },
        use: { provider: "local" },
      },
      {
        id: "budget-saver", name: "Budget saver", enabled: true,
        when: { budgetUsedAbove: 0.8 },
        use: { provider: "codex" },
      },
      {
        id: "basic-local", name: "Basic tasks to the free local model", enabled: true,
        when: { kinds: ["question"], maxTokens: 1200, keywords: "^(?![\\s\\S]*\\b(?:architecture|security|production|migrate|race condition)\\b)" },
        use: { provider: "local" },
      },
      {
        id: "basic-browser", name: "Basic questions to the browser model", enabled: true,
        when: { kinds: ["question"], maxTokens: 800 },
        use: { provider: "browser" },
      },
      {
        id: "quick-questions", name: "Quick questions to a light model", enabled: true,
        when: { kinds: ["question"], maxTokens: 1500 },
        use: { provider: "claude", model: "haiku", effort: "low" },
      },
      {
        id: "plans-reviews", name: "Plans and reviews", enabled: true,
        when: { kinds: ["plan", "review"] },
        use: { provider: "claude", model: "sonnet" },
      },
      {
        id: "heavy-work", name: "Debugging and big changes to the strongest model", enabled: true,
        when: { kinds: ["debug", "edit", "long"] },
        use: { provider: "claude", model: "default" },
      },
    ],
  };
}

const RE = {
  debug: /\b(?:error|exception|traceback|stack ?trace|fail(?:s|ed|ing|ure)?|broken|bug|crash(?:es|ed)?|regression|undefined is not|cannot read|segfault|panic|not working|doesn'?t work)\b/i,
  review: /\b(?:review|audit|critique|look over|sanity check|code smell|security check)\b/i,
  plan: /\b(?:plan|design|architect(?:ure)?|approach|strategy|roadmap|trade-?offs?|how should (?:i|we))\b/i,
  edit: /\b(?:add|implement|create|build|write|fix|change|update|refactor|rename|remove|delete|migrate|convert|make|generate|replace|upgrade|port)\b/i,
  questionStart: /^\s*(?:what|why|how|where|when|which|who|is|are|does|do|can|could|should|explain|describe|tell me|summari[sz]e)\b/i,
};

export function classifyTask(text: string, tokens = estimateTokens(text)): TaskKind[] {
  const kinds = new Set<TaskKind>();
  const head = text.slice(0, 4000);
  if (tokens > 6000) kinds.add("long");
  if (RE.debug.test(head)) kinds.add("debug");
  if (RE.review.test(head)) kinds.add("review");
  if (RE.plan.test(head)) kinds.add("plan");
  const firstLine = head.split("\n").find((l) => l.trim()) ?? "";
  const isQuestion = RE.questionStart.test(firstLine) || /\?\s*$/.test(firstLine.trim());
  if (RE.edit.test(head) && !(isQuestion && !/\b(?:please|can you|could you)\b/i.test(firstLine))) kinds.add("edit");
  if (isQuestion && !kinds.has("edit") && !kinds.has("debug")) kinds.add("question");
  if (!kinds.size) kinds.add(isQuestion ? "question" : "edit");
  return [...kinds];
}

export interface RouteContext {
  text: string;
  tokens: number;
  mode: PermissionMode;
  firstMessage: boolean;
  budgetUsed: number | null;
  contextFill: number;
  current: { provider: string; model: string; effort: string };
  available: Set<string>;
}

export interface RouteDecision {
  rule: RouteRule;
  use: { provider: string; model: string; effort: string };
  kinds: TaskKind[];
  reason: string;
  changed: boolean;
}

const isSignal = (r: RouteRule) => r.when.budgetUsedAbove !== undefined || r.when.contextFillAbove !== undefined;

function matches(r: RouteRule, ctx: RouteContext, kinds: TaskKind[]): string | null {
  const w = r.when;
  const why: string[] = [];
  if (w.kinds?.length) {
    const hit = w.kinds.filter((k) => kinds.includes(k));
    if (!hit.length) return null;
    why.push(hit.join("/"));
  }
  if (w.keywords) {
    try {
      if (!new RegExp(w.keywords, "i").test(ctx.text)) return null;
      why.push(`matched /${w.keywords}/`);
    } catch {
      return null;
    }
  }
  if (w.minTokens !== undefined && ctx.tokens < w.minTokens) return null;
  if (w.maxTokens !== undefined && ctx.tokens > w.maxTokens) return null;
  if (w.minTokens !== undefined || w.maxTokens !== undefined) why.push(`${ctx.tokens} tokens`);
  if (w.modes?.length && !w.modes.includes(ctx.mode)) return null;
  if (w.budgetUsedAbove !== undefined) {
    if (ctx.budgetUsed === null || ctx.budgetUsed < w.budgetUsedAbove) return null;
    why.push(`${Math.round(ctx.budgetUsed * 100)}% of daily budget used`);
  }
  if (w.contextFillAbove !== undefined) {
    if (ctx.contextFill < w.contextFillAbove) return null;
    why.push(`context ${Math.round(ctx.contextFill * 100)}% full`);
  }
  return why.join(", ") || "matches everything";
}

export function route(cfg: RoutingConfig, ctx: RouteContext): RouteDecision | null {
  if (!cfg.enabled) return null;
  const kinds = classifyTask(ctx.text, ctx.tokens);
  for (const r of cfg.rules) {
    if (!r.enabled) continue;
    const signal = isSignal(r);
    if (!signal) {
      if (cfg.stickiness === "signal") continue;
      if (cfg.stickiness === "thread" && !ctx.firstMessage) continue;
    }
    if (!ctx.available.has(r.use.provider)) continue;
    const why = matches(r, ctx, kinds);
    if (why === null) continue;
    const sameProvider = r.use.provider === ctx.current.provider;
    const use = {
      provider: r.use.provider,
      model: r.use.model || (sameProvider ? ctx.current.model : "default"),
      effort: r.use.effort || (sameProvider ? ctx.current.effort : "default"),
    };
    const changed = use.provider !== ctx.current.provider || use.model !== ctx.current.model || use.effort !== ctx.current.effort;
    return { rule: r, use, kinds, reason: `${r.name} (${why})`, changed };
  }
  return null;
}

export function isLimitError(cfg: RoutingConfig, error: string): boolean {
  try {
    return new RegExp(cfg.limitPattern, "i").test(error);
  } catch {
    return false;
  }
}

export function nextFallback(cfg: RoutingConfig, current: string, available: Set<string>, tried: Set<string>): string | null {
  for (const p of cfg.fallbackOrder) {
    if (p !== current && available.has(p) && !tried.has(p)) return p;
  }
  return null;
}

export function validateRouting(r: RoutingConfig): string[] {
  const errs: string[] = [];
  if (!["message", "thread", "signal"].includes(r.stickiness)) errs.push("routing.stickiness must be message|thread|signal");
  try { new RegExp(r.limitPattern, "i"); } catch { errs.push("routing.limitPattern is not a valid regex"); }
  if (!Array.isArray(r.fallbackOrder) || r.fallbackOrder.some((x) => typeof x !== "string")) errs.push("routing.fallbackOrder must be a list of agent ids");
  if (!Array.isArray(r.rules)) return [...errs, "routing.rules must be a list"];
  const ids = new Set<string>();
  r.rules.forEach((rule, i) => {
    const at = `routing.rules[${i}]`;
    if (!rule || typeof rule !== "object") return errs.push(`${at} must be an object`);
    if (typeof rule.id !== "string" || !/^[a-z0-9-]{1,40}$/.test(rule.id)) errs.push(`${at}.id must be lowercase letters, digits or dashes`);
    if (ids.has(rule.id)) errs.push(`${at}.id "${rule.id}" is duplicated`);
    ids.add(rule.id);
    if (typeof rule.name !== "string" || !rule.name.trim() || rule.name.length > 80) errs.push(`${at}.name is required (max 80 chars)`);
    if (!rule.use || typeof rule.use.provider !== "string" || !rule.use.provider) errs.push(`${at}.use.provider is required`);
    if (rule.use?.model !== undefined && (typeof rule.use.model !== "string" || !/^[A-Za-z0-9._:\-\[\]/@]{0,80}$/.test(rule.use.model))) errs.push(`${at}.use.model is invalid`);
    if (rule.use?.effort !== undefined && !/^(default|low|medium|high|xhigh|max|)$/.test(String(rule.use.effort))) errs.push(`${at}.use.effort is invalid`);
    const w = rule.when ?? {};
    if (w.kinds && (!Array.isArray(w.kinds) || w.kinds.some((k) => !TASK_KINDS.includes(k)))) errs.push(`${at}.when.kinds has an unknown task type`);
    if (w.keywords) { try { new RegExp(w.keywords, "i"); } catch { errs.push(`${at}.when.keywords is not a valid regex`); } }
    for (const k of ["budgetUsedAbove", "contextFillAbove"] as const) {
      if (w[k] !== undefined && (typeof w[k] !== "number" || w[k]! < 0 || w[k]! > 1)) errs.push(`${at}.when.${k} must be between 0 and 1`);
    }
    for (const k of ["minTokens", "maxTokens"] as const) {
      if (w[k] !== undefined && (typeof w[k] !== "number" || w[k]! < 0)) errs.push(`${at}.when.${k} must be a positive number`);
    }
    if (w.modes && (!Array.isArray(w.modes) || w.modes.some((m) => !["plan", "ask", "auto-edit", "full"].includes(m)))) errs.push(`${at}.when.modes has an unknown mode`);
  });
  return errs;
}
