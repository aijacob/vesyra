import { existsSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Config } from "../config.js";
import { paths } from "../config.js";
import { ProjectMemory, FileIndex } from "../memory/project.js";
import { ResponseCache } from "../memory/cache.js";
import { buildHandoff } from "../memory/handoff.js";
import type { ProviderRegistry } from "../providers/registry.js";
import type { AgentEvent, AgentSession, ApprovalAnswer, ApprovalAsk } from "../providers/types.js";
import { AuditLog } from "../security/audit.js";
import { decide, type PermissionMode, type PolicyResult } from "../security/policy.js";
import { redactDeep, redactText } from "../security/redact.js";
import { estimateTokens } from "../tokens/estimate.js";
import { addInto, checkBudget, Ledger, zeroTotals, zeroUsage, type Usage } from "../tokens/ledger.js";
import { slimPrompt } from "../tokens/slim.js";
import { terseInstruction } from "../tokens/terse.js";
import { randomId, sha256 } from "../util.js";
import * as gitops from "../git/git.js";
import { route, isLimitError, nextFallback, classifyTask, type RouteDecision } from "./router.js";
import { ThreadStore, type ThreadEvent, type ThreadMeta } from "./store.js";

export interface PendingApproval {
  id: string;
  threadId: string;
  threadTitle: string;
  eventId?: string;
  tool: string;
  kind: string;
  summary: string;
  reason: string;
  createdAt: number;
  expiresAt: number;
}

interface Waiter extends PendingApproval {
  resolve: (a: ApprovalAnswer) => void;
  timer: NodeJS.Timeout;
}

interface TurnState {
  startedAt: number;
  provider: string;
  model: string;
  deltaBuf: string;
  deltaEventId: string;
  usage: Usage;
  estimated: boolean;
  costUsd: number | null;
  savedSlim: number;
  cacheKey?: string;
  answerParts: string[];
  toolEvents: Map<string, ThreadEvent & { kind: "tool" }>;
  error?: string;
  /** Original message, kept so a limit fallback can retry it on another agent. */
  userText: string;
  slimOn: boolean;
  tried: Set<string>;
}

interface Live {
  session: AgentSession;
  signature: string;
  idleTimer?: NodeJS.Timeout;
  turn?: TurnState;
}

export type Emit = (msg: Record<string, unknown>) => void;

const MODES: PermissionMode[] = ["plan", "ask", "auto-edit", "full"];

export class ThreadManager {
  readonly store = new ThreadStore(paths.threads());
  readonly memory = new ProjectMemory(paths.memory());
  readonly cache: ResponseCache;
  private files = new FileIndex();
  private live = new Map<string, Live>();
  private waiters = new Map<string, Waiter>();

  constructor(
    private readonly cfg: () => Config,
    private readonly providers: ProviderRegistry,
    readonly ledger: Ledger,
    readonly audit: AuditLog,
    private readonly emit: Emit,
  ) {
    this.cache = new ResponseCache(paths.cache(), () => this.cfg().cache.ttlHours, () => this.cfg().cache.maxEntries);
  }

  // ---------------------------------------------------------------- threads

  list(): ThreadMeta[] {
    return this.store.all();
  }

  approvals(): PendingApproval[] {
    return [...this.waiters.values()].map(({ resolve: _r, timer: _t, ...p }) => p);
  }

