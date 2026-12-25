import { createServer as createHttp, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { createServer as createHttps } from "node:https";
import { readFileSync, existsSync, statSync, readdirSync } from "node:fs";
import { extname, join, normalize, resolve, sep, dirname } from "node:path";
import { hostname, homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { WebSocketServer, type WebSocket } from "ws";
import QRCode from "qrcode";
import { paths, type Config, isLoopback } from "../config.js";
import { AuditLog } from "../security/audit.js";
import { DeviceStore, can, SCOPES, type Device, type Scope } from "../security/auth.js";
import { AccountStore, canManagePeople, scopeFor, toPublic, ROLES, type Role, type User } from "../security/accounts.js";
import { RateLimiter } from "../security/ratelimit.js";
import { lanAddresses, loadTls } from "../security/tls.js";
import { Ledger } from "../tokens/ledger.js";
import { slimPrompt } from "../tokens/slim.js";
import { estimateTokens } from "../tokens/estimate.js";
import { ProviderRegistry } from "../providers/registry.js";
import { ThreadManager } from "../core/threads.js";
import { isPlainObject, safeEqual, str, writeFileAtomic, writeJson, readJson } from "../util.js";
import { redactText } from "../security/redact.js";
import { validateRouting, TASK_KINDS, type RoutingConfig } from "../core/router.js";
import { detectLocal, MODEL_RANK } from "../providers/local.js";
import { BrowserHub, BROWSER_MODELS } from "../providers/browser.js";
import { createRequire } from "node:module";

const WEB_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "web");
const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".webmanifest": "application/manifest+json",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".webp": "image/webp",
};

export interface RunningServer {
  close(): Promise<void>;
  urls: { local: string; lan: string[] };
  pairUrl(code: string, lan?: boolean): string;
  createPairing(scope: Scope, label: string): { code: string; expiresAt: number };
  /** One-time code for creating the owner account, or null once an owner exists. */
  setupCode: string | null;
  port: number;
}

interface Conn {
  id: string;
  ws: WebSocket;
  device: Device;
  limiter: RateLimiter;
  engineLimiter: RateLimiter;
}

