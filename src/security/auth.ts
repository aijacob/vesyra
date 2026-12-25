import { randomBytes } from "node:crypto";
import { paths } from "../config.js";
import { randomCode, randomId, readJson, safeEqual, sha256, writeJson } from "../util.js";
import { RateLimiter } from "./ratelimit.js";

/**
 * Device pairing and session auth.
 *
 * - Pairing codes are short-lived, single-use, and only their hash is held.
 * - Device tokens are 256-bit random values; only sha256(token) is stored on disk.
 * - Tokens travel in an HttpOnly, SameSite=Strict cookie, never in URLs.
 * - Each device has a scope, so a phone can be limited to approving actions.
 */

export type Scope = "full" | "approve" | "read";

export interface Device {
  id: string;
  name: string;
  scope: Scope;
  tokenHash: string;
  createdAt: number;
  lastSeenAt: number;
  userAgent?: string;
  /** Set when the session came from an account sign-in rather than a pairing code. */
  userId?: string;
}

interface Pairing {
  codeHash: string;
  scope: Scope;
  expiresAt: number;
  label: string;
  userId?: string;
}

export const SCOPES: Scope[] = ["full", "approve", "read"];

export class DeviceStore {
  private devices: Device[];
  private pairings: Pairing[] = [];
  private failByIp: RateLimiter;
  private failGlobal = new RateLimiter(25, 10 * 60_000);
  private dirty = false;

  constructor(private readonly opts: { idleDays: number; codeTtlMinutes: number; maxFailsPerIp: number }) {
    this.devices = readJson<Device[]>(paths.devices(), []);
    this.failByIp = new RateLimiter(opts.maxFailsPerIp, 10 * 60_000);
    setInterval(() => this.flush(), 15_000).unref();
  }

  list(): Omit<Device, "tokenHash">[] {
    return this.devices.map(({ tokenHash: _t, ...rest }) => rest);
  }

  createPairing(scope: Scope = "full", label = "device", userId?: string): { code: string; expiresAt: number } {
    const code = randomCode(10);
    const expiresAt = Date.now() + this.opts.codeTtlMinutes * 60_000;
    this.pairings = this.pairings.filter((p) => p.expiresAt > Date.now());
    this.pairings.push({ codeHash: sha256(code), scope, expiresAt, label, userId });
    return { code, expiresAt };
  }

  /** Redeem a pairing code. Returns the new device and its raw token (shown once). */
  redeem(code: string, name: string, ip: string, userAgent?: string): { device: Device; token: string } | { error: string } {
    if (this.failByIp.blocked(ip) || this.failGlobal.blocked("all")) {
      return { error: "Too many failed attempts. Wait 10 minutes or create a new code from the terminal." };
    }
    const clean = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
    const hash = sha256(clean);
    const now = Date.now();
    const idx = this.pairings.findIndex((p) => p.expiresAt > now && safeEqual(p.codeHash, hash));
    if (idx < 0) {
      this.failByIp.take(ip);
      this.failGlobal.take("all");
      return { error: "That code is wrong or expired." };
    }
    const pairing = this.pairings.splice(idx, 1)[0]!;
    const token = randomBytes(32).toString("base64url");
    const device: Device = {
      id: randomId(8),
      name: (name || pairing.label).replace(/[^\p{L}\p{N} ._\-()']/gu, "").slice(0, 48) || "device",
      scope: pairing.scope,
      tokenHash: sha256(token),
      createdAt: now,
      lastSeenAt: now,
      userAgent: userAgent?.slice(0, 200),
      userId: pairing.userId,
    };
    this.devices.push(device);
    this.failByIp.reset(ip);
    this.save();
    return { device, token };
  }

  /** A signed-in session for an account. Returns the raw token once. */
  createSession(userId: string, name: string, scope: Scope, userAgent?: string): { device: Device; token: string } {
    const token = randomBytes(32).toString("base64url");
    const now = Date.now();
    const device: Device = {
      id: randomId(8),
      name: name.replace(/[^\p{L}\p{N} ._\-()']/gu, "").slice(0, 48) || "browser",
      scope,
      tokenHash: sha256(token),
      createdAt: now,
      lastSeenAt: now,
      userAgent: userAgent?.slice(0, 200),
      userId,
    };
    this.devices.push(device);
    this.save();
    return { device, token };
  }

  /** Revoke every session of an account, optionally keeping one. Returns the revoked ids. */
  revokeUser(userId: string, keepId?: string): string[] {
    this.dropPairings(userId);
    const gone = this.devices.filter((d) => d.userId === userId && d.id !== keepId).map((d) => d.id);
    if (gone.length) {
      this.devices = this.devices.filter((d) => !gone.includes(d.id));
      this.save();
    }
    return gone;
  }

  /** Codes an account made but nobody used yet carry its old access, so they go when that changes. */
  private dropPairings(userId: string): void {
    this.pairings = this.pairings.filter((p) => p.userId !== userId);
  }

  setUserScope(userId: string, scope: Scope): void {
    this.dropPairings(userId);
    let changed = false;
    for (const d of this.devices) if (d.userId === userId && d.scope !== scope) { d.scope = scope; changed = true; }
    if (changed) this.save();
  }

  authenticate(token: string | undefined): Device | null {
    if (!token || token.length < 30 || token.length > 100) return null;
    const hash = sha256(token);
    const idleMs = this.opts.idleDays * 86_400_000;
    const now = Date.now();
    for (const d of this.devices) {
      if (safeEqual(d.tokenHash, hash)) {
        if (now - d.lastSeenAt > idleMs) return null;
        if (now - d.lastSeenAt > 60_000) {
          d.lastSeenAt = now;
          this.dirty = true;
        }
        return d;
      }
    }
    return null;
  }

  revoke(id: string): boolean {
    const before = this.devices.length;
    this.devices = this.devices.filter((d) => d.id !== id);
    if (this.devices.length !== before) {
      this.save();
      return true;
    }
    return false;
  }

  revokeAll(): number {
    const n = this.devices.length;
    this.devices = [];
    this.save();
    return n;
  }

  setScope(id: string, scope: Scope): boolean {
    const d = this.devices.find((x) => x.id === id);
    if (!d) return false;
    d.scope = scope;
    this.save();
    return true;
  }

  private save(): void {
    writeJson(paths.devices(), this.devices);
    this.dirty = false;
  }

  flush(): void {
    if (this.dirty) this.save();
  }
}

export function can(device: Pick<Device, "scope">, action: "read" | "approve" | "write"): boolean {
  if (device.scope === "full") return true;
  if (device.scope === "approve") return action === "read" || action === "approve";
  return action === "read";
}