  async create(input: { cwd: string; provider: string; model?: string; mode?: PermissionMode; effort?: string; title?: string; worktree?: boolean }, actor: string): Promise<ThreadMeta> {
    const baseCwd = resolve(input.cwd);
    if (!existsSync(baseCwd) || !statSync(baseCwd).isDirectory()) throw new Error("That folder does not exist.");
    if (!this.providers.get(input.provider)) throw new Error("Unknown agent.");
    const mode = this.checkMode(input.mode ?? "ask");
    const root = await gitops.repoRoot(baseCwd);
    const id = randomId(9);
    const title = (input.title?.trim() || basename(baseCwd) || "New thread").slice(0, 80);
    let cwd = baseCwd;
    let worktree: ThreadMeta["worktree"];
    if (input.worktree) {
      if (!root) throw new Error("Isolated worktrees need a git repository.");
      const wt = await gitops.createWorktree(root, id, title);
      if (!wt.ok) throw new Error(`Could not create worktree: ${wt.error}`);
      cwd = wt.path!;
      worktree = { path: wt.path!, branch: wt.branch! };
    }
    const meta: ThreadMeta = {
      id, title, cwd, baseCwd, projectRoot: root ?? baseCwd, isGit: !!root,
      provider: input.provider, model: input.model || "default", mode, effort: input.effort || "default",
      sessions: {}, createdAt: Date.now(), updatedAt: Date.now(), archived: false, status: "idle",
      totals: zeroTotals(), costCursor: {}, allowList: [], autoEditGranted: false, worktree,
    };
    this.store.save(meta);
    this.audit.record("thread.create", actor, { threadId: id, cwd, provider: meta.provider, mode, worktree: worktree?.branch });
    this.emitMeta(meta);
    return meta;
  }

  update(threadId: string, patch: { title?: string; provider?: string; model?: string; mode?: PermissionMode; effort?: string; archived?: boolean; autoRoute?: boolean | null }, actor: string): ThreadMeta {
    const t = this.mustGet(threadId);
    if (patch.provider && patch.provider !== t.provider) {
      if (!this.providers.get(patch.provider)) throw new Error("Unknown agent.");
      t.provider = patch.provider;
      t.model = "default";
      t.effort = "default";
    }
    if (patch.model !== undefined) t.model = String(patch.model).slice(0, 120) || "default";
    if (patch.effort !== undefined) t.effort = String(patch.effort).slice(0, 20) || "default";
    if (patch.mode) {
      t.mode = this.checkMode(patch.mode);
      if (t.mode !== "ask") t.autoEditGranted = false;
      this.audit.record("thread.mode", actor, { threadId, mode: t.mode });
    }
    if (patch.title !== undefined) t.title = String(patch.title).trim().slice(0, 80) || t.title;
    if (patch.archived !== undefined) t.archived = !!patch.archived;
    if (patch.autoRoute !== undefined) t.autoRoute = patch.autoRoute === null ? undefined : !!patch.autoRoute;
    this.store.save(t);
    this.emitMeta(t);
    return t;
  }

  async remove(threadId: string, actor: string): Promise<void> {
    const t = this.mustGet(threadId);
    this.closeLive(threadId);
    if (t.worktree && t.isGit) await gitops.removeWorktree(t.projectRoot, t.worktree.path);
    this.store.remove(threadId);
    this.audit.record("thread.delete", actor, { threadId });
    this.emit({ t: "thread.removed", threadId });
  }

  history(threadId: string): ThreadEvent[] {
    this.mustGet(threadId);
    return this.store.events(threadId);
  }

  // ---------------------------------------------------------------- sending