export async function startServer(cfg: Config, opts: { open?: boolean } = {}): Promise<RunningServer> {
  const cfgRef = () => cfg;
  const audit = new AuditLog(paths.audit());
  const devices = new DeviceStore({ idleDays: cfg.security.deviceIdleDays, codeTtlMinutes: cfg.security.pairingCodeTtlMinutes, maxFailsPerIp: cfg.security.maxFailedPairsPerIp });
  const accounts = new AccountStore({ passwordMinLength: cfg.security.passwordMinLength, maxFailsPerIp: cfg.security.maxFailedLoginsPerIp, maxFailsPerUser: cfg.security.maxFailedLoginsPerUser, inviteDays: cfg.security.inviteDays });
  let setupCode = accounts.newSetupCode();
  const ledger = new Ledger(paths.usage(), cfgRef);
  const hub = new BrowserHub();
  const providers = new ProviderRegistry(cfgRef, hub);
  const conns = new Set<Conn>();
  const tlsOn = cfg.tls.enabled;
  const scheme = tlsOn ? "https" : "http";
  const cookieName = `vesyra_${cfg.port}`;
  const adminSecret = randomBytes(32).toString("base64url");
  writeFileAtomic(paths.admin(), adminSecret);

  const broadcast = (msg: Record<string, unknown>) => {
    const needsApprove = msg.t === "approval.new";
    const data = JSON.stringify(msg);
    for (const c of conns) {
      if (needsApprove && !can(c.device, "approve")) continue;
      if (c.ws.readyState === c.ws.OPEN) c.ws.send(data);
    }
    if (needsApprove) void notifyPush(msg.approval as Record<string, unknown>);
  };

  const threads = new ThreadManager(cfgRef, providers, ledger, audit, broadcast);
  hub.onChange = () => {
    providers.invalidate();
    void providers.list(true).then((list) => broadcast({ t: "providers", providers: list }));
  };

  async function notifyPush(a: Record<string, unknown>): Promise<void> {
    const url = cfg.notify.url;
    if (!url) return;
    try {
      await fetch(url, {
        method: "POST",
        headers: { Title: "VESYRA needs approval", Priority: "high", Tags: "warning" },
        body: redactText(`${String(a.threadTitle ?? "")}: ${String(a.summary ?? "").slice(0, 160)}`),
        signal: AbortSignal.timeout(5000),
      });
    } catch { /* push is best effort */ }
  }

  // ------------------------------------------------------------ host / origin

  const allowedHosts = new Set<string>(["localhost", "127.0.0.1", "[::1]", "::1", hostname().toLowerCase(), `${hostname().toLowerCase()}.local`, ...lanAddresses(), ...cfg.allowedHosts.map((h) => h.toLowerCase())]);
  const hostOk = (hostHeader: string | undefined): boolean => {
    if (!hostHeader) return false;
    const h = hostHeader.toLowerCase().replace(/:\d+$/, "");
    if (allowedHosts.has(h)) return true;
    return cfg.allowedHosts.some((p) => p.startsWith("*.") && h.endsWith(p.slice(1).toLowerCase()));
  };
  const originOk = (req: IncomingMessage): boolean => {
    const origin = req.headers.origin;
    if (!origin) return false;
    try {
      const o = new URL(origin);
      return o.host.toLowerCase() === String(req.headers.host).toLowerCase() && (o.protocol === "http:" || o.protocol === "https:");
    } catch {
      return false;
    }
  };

  const clientIp = (req: IncomingMessage) => req.socket.remoteAddress || "unknown";
  const isLocalCaller = (req: IncomingMessage) => /^(?:127\.|::1$|::ffff:127\.)/.test(clientIp(req));

  function cookies(req: IncomingMessage): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of (req.headers.cookie || "").split(";")) {
      const i = part.indexOf("=");
      if (i < 1) continue;
      const raw = part.slice(i + 1).trim();
      try { out[part.slice(0, i).trim()] = decodeURIComponent(raw); } catch { /* not one of ours */ }
    }
    return out;
  }

  /** The request target is whatever the client typed. Anything that isn't a plain path is refused, never thrown. */
  function parseTarget(req: IncomingMessage): URL | null {
    if (!/^\/(?!\/)/.test(req.url ?? "")) return null;
    try {
      return new URL(req.url as string, `${scheme}://localhost`);
    } catch {
      return null;
    }
  }

  function cspFor(req: IncomingMessage): string {
    const host = String(req.headers.host);
    const ws = `${tlsOn ? "wss" : "ws"}://${host}`;
    // The in-browser model needs WebAssembly compilation and its weight hosts. Off = strictest policy.
    const llm = cfg.providers.browser.enabled;
    return [
      "default-src 'self'",
      llm ? "script-src 'self' 'wasm-unsafe-eval'" : "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      `connect-src 'self' ${ws}${llm ? " https://huggingface.co https://*.huggingface.co https://*.hf.co https://raw.githubusercontent.com" : ""}`,
      "font-src 'self'",
      "object-src 'none'",
      "base-uri 'none'",
      "frame-ancestors 'none'",
      "form-action 'self'",
      "manifest-src 'self'",
      "worker-src 'self'",
    ].join("; ");
  }

  function baseHeaders(req: IncomingMessage, res: ServerResponse): void {
    res.setHeader("Content-Security-Policy", cspFor(req));
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader("Permissions-Policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
  }

  function json(res: ServerResponse, status: number, body: unknown, extra: Record<string, string | string[]> = {}): void {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra });
    res.end(JSON.stringify(body));
  }

  function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<Record<string, unknown>> {
    return new Promise((resolveB, reject) => {
      let size = 0;
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size > limit) {
          reject(new Error("Body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        try {
          const v = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
          resolveB(isPlainObject(v) ? v : {});
        } catch {
          reject(new Error("Invalid JSON"));
        }
      });
      req.on("error", reject);
    });
  }

  const cookieFor = (token: string, maxAge: number) =>
    `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${tlsOn ? "; Secure" : ""}`;

  const pairLimiter = new RateLimiter(20, 60_000);
  const authLimiter = new RateLimiter(60, 60_000);

  /** A session is valid only while its account still exists. */
  function authDevice(token: string | undefined): Device | null {
    const d = devices.authenticate(token);
    if (!d) return null;
    if (d.userId && !accounts.get(d.userId)) {
      devices.revoke(d.id);
      return null;
    }
    return d;
  }
  const userOf = (d: Device): User | undefined => (d.userId ? accounts.get(d.userId) : undefined);
  const meOf = (d: Device) => {
    const u = userOf(d);
    return { device: { id: d.id, name: d.name, scope: d.scope }, user: u ? toPublic(u) : null, prefs: u?.prefs ?? null, manager: isManager(d) };
  };
  /** Owners and admins manage people and devices. A full-access device paired from the terminal counts as the machine owner. */
  function isManager(d: Device): boolean {
    const u = userOf(d);
    return u ? canManagePeople(u.role) : !d.userId && d.scope === "full";
  }

  function sessionName(ua: string | undefined): string {
    const s = String(ua ?? "");
    const browser = /Edg\//.test(s) ? "Edge" : /OPR\//.test(s) ? "Opera" : /Firefox\//.test(s) ? "Firefox" : /Chrome\//.test(s) ? "Chrome" : /Safari\//.test(s) ? "Safari" : "Browser";
    const os = /iPhone|iPad/.test(s) ? "iOS" : /Android/.test(s) ? "Android" : /Windows/.test(s) ? "Windows" : /Mac OS X/.test(s) ? "macOS" : /Linux/.test(s) ? "Linux" : "";
    return os ? `${browser} on ${os}` : browser;
  }

  function startSession(res: ServerResponse, req: IncomingMessage, user: User, event: string): void {
    const { device, token } = devices.createSession(user.id, sessionName(req.headers["user-agent"]), scopeFor(user.role), req.headers["user-agent"]);
    audit.record(event, user.username, { deviceId: device.id, ip: clientIp(req) });
    json(res, 200, meOf(device), { "Set-Cookie": cookieFor(token, cfg.security.deviceIdleDays * 86400) });
  }

  // ------------------------------------------------------------ http

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    baseHeaders(req, res);
    if (!hostOk(req.headers.host)) {
      res.writeHead(421, { "Content-Type": "text/plain" });
      res.end("Unknown host. Add it to allowedHosts in ~/.vesyra/config.json if this is intentional.");
      return;
    }
    const url = parseTarget(req);
    if (!url) {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request");
      return;
    }
    const p = url.pathname;

    if (p.startsWith("/api/")) {
      if (req.method !== "GET" && req.method !== "HEAD" && !p.startsWith("/api/admin/") && !originOk(req)) {
        return json(res, 403, { error: "Cross-origin request blocked." });
      }
      try {
        if (p === "/api/health") return json(res, 200, { ok: true, name: "VESYRA" });

        if (p === "/api/pair" && req.method === "POST") {
          if (!pairLimiter.take(clientIp(req))) return json(res, 429, { error: "Slow down." });
          const body = await readBody(req);
          const r = devices.redeem(String(body.code ?? ""), String(body.name ?? "device"), clientIp(req), req.headers["user-agent"]);
          if ("error" in r) {
            audit.record("pair.fail", clientIp(req), {});
            return json(res, 401, { error: r.error });
          }
          audit.record("pair.ok", clientIp(req), { deviceId: r.device.id, name: r.device.name, scope: r.device.scope });
          return json(res, 200, { device: { id: r.device.id, name: r.device.name, scope: r.device.scope } }, { "Set-Cookie": cookieFor(r.token, cfg.security.deviceIdleDays * 86400) });
        }

        if (p === "/api/me") {
          const d = authDevice(cookies(req)[cookieName]);
          return d ? json(res, 200, meOf(d)) : json(res, 401, { error: "Not signed in." });
        }

        if (p === "/api/auth/status") {
          return json(res, 200, { hasOwner: accounts.hasOwner(), minLength: accounts.minLength, tls: tlsOn, loopback: isLoopback(cfg.host), version: VERSION });
        }

        if (p.startsWith("/api/auth/") && req.method === "POST") {
          if (!authLimiter.take(clientIp(req))) return json(res, 429, { error: "Slow down and try again in a minute." });
          const body = await readBody(req, 8 * 1024);
          const sv = (k: string, max = 300) => String(body[k] ?? "").slice(0, max);
          if (p === "/api/auth/login") {
            const r = await accounts.login({ username: sv("username", 64), password: sv("password"), totp: sv("totp", 20) }, clientIp(req));
            if (!r.ok) {
              if (!r.needTotp || sv("totp")) audit.record("login.fail", clientIp(req), { username: sv("username", 64).toLowerCase() });
              return json(res, r.status, { error: r.error, needTotp: !!r.needTotp });
            }
            return startSession(res, req, r.user, "login.ok");
          }
          if (p === "/api/auth/signup") {
            const r = await accounts.signup({ username: sv("username", 64), displayName: sv("displayName", 64), password: sv("password"), code: sv("code", 40) }, clientIp(req));
            if (!r.ok) {
              audit.record("signup.fail", clientIp(req), { username: sv("username", 64).toLowerCase() });
              return json(res, r.status, { error: r.error });
            }
            if (r.user.role === "owner") setupCode = null;
            audit.record("account.create", r.user.username, { role: r.user.role });
            return startSession(res, req, r.user, "login.ok");
          }
          if (p === "/api/auth/reset") {
            const r = await accounts.redeemReset({ username: sv("username", 64), code: sv("code", 40), password: sv("password") }, clientIp(req));
            if (!r.ok) {
              audit.record("reset.fail", clientIp(req), {});
              return json(res, r.status, { error: r.error });
            }
            for (const id of devices.revokeUser(r.user.id)) dropDevice(id);
            audit.record("account.reset", r.user.username, {});
            return startSession(res, req, r.user, "login.ok");
          }
          return json(res, 404, { error: "Not found." });
        }

        if (p === "/api/logout" && req.method === "POST") {
          const d = authDevice(cookies(req)[cookieName]);
          if (d) {
            devices.revoke(d.id);
            audit.record("device.logout", d.name, { deviceId: d.id });
            dropDevice(d.id);
          }
          return json(res, 200, { ok: true }, { "Set-Cookie": cookieFor("", 0) });
        }

        if (p.startsWith("/api/admin/")) {
          // Local CLI only: loopback caller plus the per-run admin secret.
          const given = String(req.headers["x-vesyra-admin"] ?? "");
          if (!isLocalCaller(req) || !given || !safeEqual(given, adminSecret)) return json(res, 403, { error: "Forbidden." });
          const body = req.method === "POST" ? await readBody(req) : {};
          if (p === "/api/admin/pair") {
            const scope = SCOPES.includes(body.scope as Scope) ? (body.scope as Scope) : "full";
            const pairing = devices.createPairing(scope, String(body.label ?? "device"));
            audit.record("pair.code", "cli", { scope });
            return json(res, 200, { ...pairing, local: pairUrl(pairing.code, false), lan: lanUrls().map((u) => `${u}/#pair=${pairing.code}`) });
          }
          if (p === "/api/admin/revoke") {
            if (body.all === true) {
              const n = devices.revokeAll();
              for (const c of [...conns]) c.ws.close(4001, "revoked");
              audit.record("device.revoke-all", "cli", { count: n });
              return json(res, 200, { revoked: n });
            }
            const ok = devices.revoke(String(body.id ?? ""));
            if (ok) {
              dropDevice(String(body.id));
              audit.record("device.revoke", "cli", { deviceId: body.id });
            }
            return json(res, ok ? 200 : 404, { ok });
          }
          if (p === "/api/admin/status") return json(res, 200, { devices: devices.list().length, threads: threads.list().length, approvals: threads.approvals().length, accounts: accounts.count(), hasOwner: accounts.hasOwner() });
          if (p === "/api/admin/setup-code") {
            setupCode = accounts.newSetupCode();
            if (!setupCode) return json(res, 409, { error: "The owner account already exists. Use `vesyra invite` for more people." });
            audit.record("setup.code", "cli", {});
            return json(res, 200, { code: setupCode, local: `${localUrl()}/#setup=${setupCode}` });
          }
          if (p === "/api/admin/invite") {
            const role = String(body.role ?? "member") as Role;
            const inv = accounts.createInvite("cli", role, String(body.label ?? role), Number(body.days) || undefined);
            audit.record("invite.create", "cli", { role, inviteId: inv.id });
            return json(res, 200, { ...inv, local: `${localUrl()}/#invite=${inv.code}`, lan: lanUrls().map((u) => `${u}/#invite=${inv.code}`) });
          }
          if (p === "/api/admin/users") return json(res, 200, { users: accounts.list(), invites: accounts.invites() });
          if (p === "/api/admin/reset") {
            const r = accounts.createReset(String(body.username ?? ""));
            audit.record("reset.code", "cli", { username: String(body.username ?? "").toLowerCase() });
            return json(res, 200, { ...r, local: `${localUrl()}/#reset=${r.code}` });
          }
          if (p === "/api/admin/remove-user") {
            const target = accounts.list().find((u) => u.username === String(body.username ?? "").toLowerCase());
            if (!target) return json(res, 404, { error: "No account with that username." });
            accounts.remove("cli", target.id);
            for (const id of devices.revokeUser(target.id)) dropDevice(id);
            audit.record("account.remove", "cli", { username: target.username });
            return json(res, 200, { ok: true });
          }
        }
        return json(res, 404, { error: "Not found." });
      } catch (e) {
        return json(res, 400, { error: (e as Error).message });
      }
    }

    // The browser model's engine is served straight from node_modules and fetched only when used.
    if (p === "/vendor/web-llm.js" && cfg.providers.browser.enabled) {
      try {
        const file = createRequire(import.meta.url).resolve("@mlc-ai/web-llm");
        res.writeHead(200, { "Content-Type": MIME[".js"]!, "Cache-Control": "public, max-age=86400" });
        res.end(req.method === "HEAD" ? undefined : readFileSync(file));
      } catch {
        res.writeHead(404, { "Content-Type": "text/plain" });
        res.end("Browser model engine not installed.");
      }
      return;
    }

    // Static files.
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405);
      res.end();
      return;
    }
    let rel = p === "/" ? "/index.html" : p;
    if (!MIME[extname(rel)]) rel = "/index.html";
    const file = normalize(join(WEB_DIR, rel));
    if (!file.startsWith(WEB_DIR + sep) || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
      return;
    }
    res.writeHead(200, {
      "Content-Type": MIME[extname(file)] ?? "application/octet-stream",
      "Cache-Control": rel === "/sw.js" || rel === "/index.html" ? "no-cache" : "public, max-age=300",
    });
    res.end(req.method === "HEAD" ? undefined : readFileSync(file));
  }

  // ------------------------------------------------------------ websocket

  const wss = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  function dropDevice(id: string): void {
    for (const c of conns) if (c.device.id === id) hub.unregister(c.id);
    for (const c of [...conns]) if (c.device.id === id) c.ws.close(4001, "revoked");
  }

  function send(c: Conn, msg: Record<string, unknown>): void {
    if (c.ws.readyState === c.ws.OPEN) c.ws.send(JSON.stringify(msg));
  }

  async function hello(c: Conn): Promise<void> {
    send(c, {
      t: "hello",
      ...meOf(c.device),
      providers: await providers.list(),
      threads: threads.list(),
      approvals: can(c.device, "approve") ? threads.approvals() : [],
      today: ledger.todayTotals(),
      settings: publicSettings(),
      home: homedir(),
      recentDirs: [...new Set(threads.list().map((t) => t.baseCwd))].slice(0, 8),
      version: VERSION,
    });
  }

  function publicSettings() {
    return {
      slim: cfg.tokens.slim,
      terse: cfg.tokens.terse,
      dailyBudgetUsd: cfg.tokens.dailyBudgetUsd,
      threadTokenBudget: cfg.tokens.threadTokenBudget,
      cacheEnabled: cfg.cache.enabled,
      memoryEnabled: cfg.memory.enabled,
      approvalTimeoutSeconds: cfg.security.approvalTimeoutSeconds,
      browserModels: cfg.providers.browser.enabled ? BROWSER_MODELS : [],
      allowFullAccess: cfg.security.allowFullAccess,
      redactSecrets: cfg.security.redactSecrets,
      notify: !!cfg.notify.url,
      routing: cfg.routing,
      local: { enabled: cfg.providers.local.enabled, baseUrl: cfg.providers.local.baseUrl, model: cfg.providers.local.model, contextTokens: cfg.providers.local.contextTokens, maxSteps: cfg.providers.local.maxSteps, hasKey: !!cfg.providers.local.apiKey },
    };
  }

  function saveSettings(patch: Record<string, unknown>): void {
    const raw = readJson<Record<string, any>>(paths.config(), {});
    raw.tokens ??= {};
    raw.cache ??= {};
    raw.memory ??= {};
    raw.security ??= {};
    if (patch.slim !== undefined) {
      if (!["off", "safe", "aggressive"].includes(String(patch.slim))) throw new Error("Bad slim level.");
      cfg.tokens.slim = raw.tokens.slim = patch.slim as Config["tokens"]["slim"];
    }
    if (patch.terse !== undefined) {
      if (!["off", "concise", "minimal"].includes(String(patch.terse))) throw new Error("Bad terse level.");
      cfg.tokens.terse = raw.tokens.terse = patch.terse as Config["tokens"]["terse"];
    }
    for (const k of ["dailyBudgetUsd", "threadTokenBudget"] as const) {
      if (patch[k] === undefined) continue;
      const v = patch[k] === null || patch[k] === "" ? null : Number(patch[k]);
      if (v !== null && (!Number.isFinite(v) || v <= 0)) throw new Error(`${k} must be a positive number or empty.`);
      cfg.tokens[k] = raw.tokens[k] = v;
    }
    if (patch.cacheEnabled !== undefined) cfg.cache.enabled = raw.cache.enabled = !!patch.cacheEnabled;
    if (patch.memoryEnabled !== undefined) cfg.memory.enabled = raw.memory.enabled = !!patch.memoryEnabled;
    if (patch.approvalTimeoutSeconds !== undefined) {
      const v = Number(patch.approvalTimeoutSeconds);
      if (!Number.isInteger(v) || v < 10 || v > 86_400) throw new Error("Approval timeout must be 10 to 86400 seconds.");
      cfg.security.approvalTimeoutSeconds = raw.security.approvalTimeoutSeconds = v;
    }
    if (patch.routing !== undefined) {
      if (!isPlainObject(patch.routing)) throw new Error("Bad routing settings.");
      const r = patch.routing as unknown as RoutingConfig;
      const next: RoutingConfig = {
        enabled: !!r.enabled,
        stickiness: r.stickiness,
        fallbackOnLimits: !!r.fallbackOnLimits,
        fallbackOrder: Array.isArray(r.fallbackOrder) ? r.fallbackOrder.map(String).slice(0, 20) : [],
        limitPattern: String(r.limitPattern ?? cfg.routing.limitPattern).slice(0, 500),
        rules: Array.isArray(r.rules) ? r.rules.slice(0, 50) : [],
      };
      const errs = validateRouting(next);
      if (errs.length) throw new Error(errs[0]);
      cfg.routing = raw.routing = next;
    }
    if (patch.local !== undefined) {
      if (!isPlainObject(patch.local)) throw new Error("Bad local model settings.");
      const l = patch.local as Record<string, unknown>;
      raw.providers ??= {};
      raw.providers.local ??= {};
      const lc = cfg.providers.local;
      if (l.baseUrl !== undefined) {
        const v = l.baseUrl === null || l.baseUrl === "" ? null : String(l.baseUrl).trim();
        if (v !== null && !/^https?:\/\/[^\s]+$/.test(v)) throw new Error("Base URL must start with http:// or https://");
        lc.baseUrl = raw.providers.local.baseUrl = v;
      }
      if (l.model !== undefined) {
        const v = l.model === null || l.model === "" ? null : String(l.model).slice(0, 120);
        lc.model = raw.providers.local.model = v;
      }
      if (l.contextTokens !== undefined) {
        const v = Number(l.contextTokens);
        if (!Number.isInteger(v) || v < 4096 || v > 1_000_000) throw new Error("Context must be 4096 to 1,000,000 tokens.");
        lc.contextTokens = raw.providers.local.contextTokens = v;
      }
      if (l.maxSteps !== undefined) {
        const v = Number(l.maxSteps);
        if (!Number.isInteger(v) || v < 1 || v > 200) throw new Error("Max steps must be 1 to 200.");
        lc.maxSteps = raw.providers.local.maxSteps = v;
      }
      if (l.enabled !== undefined) {
        lc.enabled = raw.providers.local.enabled = !!l.enabled;
        providers.rebuild();
      }
    }
    // allowFullAccess, redactSecrets and the local API key are deliberately not settable from a browser.
    writeJson(paths.config(), raw);
  }

  async function onMessage(c: Conn, raw: string): Promise<void> {
    let m: Record<string, unknown>;
    try {
      const v = JSON.parse(raw);
      if (!isPlainObject(v) || typeof v.t !== "string") throw new Error();
      m = v;
    } catch {
      return send(c, { t: "error", message: "Malformed message." });
    }
    const engineMsg = m.t === "engine.delta" || m.t === "engine.done" || m.t === "engine.error";
    if (!(engineMsg ? c.engineLimiter : c.limiter).take("m")) return send(c, { t: "error", message: "Too many messages. Slow down." });
    const ref = typeof m.ref === "string" ? m.ref.slice(0, 40) : undefined;
    const ok = (data: unknown = null) => ref && send(c, { t: "result", ref, ok: true, data });
    const need = (action: "read" | "approve" | "write") => {
      if (!can(c.device, action)) throw new Error(action === "approve" ? "This device can only view." : "This device is limited to approvals. Pair with full access to do that.");
    };
    const user = userOf(c.device);
    const actor = user ? `${user.username} on ${c.device.name} (${c.device.id})` : `${c.device.name} (${c.device.id})`;
    const needManager = () => {
      if (!isManager(c.device)) throw new Error("Only the owner or an admin can do that.");
    };
    const needUser = (): User => {
      if (!user) throw new Error("This device was paired without an account. Sign in to manage an account.");
      return user;
    };
    const threadId = str(m.threadId, 40);

    try {
      switch (m.t) {
        case "hello": need("read"); return void (await hello(c));
        case "engine.ready": {
          need("write"); // the host sees prompts and writes the answers
          if (!cfg.providers.browser.enabled) throw new Error("The browser model is turned off in config.");
          const model = str(m.model, 120) ?? "";
          if (!BROWSER_MODELS.some((x) => x.id === model) && !/^[A-Za-z0-9._\-]{3,120}$/.test(model)) throw new Error("Bad model id.");
          const ctxTok = Math.min(131_072, Math.max(1024, Number(m.contextTokens) || 4096));
          hub.register({ connId: c.id, device: c.device.name, model, contextTokens: ctxTok, send: (msg) => send(c, msg) });
          audit.record("engine.ready", actor, { model });
          return void ok();
        }
        case "engine.gone": hub.unregister(c.id); return void ok();
        case "engine.delta": case "engine.done": case "engine.error":
          hub.fromHost(c.id, m);
          return;
        case "engine.hosts": need("read"); return void ok(hub.list());
        case "providers.list": need("read"); return void ok(await providers.list(true));
        case "thread.history": need("read"); return void ok({ threadId, events: threads.history(threadId ?? "") });
        case "usage.summary": need("read"); return void ok({ ...ledger.summary(Math.min(90, Math.max(1, Number(m.days) || 7))), today: ledger.todayTotals(), cache: threads.cache.stats() });
        case "slim.preview": {
          need("read");
          const text = str(m.text, 400_000) ?? "";
          const r = slimPrompt(text, cfg.tokens.slim, { family: str(m.family, 20) });
          return void ok({ before: r.before, after: r.after, saved: r.saved, notes: r.notes });
        }
        case "estimate": need("read"); return void ok({ tokens: estimateTokens(str(m.text, 400_000) ?? "") });
        case "memory.list": {
          need("read");
          const t = threads.store.get(threadId ?? "");
          if (!t) throw new Error("Thread not found.");
          return void ok({ facts: threads.memory.list(t.projectRoot), rendered: threads.memory.render(t.projectRoot, cfg.memory.maxTokens) });
        }
        case "git.diff": need("read"); return void ok(await threads.gitAction(threadId ?? "", "diff", "", actor));

        case "approval.resolve": {
          need("approve");
          const decision = m.decision === "allow" || m.decision === "allow-thread" ? m.decision : "deny";
          const done = threads.resolveApproval(String(m.id ?? ""), decision, actor);
          if (!done) throw new Error("That approval already expired or was answered.");
          return void ok();
        }

        case "thread.create": {
          need("write");
          const t = await threads.create({ cwd: String(m.cwd ?? ""), provider: String(m.provider ?? ""), model: str(m.model, 80), mode: str(m.mode, 20) as never, effort: str(m.effort, 20), title: str(m.title, 200), worktree: m.worktree === true }, actor);
          return void ok(t);
        }
        case "thread.update": need("write"); return void ok(threads.update(threadId ?? "", { title: str(m.title, 200), provider: str(m.provider, 60), model: str(m.model, 120), mode: str(m.mode, 20) as never, effort: str(m.effort, 20), archived: typeof m.archived === "boolean" ? m.archived : undefined, autoRoute: typeof m.autoRoute === "boolean" || m.autoRoute === null ? (m.autoRoute as boolean | null) : undefined }, actor));
        case "thread.delete": need("write"); await threads.remove(threadId ?? "", actor); return void ok();
        case "thread.send": {
          need("write");
          const text = str(m.text, 400_000);
          if (!text) throw new Error("Message is empty or too long.");
          await threads.send(threadId ?? "", text, { slim: m.slim !== false, useCache: m.useCache !== false }, actor);
          return void ok();
        }
        case "thread.interrupt": need("write"); threads.interrupt(threadId ?? "", actor); return void ok();
        case "git.commit": need("write"); return void ok(await threads.gitAction(threadId ?? "", "commit", str(m.message, 5000) ?? "", actor));
        case "git.push": need("write"); return void ok(await threads.gitAction(threadId ?? "", "push", "", actor));
        case "git.pr": need("write"); return void ok(await threads.gitAction(threadId ?? "", "pr", str(m.title, 200) ?? "", actor));
        case "memory.add": {
          need("write");
          const t = threads.store.get(threadId ?? "");
          if (!t) throw new Error("Thread not found.");
          return void ok(threads.memory.add(t.projectRoot, str(m.text, 2000) ?? ""));
        }
        case "memory.remove": {
          need("write");
          const t = threads.store.get(threadId ?? "");
          if (!t) throw new Error("Thread not found.");
          return void ok(threads.memory.remove(t.projectRoot, String(m.id ?? "")));
        }
        case "dirs.list": {
          need("write");
          const base = resolve(str(m.path, 4000) || homedir());
          if (!existsSync(base) || !statSync(base).isDirectory()) throw new Error("Not a folder.");
          const dirs = readdirSync(base, { withFileTypes: true })
            .filter((d) => d.isDirectory() && !d.name.startsWith(".") && d.name !== "node_modules")
            .map((d) => d.name).sort((a, b) => a.localeCompare(b)).slice(0, 300);
          return void ok({ path: base, parent: dirname(base) !== base ? dirname(base) : null, dirs, isGit: existsSync(join(base, ".git")) });
        }
        case "devices.list": {
          need("write");
          const names = new Map(accounts.list().map((u) => [u.id, u.username] as const));
          const all = devices.list().map((d) => ({ ...d, account: d.userId ? names.get(d.userId) ?? null : null, current: d.id === c.device.id }));
          return void ok(isManager(c.device) ? all : all.filter((d) => d.userId && d.userId === user?.id));
        }
        case "devices.pair": {
          need("write");
          let scope = SCOPES.includes(m.scope as Scope) ? (m.scope as Scope) : "approve";
          // A device paired by an account belongs to that account and never gets more access than it has.
          if (user) {
            const rank = { read: 0, approve: 1, full: 2 } as const;
            if (rank[scope] > rank[c.device.scope]) scope = c.device.scope;
          } else needManager();
          const pairing = devices.createPairing(scope, str(m.label, 48) || "phone", user?.id);
          const urls = lanUrls().map((u) => `${u}/#pair=${pairing.code}`);
          const target = urls[0] ?? pairUrl(pairing.code, false);
          const qr = await QRCode.toString(target, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
          audit.record("pair.code", actor, { scope });
          return void ok({ ...pairing, url: target, urls, qr: `data:image/svg+xml;base64,${Buffer.from(qr).toString("base64")}`, insecureLan: !tlsOn && urls.length > 0 });
        }
        case "devices.revoke": {
          need("write");
          const id = String(m.id ?? "");
          const target = devices.list().find((d) => d.id === id);
          if (!isManager(c.device) && !(target && user && target.userId === user.id)) throw new Error("You can only sign out your own devices.");
          const done = devices.revoke(id);
          if (done) {
            audit.record("device.revoke", actor, { deviceId: id });
            dropDevice(id);
          }
          return void ok(done);
        }
        case "devices.scope": {
          need("write");
          needManager();
          if (!SCOPES.includes(m.scope as Scope)) throw new Error("Bad scope.");
          const tgt = devices.list().find((d) => d.id === String(m.id ?? ""));
          if (tgt?.userId) throw new Error("This device belongs to an account. Change the account's role instead.");
          if (String(m.id) === c.device.id && m.scope !== "full") throw new Error("You can't lower your own access from this device.");
          const done = devices.setScope(String(m.id ?? ""), m.scope as Scope);
          for (const cc of conns) if (!can(cc.device, "write")) hub.unregister(cc.id);
          audit.record("device.scope", actor, { deviceId: m.id, scope: m.scope });
          return void ok(done);
        }
        case "settings.update": {
          need("write");
          if (!isPlainObject(m.settings)) throw new Error("Bad settings.");
          saveSettings(m.settings);
          audit.record("settings.update", actor, { keys: Object.keys(m.settings) });
          broadcast({ t: "settings", settings: publicSettings(), providers: await providers.list(true) });
          return void ok(publicSettings());
        }
        case "routing.preview": {
          need("read");
          const text = str(m.text, 400_000) ?? "";
          let routing = cfg.routing;
          if (isPlainObject(m.routing)) {
            const errs = validateRouting(m.routing as unknown as RoutingConfig);
            if (errs.length) throw new Error(errs[0]);
            routing = m.routing as unknown as RoutingConfig;
          }
          return void ok({ ...(await threads.previewRoute(threadId, text, routing)), taskKinds: TASK_KINDS });
        }
        case "local.status": {
          need("read");
          const d = await detectLocal(cfg.providers.local, m.force === true);
          return void ok({ ...d, rank: MODEL_RANK.slice(0, 8) });
        }
        case "cache.clear": need("write"); audit.record("cache.clear", actor, {}); return void ok({ removed: threads.cache.clear() });
        case "audit.tail": need("write"); needManager(); return void ok(audit.tail(Math.min(200, Number(m.n) || 50)));

        // ---------------------------------------------------------- account (self)
        case "account.get": {
          const u = needUser();
          return void ok({ user: toPublic(u), prefs: u.prefs, minLength: accounts.minLength });
        }
        case "account.profile": {
          const u = needUser();
          const pub = accounts.updateProfile(u.id, str(m.displayName, 64) ?? "");
          audit.record("account.profile", actor, {});
          return void ok(pub);
        }
        case "account.prefs": {
          const u = needUser();
          if (!isPlainObject(m.prefs)) throw new Error("Bad preferences.");
          accounts.savePrefs(u.id, m.prefs);
          return void ok();
        }
        case "account.password": {
          const u = needUser();
          const err = await accounts.changePassword(u.id, String(m.current ?? "").slice(0, 300), String(m.next ?? "").slice(0, 300));
          if (err) throw new Error(err);
          const gone = devices.revokeUser(u.id, c.device.id);
          for (const id of gone) dropDevice(id);
          audit.record("account.password", actor, { signedOut: gone.length });
          return void ok({ signedOut: gone.length });
        }
        case "account.totp.begin": {
          const u = needUser();
          const t = accounts.totpBegin(u.id);
          const qr = await QRCode.toString(t.uri, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
          return void ok({ secret: t.secret, qr: `data:image/svg+xml;base64,${Buffer.from(qr).toString("base64")}` });
        }
        case "account.totp.enable": {
          const u = needUser();
          const codes = accounts.totpEnable(u.id, String(m.code ?? "").slice(0, 20));
          audit.record("account.2fa.on", actor, {});
          return void ok({ recovery: codes });
        }
        case "account.totp.disable": {
          const u = needUser();
          await accounts.totpDisable(u.id, String(m.password ?? "").slice(0, 300));
          audit.record("account.2fa.off", actor, {});
          return void ok();
        }

        // ---------------------------------------------------------- people (owner/admin)
        case "people.list": {
          needManager();
          return void ok({ users: accounts.list(), invites: accounts.invites(), roles: ROLES, me: user?.id ?? null });
        }
        case "people.invite": {
          needManager();
          const role = String(m.role ?? "member") as Role;
          const inv = accounts.createInvite(user ?? "cli", role, str(m.label, 48) ?? role, Number(m.days) || undefined);
          const urls = lanUrls().map((u) => `${u}/#invite=${inv.code}`);
          const target = urls[0] ?? `${localUrl()}/#invite=${inv.code}`;
          const qr = await QRCode.toString(target, { type: "svg", margin: 1, errorCorrectionLevel: "M" });
          audit.record("invite.create", actor, { role, inviteId: inv.id });
          return void ok({ ...inv, url: target, qr: `data:image/svg+xml;base64,${Buffer.from(qr).toString("base64")}` });
        }
        case "people.invite.revoke": {
          needManager();
          const done = accounts.revokeInvite(String(m.id ?? ""));
          if (done) audit.record("invite.revoke", actor, { inviteId: m.id });
          return void ok(done);
        }
        case "people.role": {
          needManager();
          const pub = accounts.setRole(user ?? "cli", String(m.id ?? ""), String(m.role ?? "") as Role);
          devices.setUserScope(pub.id, scopeFor(pub.role));
          for (const cc of conns) {
            if (cc.device.userId !== pub.id) continue;
            if (!can(cc.device, "write")) hub.unregister(cc.id);
            void hello(cc);
          }
          audit.record("account.role", actor, { username: pub.username, role: pub.role });
          return void ok(pub);
        }
        case "people.remove": {
          needManager();
          const gone = accounts.remove(user ?? "cli", String(m.id ?? ""));
          for (const id of devices.revokeUser(gone.id)) dropDevice(id);
          audit.record("account.remove", actor, { username: gone.username });
          return void ok();
        }
        default:
          throw new Error(`Unknown request "${String(m.t).slice(0, 40)}".`);
      }
    } catch (e) {
      const message = (e as Error).message || "Request failed.";
      if (ref) send(c, { t: "result", ref, ok: false, error: message });
      else send(c, { t: "error", message });
    }
  }

  // ------------------------------------------------------------ listen

  // A rejected promise here would end the process, and every agent it is running with it.
  const onRequest = (req: IncomingMessage, res: ServerResponse): void => {
    handle(req, res).catch((e: unknown) => {
      console.error("request failed:", (e as Error)?.message ?? e);
      if (!res.headersSent) res.writeHead(500, { "Content-Type": "text/plain" });
      res.end();
    });
  };

  let server: Server;
  if (tlsOn) {
    const t = await loadTls(cfg.tls.certFile, cfg.tls.keyFile);
    server = createHttps({ cert: t.cert, key: t.key }, onRequest);
  } else {
    server = createHttp(onRequest);
  }
  server.headersTimeout = 20_000;
  server.requestTimeout = 60_000;

  server.on("upgrade", (req, socket, head) => {
    if (parseTarget(req)?.pathname !== "/ws" || !hostOk(req.headers.host) || !originOk(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    const device = authDevice(cookies(req)[cookieName]);
    if (!device) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      // Engine hosts stream many small deltas, so they get their own budget; everything else stays strict.
      const c: Conn = { id: randomBytes(8).toString("hex"), ws, device, limiter: new RateLimiter(120, 10_000), engineLimiter: new RateLimiter(4000, 10_000) };
      conns.add(c);
      ws.on("message", (data, isBinary) => {
        if (isBinary) return;
        void onMessage(c, data.toString());
      });
      ws.on("close", () => { conns.delete(c); hub.unregister(c.id); });
      ws.on("error", () => { conns.delete(c); hub.unregister(c.id); });
      void hello(c);
    });
  });

  // Keep idle sockets honest.
  const ping = setInterval(() => {
    for (const c of conns) {
      if (c.ws.readyState === c.ws.OPEN) c.ws.ping();
    }
  }, 30_000);
  ping.unref();

  await new Promise<void>((resolveL, reject) => {
    server.once("error", reject);
    server.listen(cfg.port, cfg.host, () => resolveL());
  });
  const port = (server.address() as { port: number }).port;
  writeJson(paths.server(), { pid: process.pid, port, host: cfg.host, tls: tlsOn, startedAt: Date.now() });
  audit.record("server.start", "cli", { host: cfg.host, port, tls: tlsOn });

  function localUrl(): string {
    const h = isLoopback(cfg.host) || cfg.host === "0.0.0.0" || cfg.host === "::" ? "localhost" : cfg.host;
    return `${scheme}://${h}:${port}`;
  }
  function lanUrls(): string[] {
    if (isLoopback(cfg.host)) return [];
    if (cfg.host !== "0.0.0.0" && cfg.host !== "::") return [`${scheme}://${cfg.host}:${port}`];
    return lanAddresses().map((ip) => `${scheme}://${ip}:${port}`);
  }
  function pairUrl(code: string, lan = false): string {
    return `${lan && lanUrls()[0] ? lanUrls()[0] : localUrl()}/#pair=${code}`;
  }

  void opts;
  return {
    port,
    urls: { local: localUrl(), lan: lanUrls() },
    pairUrl,
    createPairing: (scope, label) => devices.createPairing(scope, label),
    get setupCode() { return setupCode; },
    close: async () => {
      clearInterval(ping);
      threads.shutdown();
      devices.flush();
      for (const c of conns) c.ws.close(1001, "server stopping");
      audit.record("server.stop", "cli", {});
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

export const VERSION = (() => {
  try {
    return JSON.parse(readFileSync(resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8")).version as string;
  } catch {
    return "0.0.0";
  }
})();
