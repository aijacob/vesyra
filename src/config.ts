import { homedir } from "node:os";
import { join } from "node:path";
import { ensureDir, readJson, writeJson, isPlainObject } from "./util.js";
import type { PolicyRule } from "./security/policy.js";
import { defaultRouting, validateRouting, type RoutingConfig } from "./core/router.js";
import { defaultLocal, type LocalConfig } from "./providers/local.js";

export type SlimLevel = "off" | "safe" | "aggressive";
export type TerseLevel = "off" | "concise" | "minimal";

export interface ModelPrice {
  /** USD per 1M tokens */
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface AcpAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
}

export interface Config {
  host: string;
  port: number;
  /** Extra Host header values accepted (DNS rebinding protection). */
  allowedHosts: string[];
  tls: { enabled: boolean; certFile?: string; keyFile?: string };
  security: {
    pairingCodeTtlMinutes: number;
    deviceIdleDays: number;
    approvalTimeoutSeconds: number;
    redactSecrets: boolean;
    /** Never let any client pick "full access" modes unless this is true. */
    allowFullAccess: boolean;
    maxFailedPairsPerIp: number;
    /** Minimum password length for accounts. */
    passwordMinLength: number;
    /** Failed sign-ins allowed per IP, and per username, in 15 minutes. */
    maxFailedLoginsPerIp: number;
    maxFailedLoginsPerUser: number;
    /** Days an invite code stays valid. */
    inviteDays: number;
  };
  tokens: {
    dailyBudgetUsd: number | null;
    threadTokenBudget: number | null;
    warnAt: number;
    slim: SlimLevel;
    terse: TerseLevel;
    prices: Record<string, ModelPrice>;
  };
  cache: { enabled: boolean; ttlHours: number; maxEntries: number };
  memory: { enabled: boolean; maxTokens: number };
  providers: {
    claude: { enabled: boolean; command: string };
    codex: { enabled: boolean; command: string };
    /** Local model agent over an OpenAI-compatible server (Ollama, LM Studio, llama.cpp, vLLM). */
    local: LocalConfig;
    /** In-browser model (WebGPU) hosted by a paired browser. Widens the CSP to the model download hosts. */
    browser: { enabled: boolean };
    acp: AcpAgentConfig[];
  };
  policy: { rules: PolicyRule[] };
  /** Auto-switch agents per message to spend tokens where they matter. Off by default. */
  routing: RoutingConfig;
  /** Optional push for approvals, e.g. an ntfy.sh topic URL. Only the short, redacted summary is sent. */
  notify: { url: string | null };
  idleKillMinutes: number;
}

export function vesyraHome(): string {
  return process.env.VESYRA_HOME || join(homedir(), ".vesyra");
}

export const paths = {
  home: () => vesyraHome(),
  config: () => join(vesyraHome(), "config.json"),
  devices: () => join(vesyraHome(), "devices.json"),
  users: () => join(vesyraHome(), "users.json"),
  threads: () => join(vesyraHome(), "threads"),
  cache: () => join(vesyraHome(), "cache"),
  memory: () => join(vesyraHome(), "memory"),
  usage: () => join(vesyraHome(), "usage.jsonl"),
  audit: () => join(vesyraHome(), "audit.jsonl"),
  tls: () => join(vesyraHome(), "tls"),
  worktrees: () => join(vesyraHome(), "worktrees"),
  admin: () => join(vesyraHome(), "admin.secret"),
  server: () => join(vesyraHome(), "server.json"),
};