  async send(threadId: string, rawText: string, opts: { slim?: boolean; useCache?: boolean; retry?: { tried: Set<string> } }, actor: string): Promise<void> {
    const t = this.mustGet(threadId);
    const text = rawText.trim();
    if (!text) return;
    if (!opts.retry && text.startsWith("/") && (await this.slash(t, text, actor))) return;

    const live = this.live.get(threadId);
    if (live?.session.busy || t.status === "running" || t.status === "waiting") throw new Error("The agent is still working on the last message. Stop it or wait.");

    const cfg = this.cfg();
    const budget = checkBudget(cfg, this.ledger.todayTotals(), t.totals);
    if (budget.level === "block") {
      this.push(t, { kind: "notice", level: "error", text: budget.message! });
      return;
    }
    if (budget.level === "warn") this.push(t, { kind: "notice", level: "warn", text: budget.message! });

    const family = t.provider === "claude" ? "claude" : t.provider === "codex" ? "codex" : "default";
    const level = opts.slim === false ? "off" : cfg.tokens.slim;
    const resolver = t.isGit && level !== "off" ? await this.files.resolver(t.projectRoot) : undefined;
    const slim = slimPrompt(text, level, { family, resolveFile: resolver, hash: sha256 });

    if (!opts.retry) {
      this.push(t, { kind: "user", text: redactText(text, cfg.security.redactSecrets), slim: slim.saved > 0 ? { saved: slim.saved, notes: slim.notes } : undefined });
      if (t.title === basename(t.baseCwd) && t.totals.turns === 0) {
        t.title = text.replace(/\s+/g, " ").slice(0, 60);
      }
      // Auto-switch: pick the agent/model/effort for this message from the user's rules.
      const decision = await this.routeFor(t, slim.text, slim.after);
      if (decision?.changed) {
        const from = `${t.provider}${t.model !== "default" ? "/" + t.model : ""}`;
        t.provider = decision.use.provider;
        t.model = decision.use.model;
        t.effort = decision.use.effort;
        const to = `${t.provider}${t.model !== "default" ? "/" + t.model : ""}${t.effort !== "default" ? " (" + t.effort + " effort)" : ""}`;
        this.push(t, { kind: "notice", level: "info", text: `Auto-switched ${from} → ${to}: ${decision.reason}.` });
        this.audit.record("route.switch", "router", { threadId: t.id, from, to, rule: decision.rule.id, kinds: decision.kinds });
        this.store.save(t);
        this.emitMeta(t);
      }
    }

    // Response cache: Plan mode only, keyed on the exact repo state.
    let cacheKey: string | undefined;
    if (cfg.cache.enabled && opts.useCache !== false && t.mode === "plan" && t.isGit) {
      const fp = await gitops.stateFingerprint(t.cwd);
      if (fp) {
        cacheKey = ResponseCache.key({ provider: t.provider, model: t.model, fingerprint: fp, cwd: t.cwd, prompt: slim.text });
        const hit = this.cache.get(cacheKey);
        if (hit) {
          this.push(t, { kind: "assistant", text: hit.answer, cached: true });
          const saved = hit.tokens;
          this.ledger.record({ threadId: t.id, provider: t.provider, model: t.model, ...zeroUsage(), costUsd: 0, estimated: false, savedSlim: slim.saved, savedCache: saved });
          addInto(t.totals, { ...zeroUsage(), costUsd: 0, savedSlim: slim.saved, savedCache: saved });
          this.push(t, { kind: "turn", ok: true, usage: zeroUsage(), costUsd: 0, savedSlim: slim.saved, savedCache: saved, durationMs: 0, estimated: false, provider: t.provider, model: t.model });
          this.store.save(t);
          this.emitMeta(t);
          this.emitUsage(t);
          return;
        }
      }
    }

    // Compact handoff when the agent changed or the user asked for a fresh context.
    let prompt = slim.text;
    const switched = !!t.lastProvider && t.lastProvider !== t.provider && !t.sessions[t.provider];
    if (switched || t.pendingHandoff) {
      const handoff = await buildHandoff(t, this.store.events(t.id), switched ? t.lastProvider! : t.provider);
      if (handoff) {
        prompt = `${handoff}\n\n---\n\n${prompt}`;
        this.push(t, { kind: "notice", level: "info", text: `Sent a compact handoff (${estimateTokens(handoff).toLocaleString()} tokens) instead of replaying the whole thread.` });
      }
      t.pendingHandoff = false;
    }

    let session: AgentSession;
    try {
      session = this.ensureSession(t);
    } catch (e) {
      this.push(t, { kind: "notice", level: "error", text: (e as Error).message });
      t.status = "error";
      t.lastError = (e as Error).message;
      this.store.save(t);
      this.emitMeta(t);
      return;
    }
    const lv = this.live.get(t.id)!;
    if (lv.idleTimer) clearTimeout(lv.idleTimer);
    lv.turn = {
      startedAt: Date.now(), provider: t.provider, model: t.model, deltaBuf: "", deltaEventId: randomId(),
      usage: zeroUsage(), estimated: false, costUsd: null, savedSlim: slim.saved, cacheKey, answerParts: [], toolEvents: new Map(),
      userText: text, slimOn: opts.slim !== false, tried: new Set([...(opts.retry?.tried ?? []), t.provider]),
    };
    t.status = "running";
    t.lastError = undefined;
    t.lastProvider = t.provider;
    this.store.save(t);
    this.emitMeta(t);
    try {
      session.send(prompt);
    } catch (e) {
      lv.turn = undefined;
      t.status = "error";
      this.store.save(t);
      this.push(t, { kind: "notice", level: "error", text: (e as Error).message });
      this.emitMeta(t);
    }
  }

  private async availableProviders(): Promise<Set<string>> {
    return new Set((await this.providers.list()).filter((p) => p.available).map((p) => p.id));
  }

  private routeContext(t: ThreadMeta, text: string, tokens: number, available: Set<string>) {
    const cfg = this.cfg();
    const today = this.ledger.todayTotals();
    const last = t.lastTurnUsage;
    return {
      text, tokens, mode: t.mode, firstMessage: t.totals.turns === 0,
      budgetUsed: cfg.tokens.dailyBudgetUsd ? today.costUsd / cfg.tokens.dailyBudgetUsd : null,
      contextFill: last ? Math.min(1, (last.input + last.cacheRead + last.cacheWrite) / 200_000) : 0,
      current: { provider: t.provider, model: t.model, effort: t.effort },
      available,
    };
  }

  private async routeFor(t: ThreadMeta, text: string, tokens: number): Promise<RouteDecision | null> {
    const cfg = this.cfg();
    if (!cfg.routing.enabled || t.autoRoute === false) return null;
    return route(cfg.routing, this.routeContext(t, text, tokens, await this.availableProviders()));
  }

  /** Dry run for the settings screen: which rule would fire for this text, and why. */
  async previewRoute(threadId: string | undefined, text: string, routing = this.cfg().routing): Promise<{ kinds: string[]; tokens: number; decision: RouteDecision | null; note?: string }> {
    const t = threadId ? this.store.get(threadId) : undefined;
    const tokens = estimateTokens(text);
    const available = await this.availableProviders();
    const base: ThreadMeta = t ?? ({ provider: [...available][0] ?? "claude", model: "default", effort: "default", mode: "ask", totals: zeroTotals() } as ThreadMeta);
    const decision = route({ ...routing, enabled: true }, this.routeContext(base, text, tokens, available));
    const note = !decision ? "No rule matched, so the thread keeps its current agent." : decision.changed ? undefined : "The matching rule already equals the thread's current agent, so nothing changes.";
    return { kinds: classifyTask(text, tokens), tokens, decision, note };
  }

  interrupt(threadId: string, actor: string): void {
    const lv = this.live.get(threadId);
    for (const w of this.waiters.values()) if (w.threadId === threadId) this.resolveApproval(w.id, "deny", actor, "Stopped by user.");
    lv?.session.interrupt();
    this.audit.record("thread.interrupt", actor, { threadId });
  }

  private sessionSignature(t: ThreadMeta): string {
    const cfg = this.cfg();
    return JSON.stringify([t.provider, t.model, t.effort, t.mode === "plan" ? "plan" : "act", cfg.tokens.terse, this.memory.list(t.projectRoot).length]);
  }

  private systemAppend(t: ThreadMeta): string {
    const cfg = this.cfg();
    const parts = [terseInstruction(cfg.tokens.terse)];
    if (cfg.memory.enabled) parts.push(this.memory.render(t.projectRoot, cfg.memory.maxTokens));
    return parts.filter(Boolean).join("\n\n");
  }

  private ensureSession(t: ThreadMeta): AgentSession {
    const sig = this.sessionSignature(t);
    const existing = this.live.get(t.id);
    if (existing && existing.session.alive && existing.signature === sig) return existing.session;
    if (existing) this.closeLive(t.id);
    const provider = this.providers.get(t.provider);
    if (!provider) throw new Error(`Agent "${t.provider}" is not enabled.`);
    const session = provider.start(
      { threadId: t.id, cwd: t.cwd, model: t.model, mode: t.mode, effort: t.effort, resumeId: t.sessions[t.provider], systemAppend: this.systemAppend(t) },
      { onEvent: (e) => this.onAgentEvent(t.id, e), requestApproval: (req) => this.requestApproval(t.id, req) },
    );
    this.live.set(t.id, { session, signature: sig });
    return session;
  }

  private closeLive(threadId: string): void {
    const lv = this.live.get(threadId);
    if (!lv) return;
    if (lv.idleTimer) clearTimeout(lv.idleTimer);
    lv.session.close();
    this.live.delete(threadId);
  }