export function defaultConfig(): Config {
  return {
    host: "127.0.0.1",
    port: 4317,
    allowedHosts: [],
    tls: { enabled: false },
    security: {
      pairingCodeTtlMinutes: 10,
      deviceIdleDays: 30,
      approvalTimeoutSeconds: 600,
      redactSecrets: true,
      allowFullAccess: false,
      maxFailedPairsPerIp: 5,
      passwordMinLength: 12,
      maxFailedLoginsPerIp: 10,
      maxFailedLoginsPerUser: 8,
      inviteDays: 7,
    },
    tokens: {
      dailyBudgetUsd: null,
      threadTokenBudget: null,
      warnAt: 0.8,
      slim: "safe",
      terse: "concise",
      prices: {},
    },
    cache: { enabled: true, ttlHours: 72, maxEntries: 2000 },
    memory: { enabled: true, maxTokens: 600 },
    providers: {
      claude: { enabled: true, command: "claude" },
      codex: { enabled: true, command: "codex" },
      local: defaultLocal(),
      browser: { enabled: true },
      acp: [
        { id: "gemini", name: "Gemini CLI", command: "gemini", args: ["--experimental-acp"] },
        { id: "opencode", name: "OpenCode", command: "opencode", args: ["acp"] },
      ],
    },
    policy: { rules: [] },
    routing: defaultRouting(),
    notify: { url: null },
    idleKillMinutes: 20,
  };
}

function deepMerge<T>(base: T, over: unknown): T {
  if (!isPlainObject(base) || !isPlainObject(over)) return (over === undefined ? base : (over as T));
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMerge(b, v) : v;
  }
  return out as T;
}

export function validateConfig(c: Config): string[] {
  const errs: string[] = [];
  if (!Number.isInteger(c.port) || c.port < 1 || c.port > 65535) errs.push("port must be 1-65535");
  if (typeof c.host !== "string" || !c.host) errs.push("host must be a string");
  if (!["off", "safe", "aggressive"].includes(c.tokens.slim)) errs.push("tokens.slim must be off|safe|aggressive");
  if (!["off", "concise", "minimal"].includes(c.tokens.terse)) errs.push("tokens.terse must be off|concise|minimal");
  if (c.tokens.warnAt <= 0 || c.tokens.warnAt > 1) errs.push("tokens.warnAt must be in (0,1]");
  if (!Number.isInteger(c.security.passwordMinLength) || c.security.passwordMinLength < 8 || c.security.passwordMinLength > 128) errs.push("security.passwordMinLength must be 8-128");
  if (!(c.security.inviteDays > 0 && c.security.inviteDays <= 90)) errs.push("security.inviteDays must be 1-90");
  if (c.security.approvalTimeoutSeconds < 10) errs.push("security.approvalTimeoutSeconds must be >= 10");
  const lc = c.providers.local;
  if (lc.baseUrl !== null && !/^https?:\/\/[^\s]+$/.test(lc.baseUrl)) errs.push("providers.local.baseUrl must be an http(s) URL or null");
  if (!Number.isInteger(lc.contextTokens) || lc.contextTokens < 4096) errs.push("providers.local.contextTokens must be an integer >= 4096");
  if (!Number.isInteger(lc.maxSteps) || lc.maxSteps < 1 || lc.maxSteps > 200) errs.push("providers.local.maxSteps must be 1-200");
  for (const a of c.providers.acp) {
    if (!/^[a-z0-9-]{1,32}$/.test(a.id)) errs.push(`acp agent id "${a.id}" must be lowercase letters, digits or dashes`);
    if (!Array.isArray(a.args) || a.args.some((x) => typeof x !== "string")) errs.push(`acp agent ${a.id} args must be strings`);
  }
  if (c.notify.url !== null && !/^https:\/\/[^\s]+$/.test(c.notify.url)) errs.push("notify.url must be an https:// URL or null");
  for (const r of c.policy.rules) {
    if (!["allow", "ask", "deny"].includes(r.decision)) errs.push(`policy rule for "${r.tool}" has an invalid decision`);
    if (r.pattern) {
      try { new RegExp(r.pattern); } catch { errs.push(`policy rule pattern /${r.pattern}/ is not a valid regex`); }
    }
  }
  errs.push(...validateRouting(c.routing));
  return errs;
}

export function loadConfig(): Config {
  ensureDir(vesyraHome());
  const raw = readJson<unknown>(paths.config(), undefined);
  const cfg = deepMerge(defaultConfig(), raw ?? {});
  const errs = validateConfig(cfg);
  if (errs.length) throw new Error("Invalid config:\n  " + errs.join("\n  "));
  if (raw === undefined) writeJson(paths.config(), defaultConfig());
  return cfg;
}

export function isLoopback(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}