  shutdown(): void {
    for (const id of [...this.live.keys()]) this.closeLive(id);
    for (const w of this.waiters.values()) clearTimeout(w.timer);
  }

  // ---------------------------------------------------------------- agent events

  private onAgentEvent(threadId: string, e: AgentEvent): void {
    const t = this.store.get(threadId);
    const lv = this.live.get(threadId);
    if (!t) return;
    const turn = lv?.turn;
    const redactOn = this.cfg().security.redactSecrets;

    switch (e.type) {
      case "session":
        if (e.sessionId && t.sessions[t.provider] !== e.sessionId) {
          t.sessions[t.provider] = e.sessionId;
          this.store.save(t);
        }
        return;
      case "text-delta":
        if (!turn) return;
        turn.deltaBuf += e.text;
        this.emit({ t: "thread.delta", threadId, id: turn.deltaEventId, text: redactText(e.text, redactOn) });
        return;
      case "text":
        if (!turn) return;
        if (e.text.trim()) {
          turn.answerParts.push(e.text);
          this.push(t, { kind: "assistant", text: redactText(e.text, redactOn) });
        }
        turn.deltaBuf = "";
        turn.deltaEventId = randomId();
        this.emit({ t: "thread.delta.reset", threadId });
        return;
      case "thinking":
        return; // not persisted: saves disk and screen; agents keep their own record
      case "tool": {
        if (!turn) return;
        const pol = decide({ tool: e.name, input: e.input, cwd: t.cwd, mode: t.mode });
        const ev = this.push(t, { kind: "tool", toolId: e.id, name: e.name, summary: redactText(e.title || pol.summary, redactOn), status: "running" }) as ThreadEvent & { kind: "tool" };
        turn.toolEvents.set(e.id, ev);
        // Agents without live approvals (Codex): flag what policy would have blocked.
        const info = this.providers.get(t.provider);
        if (info && t.provider === "codex" && pol.decision === "deny") {
          this.push(t, { kind: "notice", level: "error", text: `Policy alert: Codex ran something vesyra would have blocked (${pol.reason}) Its sandbox limited the blast radius. Review the diff.` });
          this.audit.record("policy.alert", "codex", { threadId, summary: pol.summary, reason: pol.reason });
        }
        return;
      }
      case "tool-result": {
        if (!turn) return;
        const ev = turn.toolEvents.get(e.id);
        if (!ev) return;
        if (ev.status !== "denied") ev.status = e.isError ? "error" : "done";
        ev.output = redactText(e.output.length > 4000 ? e.output.slice(0, 4000) + `\n[... ${e.output.length - 4000} more chars]` : e.output, redactOn);
        this.replace(t, ev);
        return;
      }
      case "usage":
        if (!turn) return;
        turn.usage.input += e.usage.input;
        turn.usage.output += e.usage.output;
        turn.usage.cacheRead += e.usage.cacheRead;
        turn.usage.cacheWrite += e.usage.cacheWrite;
        if (e.estimated) turn.estimated = true;
        t.lastTurnUsage = e.usage;
        this.emit({ t: "thread.liveUsage", threadId, usage: turn.usage, estimated: turn.estimated });
        return;
      case "notice":
        this.push(t, { kind: "notice", level: "warn", text: redactText(e.text, redactOn) });
        return;
      case "turn-end":
        this.finishTurn(t, e);
        return;
      case "exit": {
        const cur = this.live.get(threadId);
        if (cur && !cur.session.alive) this.live.delete(threadId);
        return;
      }
    }
  }

  private finishTurn(t: ThreadMeta, e: Extract<AgentEvent, { type: "turn-end" }>): void {
    const lv = this.live.get(t.id);
    const turn = lv?.turn;
    if (!turn) return;
    lv!.turn = undefined;
    const redactOn = this.cfg().security.redactSecrets;

    if (turn.deltaBuf.trim()) {
      turn.answerParts.push(turn.deltaBuf);
      this.push(t, { kind: "assistant", text: redactText(turn.deltaBuf, redactOn) });
      this.emit({ t: "thread.delta.reset", threadId: t.id });
    }

    // Claude reports a cumulative session cost; convert it to this turn's share.
    let costUsd: number | undefined = e.costUsdTurn;
    const sid = t.sessions[t.provider];
    if (typeof e.costUsdCumulative === "number" && sid) {
      const prev = t.costCursor[sid] ?? 0;
      costUsd = e.costUsdCumulative >= prev ? e.costUsdCumulative - prev : e.costUsdCumulative;
      t.costCursor[sid] = e.costUsdCumulative;
    }

    const rec = this.ledger.record({
      threadId: t.id, provider: turn.provider, model: turn.model, ...turn.usage,
      costUsd, estimated: turn.estimated, savedSlim: turn.savedSlim, savedCache: 0,
    });
    addInto(t.totals, rec);
    this.push(t, {
      kind: "turn", ok: e.ok, usage: turn.usage, costUsd: rec.costKnown ? rec.costUsd : null,
      savedSlim: turn.savedSlim, savedCache: 0, durationMs: Date.now() - turn.startedAt, estimated: turn.estimated,
      provider: turn.provider, model: turn.model,
    });
    if (!e.ok && e.error) this.push(t, { kind: "notice", level: "error", text: redactText(e.error, redactOn) });

    const answer = turn.answerParts.join("\n\n").trim() || e.resultText || "";
    if (e.ok && turn.cacheKey && answer) {
      this.cache.set({ key: turn.cacheKey, answer, provider: turn.provider, model: turn.model, tokens: turn.usage.input + turn.usage.output + turn.usage.cacheRead + turn.usage.cacheWrite, costUsd: rec.costUsd });
    }

    t.status = e.ok ? "idle" : "error";
    t.lastError = e.ok ? undefined : e.error;
    this.store.save(t);
    this.emitMeta(t);
    this.emitUsage(t);

    // Limit fallback: retry the same message on the next agent in the user's order.
    const routing = this.cfg().routing;
    if (!e.ok && e.error && routing.enabled && routing.fallbackOnLimits && t.autoRoute !== false && isLimitError(routing, e.error)) {
      void this.availableProviders().then((avail) => {
        const next = nextFallback(routing, t.provider, avail, turn.tried);
        if (!next) {
          this.push(t, { kind: "notice", level: "warn", text: "Every fallback agent is at a limit or unavailable. Try again later." });
          return;
        }
        const from = t.provider;
        t.provider = next;
        t.model = "default";
        t.effort = "default";
        t.status = "idle";
        this.store.save(t);
        this.emitMeta(t);
        this.push(t, { kind: "notice", level: "warn", text: `${from} hit a limit. Retrying on ${next} with a compact handoff.` });
        this.audit.record("route.fallback", "router", { threadId: t.id, from, to: next });
        void this.send(t.id, turn.userText, { slim: turn.slimOn, useCache: false, retry: { tried: turn.tried } }, "router").catch((err: Error) => {
          this.push(t, { kind: "notice", level: "error", text: `Fallback failed: ${err.message}` });
        });
      });
    }

    if (lv) {
      const mins = this.cfg().idleKillMinutes;
      lv.idleTimer = setTimeout(() => this.closeLive(t.id), mins * 60_000);
      lv.idleTimer.unref();
    }
  }

  // ---------------------------------------------------------------- approvals

  private async requestApproval(threadId: string, req: ApprovalAsk): Promise<ApprovalAnswer> {
    const t = this.store.get(threadId);
    if (!t) return { allow: false, message: "Thread no longer exists." };
    const cfg = this.cfg();
    const effectiveMode: PermissionMode = t.mode === "ask" && t.autoEditGranted ? "auto-edit" : t.mode;
    const pol: PolicyResult = decide({ tool: req.tool, input: req.input, cwd: t.cwd, mode: effectiveMode, kindHint: req.kindHint }, cfg.policy.rules);
    const turn = this.live.get(threadId)?.turn;
    const toolEv = turn ? [...turn.toolEvents.values()].reverse().find((ev) => ev.name === req.tool && !ev.decision) : undefined;
    const summary = redactText(req.title && req.title !== req.tool ? `${req.title}: ${pol.summary}` : pol.summary, cfg.security.redactSecrets);

    const settle = (decision: "allow" | "deny", reason: string, by: string): ApprovalAnswer => {
      if (toolEv) {
        toolEv.decision = { decision, reason, by };
        if (decision === "deny") toolEv.status = "denied";
        else if (toolEv.status === "waiting") toolEv.status = "running";
        this.replace(t, toolEv);
      }
      return decision === "allow" ? { allow: true } : { allow: false, message: reason };
    };

    if (pol.decision === "deny") {
      this.audit.record("policy.deny", "policy", { threadId, tool: req.tool, summary, reason: pol.reason, hard: !!pol.hard });
      return settle("deny", pol.reason, "policy");
    }
    if (pol.decision === "ask" && t.allowList.includes(summary)) {
      return settle("allow", "Allowed earlier in this thread.", "thread rule");
    }
    if (pol.decision === "allow") {
      if (pol.kind === "bash") this.audit.record("tool.auto-allow", "policy", { threadId, summary, reason: pol.reason });
      return settle("allow", pol.reason, "policy");
    }

    // Ask a human.
    const id = randomId(8);
    const timeoutMs = cfg.security.approvalTimeoutSeconds * 1000;
    if (toolEv) {
      toolEv.status = "waiting";
      this.replace(t, toolEv);
    }
    t.status = "waiting";
    this.store.save(t);
    this.emitMeta(t);
    return new Promise<ApprovalAnswer>((resolveP) => {
      const timer = setTimeout(() => this.resolveApproval(id, "deny", "timeout", "No answer in time, so vesyra denied it."), timeoutMs);
      timer.unref();
      const w: Waiter = {
        id, threadId, threadTitle: t.title, eventId: toolEv?.id, tool: req.tool, kind: pol.kind, summary, reason: pol.reason,
        createdAt: Date.now(), expiresAt: Date.now() + timeoutMs, timer,
        resolve: (a) => resolveP(a),
      };
      this.waiters.set(id, w);
      const { resolve: _r, timer: _t, ...pub } = w;
      this.emit({ t: "approval.new", approval: pub });
    }).then((ans) => settle(ans.allow ? "allow" : "deny", ans.message || (ans.allow ? "Approved." : "Denied."), "you"));
  }

  resolveApproval(id: string, decision: "allow" | "allow-thread" | "deny", actor: string, message?: string): boolean {
    const w = this.waiters.get(id);
    if (!w) return false;
    this.waiters.delete(id);
    clearTimeout(w.timer);
    const t = this.store.get(w.threadId);
    if (t) {
      if (decision === "allow-thread") {
        if (w.kind === "write") t.autoEditGranted = true;
        else if (!t.allowList.includes(w.summary)) t.allowList.push(w.summary);
      }
      if (t.status === "waiting" && ![...this.waiters.values()].some((x) => x.threadId === t.id)) t.status = "running";
      this.store.save(t);
      this.emitMeta(t);
    }
    this.audit.record(decision === "deny" ? "approval.deny" : "approval.allow", actor, { threadId: w.threadId, tool: w.tool, summary: w.summary, scope: decision });
    this.emit({ t: "approval.done", id, decision });
    w.resolve(decision === "deny" ? { allow: false, message: message || `Denied by ${actor}.` } : { allow: true, message: `Approved by ${actor}.` });
    return true;
  }

  // ---------------------------------------------------------------- slash commands

  private async slash(t: ThreadMeta, text: string, actor: string): Promise<boolean> {
    const [cmd, ...rest] = text.split(/\s+/);
    const arg = rest.join(" ").trim();
    switch (cmd) {
      case "/remember": {
        if (!arg) return this.note(t, "Usage: /remember <fact about this project>");
        const f = this.memory.add(t.projectRoot, arg);
        this.audit.record("memory.add", actor, { project: t.projectRoot, id: f.id });
        return this.note(t, `Pinned to project memory. It rides along in the system prompt from the next session (${estimateTokens(f.text)} tokens).`);
      }
      case "/forget": {
        const ok = arg && this.memory.remove(t.projectRoot, arg);
        return this.note(t, ok ? "Removed from project memory." : "Usage: /forget <number from /memory>");
      }
      case "/memory": {
        const facts = this.memory.list(t.projectRoot);
        return this.note(t, facts.length ? "Project memory:\n" + facts.map((f, i) => `${i + 1}. ${f.text}`).join("\n") : "Project memory is empty. Add facts with /remember.");
      }
      case "/fresh": {
        this.closeLive(t.id);
        delete t.sessions[t.provider];
        t.pendingHandoff = true;
        this.store.save(t);
        return this.note(t, "Context reset. Your next message starts a fresh agent session with a compact summary of this thread instead of the full history.");
      }
      case "/cost": {
        const x = t.totals;
        const today = this.ledger.todayTotals();
        return this.note(t, `This thread: ${(x.input + x.cacheRead + x.cacheWrite).toLocaleString()} in, ${x.output.toLocaleString()} out, $${x.costUsd.toFixed(4)}. Saved ${(x.savedSlim + x.savedCache).toLocaleString()} tokens.\nToday: $${today.costUsd.toFixed(4)} across ${today.turns} turns.`);
      }
      case "/help":
        return this.note(t, "/remember <fact>  pin a project fact\n/memory  list pinned facts\n/forget <n>  unpin a fact\n/fresh  reset agent context with a compact summary\n/cost  thread and daily spend");
      default:
        return false;
    }
  }

  private note(t: ThreadMeta, text: string): true {
    this.push(t, { kind: "notice", level: "info", text });
    return true;
  }

  // ---------------------------------------------------------------- git

  async gitAction(threadId: string, action: "diff" | "commit" | "push" | "pr", arg: string, actor: string): Promise<unknown> {
    const t = this.mustGet(threadId);
    if (!t.isGit) throw new Error("This thread is not in a git repository.");
    switch (action) {
      case "diff":
        return gitops.diff(t.cwd);
      case "commit": {
        const r = await gitops.commitAll(t.cwd, arg);
        this.audit.record("git.commit", actor, { threadId, ok: r.ok });
        this.push(t, { kind: "notice", level: r.ok ? "info" : "error", text: r.ok ? `Committed: ${arg.split("\n")[0]}` : `Commit failed: ${r.out}` });
        return r;
      }
      case "push": {
        const r = await gitops.push(t.cwd);
        this.audit.record("git.push", actor, { threadId, ok: r.ok });
        this.push(t, { kind: "notice", level: r.ok ? "info" : "error", text: r.ok ? "Pushed the branch." : `Push failed: ${r.out}` });
        return r;
      }
      case "pr": {
        const r = await gitops.openPullRequest(t.cwd, arg || t.title);
        this.audit.record("git.pr", actor, { threadId, ok: r.ok });
        this.push(t, { kind: "notice", level: r.ok ? "info" : "error", text: r.ok ? `Pull request: ${r.out.split("\n").pop()}` : `PR failed: ${r.out}` });
        return r;
      }
    }
  }

  // ---------------------------------------------------------------- helpers

  private checkMode(mode: string): PermissionMode {
    if (!MODES.includes(mode as PermissionMode)) throw new Error("Unknown mode.");
    if (mode === "full" && !this.cfg().security.allowFullAccess) throw new Error("Full access is turned off. Set security.allowFullAccess in config.json to enable it.");
    return mode as PermissionMode;
  }

  private mustGet(id: string): ThreadMeta {
    const t = this.store.get(id);
    if (!t) throw new Error("Thread not found.");
    return t;
  }

  private push(t: ThreadMeta, body: Record<string, unknown> & { kind: ThreadEvent["kind"] }): ThreadEvent {
    const ev = redactDeep({ id: randomId(), ts: Date.now(), ...body } as ThreadEvent, this.cfg().security.redactSecrets);
    this.store.append(t.id, ev);
    this.emit({ t: "thread.event", threadId: t.id, event: ev });
    return ev;
  }

  private replace(t: ThreadMeta, ev: ThreadEvent): void {
    this.store.append(t.id, ev);
    this.emit({ t: "thread.event", threadId: t.id, event: ev });
  }

  private emitMeta(t: ThreadMeta): void {
    this.emit({ t: "thread.meta", thread: t });
  }

  private emitUsage(t: ThreadMeta): void {
    this.emit({ t: "usage", today: this.ledger.todayTotals(), threadId: t.id, thread: t.totals });
  }
}
