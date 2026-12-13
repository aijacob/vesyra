import { createHmac, randomBytes, scrypt as scryptCb, timingSafeEqual } from "node:crypto";
import { paths } from "../config.js";
import { randomCode, randomId, readJson, safeEqual, sha256, writeJson } from "../util.js";
import { RateLimiter } from "./ratelimit.js";
import type { Scope } from "./auth.js";

/**
 * Local accounts: username + password (+ optional TOTP), stored on this machine only.
 *
 * - Passwords: scrypt (N=2^15, r=8, p=1), 16-byte salt, 32-byte key. Never logged, never returned.
 * - The first account (the owner) needs the one-time setup code printed in the terminal.
 *   Every later account needs an invite code made by the owner or an admin. There is no open signup.
 * - Codes (setup, invite, reset, recovery) are stored as sha256 hashes and are single use.
 * - Sign-in failures are limited per IP and per username, and errors never say which part was wrong.
 * - TOTP follows RFC 6238 (SHA-1, 30 s, 6 digits, +/- 1 step) and refuses a code that was already used.
 */

export type Role = "owner" | "admin" | "member" | "approver" | "viewer";
export const ROLES: Role[] = ["owner", "admin", "member", "approver", "viewer"];
export const INVITABLE_ROLES: Role[] = ["admin", "member", "approver", "viewer"];

export function scopeFor(role: Role): Scope {
  if (role === "approver") return "approve";
  if (role === "viewer") return "read";
  return "full";
}
export const canManagePeople = (role: Role | undefined) => role === "owner" || role === "admin";

export interface User {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  passHash: string;
  createdAt: number;
  lastLoginAt: number | null;
  passwordChangedAt: number;
  totp: { secret: string; enabled: boolean; lastCounter: number; recovery: string[] } | null;
  prefs: Record<string, unknown> | null;
}

export interface PublicUser {
  id: string;
  username: string;
  displayName: string;
  role: Role;
  createdAt: number;
  lastLoginAt: number | null;
  twoFactor: boolean;
}

interface Invite {
  id: string;
  codeHash: string;
  role: Role;
  label: string;
  createdBy: string;
  createdAt: number;
  expiresAt: number;
}

interface Reset {
  userId: string;
  codeHash: string;
  expiresAt: number;
}

interface FileShape {
  users: User[];
  invites: Invite[];
}

const SCRYPT = { N: 1 << 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const COMMON = new Set([
  "password", "password1", "password123", "123456789012", "qwertyuiop", "letmeinplease", "iloveyou", "administrator",
  "passw0rd", "welcome123", "changeme", "1q2w3e4r5t6y", "qwerty123456", "abcdefghijkl", "monkey123456", "trustno1",
]);

function scrypt(password: string, salt: Buffer, keylen = 32): Promise<Buffer> {
  return new Promise((res, rej) => scryptCb(password.normalize("NFKC"), salt, keylen, SCRYPT, (e, k) => (e ? rej(e) : res(k))));
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt);
  return `scrypt$15$8$1$${salt.toString("base64url")}$${key.toString("base64url")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parts = stored.split("$");
  if (parts.length !== 6 || parts[0] !== "scrypt") return false;
  const salt = Buffer.from(parts[4]!, "base64url");
  const want = Buffer.from(parts[5]!, "base64url");
  const got = await scrypt(password, salt, want.length);
  return got.length === want.length && timingSafeEqual(got, want);
}

// A real hash of a random password, so unknown usernames cost the same time as known ones.
let DUMMY: Promise<string> | null = null;
const dummyHash = () => (DUMMY ??= hashPassword(randomBytes(18).toString("base64")));

// ------------------------------------------------------------------ TOTP

const B32A = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32Encode(buf: Buffer): string {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32A[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32A[(value << (5 - bits)) & 31];
  return out;
}
export function base32Decode(s: string): Buffer {
  const clean = s.toUpperCase().replace(/[^A-Z2-7]/g, "");
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    value = (value << 5) | B32A.indexOf(ch);
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}
export function totpAt(secret: string, counter: number): string {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac("sha1", base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1]! & 15;
  const code = ((h[o]! & 0x7f) << 24) | (h[o + 1]! << 16) | (h[o + 2]! << 8) | h[o + 3]!;
  return String(code % 1_000_000).padStart(6, "0");
}
/** Returns the matching counter, or -1. */
export function checkTotp(secret: string, code: string, now = Date.now()): number {
  const c = code.replace(/\s/g, "");
  if (!/^\d{6}$/.test(c)) return -1;
  const t = Math.floor(now / 30_000);
  for (const d of [0, -1, 1]) if (safeEqual(totpAt(secret, t + d), c)) return t + d;
  return -1;
}

// ------------------------------------------------------------------ store

export type AuthResult =
  | { ok: true; user: User }
  | { ok: false; error: string; needTotp?: boolean; status: number };

export class AccountStore {
  private data: FileShape;
  private setupHash: string | null = null;
  private resets: Reset[] = [];
  private failIp: RateLimiter;
  private failUser: RateLimiter;
  private signupIp = new RateLimiter(10, 15 * 60_000);

  constructor(private readonly opts: { passwordMinLength: number; maxFailsPerIp: number; maxFailsPerUser: number; inviteDays: number }) {
    const raw = readJson<Partial<FileShape>>(paths.users(), {});
    this.data = { users: Array.isArray(raw.users) ? raw.users : [], invites: Array.isArray(raw.invites) ? raw.invites : [] };
    this.failIp = new RateLimiter(opts.maxFailsPerIp, 15 * 60_000);
    this.failUser = new RateLimiter(opts.maxFailsPerUser, 15 * 60_000);
    void dummyHash();
  }

  get minLength(): number {
    return this.opts.passwordMinLength;
  }

  hasOwner(): boolean {
    return this.data.users.some((u) => u.role === "owner");
  }

  count(): number {
    return this.data.users.length;
  }

  /** New one-time code for creating the owner account. Only valid while no owner exists. */
  newSetupCode(): string | null {
    if (this.hasOwner()) return null;
    const code = randomCode(12);
    this.setupHash = sha256(code);
    return code;
  }

  get(id: string): User | undefined {
    return this.data.users.find((u) => u.id === id);
  }

  list(): PublicUser[] {
    return this.data.users.map(toPublic);
  }

  // -------------------------------------------------------------- validation

  checkUsername(u: string): string | null {
    if (!/^[a-z0-9][a-z0-9._-]{2,31}$/.test(u)) return "Usernames are 3 to 32 characters: lowercase letters, digits, dot, dash or underscore.";
    if (this.data.users.some((x) => x.username === u)) return "That username is taken.";
    return null;
  }

  checkPassword(pw: string, username = ""): string | null {
    if (pw.length < this.opts.passwordMinLength) return `Use at least ${this.opts.passwordMinLength} characters. A short sentence works well.`;
    if (pw.length > 256) return "Passwords can be at most 256 characters.";
    const low = pw.toLowerCase();
    if (username && low.includes(username.toLowerCase())) return "Don't include your username in the password.";
    if (COMMON.has(low) || /^(.)\1+$/.test(pw)) return "That password is too easy to guess.";
    return null;
  }

  // -------------------------------------------------------------- signup

  async signup(input: { username: string; displayName: string; password: string; code: string }, ip: string): Promise<{ ok: true; user: User } | { ok: false; error: string; status: number }> {
    if (!this.signupIp.take(ip)) return { ok: false, error: "Too many attempts. Wait 15 minutes.", status: 429 };
    const username = input.username.trim().toLowerCase();
    const code = input.code.toUpperCase().replace(/[^0-9A-Z]/g, "");
    const hash = sha256(code);
    let role: Role | null = null;
    let inviteIdx = -1;
    if (!this.hasOwner()) {
      if (this.setupHash && safeEqual(this.setupHash, hash)) role = "owner";
    } else {
      const now = Date.now();
      inviteIdx = this.data.invites.findIndex((i) => i.expiresAt > now && safeEqual(i.codeHash, hash));
      if (inviteIdx >= 0) role = this.data.invites[inviteIdx]!.role;
    }
    if (!role) {
      return { ok: false, error: this.hasOwner() ? "That invite code is wrong or expired. Ask the owner for a new one." : "That setup code is wrong. Use the code printed in the terminal where VESYRA is running.", status: 401 };
    }
    const uErr = this.checkUsername(username);
    if (uErr) return { ok: false, error: uErr, status: 400 };
    const pErr = this.checkPassword(input.password, username);
    if (pErr) return { ok: false, error: pErr, status: 400 };
    const now = Date.now();
    const user: User = {
      id: randomId(8),
      username,
      displayName: cleanName(input.displayName) || username,
      role,
      passHash: await hashPassword(input.password),
      createdAt: now,
      lastLoginAt: now,
      passwordChangedAt: now,
      totp: null,
      prefs: null,
    };
    // Re-check after the await so two racing signups can't both become owner or reuse one invite.
    if (role === "owner" && this.hasOwner()) return { ok: false, error: "The owner account already exists. Sign in instead.", status: 409 };
    if (this.data.users.some((x) => x.username === username)) return { ok: false, error: "That username is taken.", status: 400 };
    if (role === "owner") this.setupHash = null;
    else {
      const idx = this.data.invites.findIndex((i) => safeEqual(i.codeHash, hash));
      if (idx < 0) return { ok: false, error: "That invite was just used. Ask for a new one.", status: 409 };
      this.data.invites.splice(idx, 1);
    }
    this.data.users.push(user);
    this.save();
    return { ok: true, user };
  }

  // -------------------------------------------------------------- login

  async login(input: { username: string; password: string; totp?: string }, ip: string): Promise<AuthResult> {
    const username = input.username.trim().toLowerCase().slice(0, 64);
    const ukey = `u:${username}`;
    if (this.failIp.blocked(ip) || this.failUser.blocked(ukey)) {
      return { ok: false, error: "Too many failed sign-ins. Wait 15 minutes and try again.", status: 429 };
    }
    const user = this.data.users.find((u) => u.username === username);
    const okPw = await verifyPassword(input.password.slice(0, 256), user?.passHash ?? (await dummyHash()));
    if (!user || !okPw) {
      this.failIp.take(ip);
      this.failUser.take(ukey);
      return { ok: false, error: "Wrong username or password.", status: 401 };
    }
    if (user.totp?.enabled) {
      const code = String(input.totp ?? "").trim();
      if (!code) return { ok: false, error: "Enter the 6-digit code from your authenticator app.", needTotp: true, status: 401 };
      if (!this.useSecondFactor(user, code)) {
        this.failIp.take(ip);
        this.failUser.take(ukey);
        return { ok: false, error: "That code didn't work. Use the newest code, or a recovery code.", needTotp: true, status: 401 };
      }
    }
    this.failUser.reset(ukey);
    user.lastLoginAt = Date.now();
    this.save();
    return { ok: true, user };
  }

  /** TOTP code or a single-use recovery code. */
  private useSecondFactor(user: User, code: string): boolean {
    const t = user.totp;
    if (!t) return false;
    const counter = checkTotp(t.secret, code);
    if (counter >= 0) {
      if (counter <= t.lastCounter) return false; // replay
      t.lastCounter = counter;
      return true;
    }
    const rc = code.toUpperCase().replace(/[^0-9A-Z]/g, "");
    if (rc.length === 10) {
      const h = sha256(rc);
      const i = t.recovery.findIndex((x) => safeEqual(x, h));
      if (i >= 0) {
        t.recovery.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  // -------------------------------------------------------------- self service

  async changePassword(userId: string, current: string, next: string): Promise<string | null> {
    const u = this.get(userId);
    if (!u) return "Account not found.";
    if (!(await verifyPassword(current.slice(0, 256), u.passHash))) return "Your current password is wrong.";
    const err = this.checkPassword(next, u.username);
    if (err) return err;
    u.passHash = await hashPassword(next);
    u.passwordChangedAt = Date.now();
    this.save();
    return null;
  }

  updateProfile(userId: string, displayName: string): PublicUser {
    const u = this.get(userId);
    if (!u) throw new Error("Account not found.");
    u.displayName = cleanName(displayName) || u.username;
    this.save();
    return toPublic(u);
  }

  savePrefs(userId: string, prefs: Record<string, unknown>): void {
    const u = this.get(userId);
    if (!u) throw new Error("Account not found.");
    if (JSON.stringify(prefs).length > 16_000) throw new Error("Preferences are too large.");
    u.prefs = prefs;
    this.save();
  }

  totpBegin(userId: string): { secret: string; uri: string } {
    const u = this.get(userId);
    if (!u) throw new Error("Account not found.");
    if (u.totp?.enabled) throw new Error("Two-step sign-in is already on.");
    const secret = base32Encode(randomBytes(20));
    u.totp = { secret, enabled: false, lastCounter: 0, recovery: [] };
    this.save();
    const label = encodeURIComponent(`VESYRA:${u.username}`);
    return { secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=VESYRA&algorithm=SHA1&digits=6&period=30` };
  }

  totpEnable(userId: string, code: string): string[] {
    const u = this.get(userId);
    if (!u?.totp || u.totp.enabled) throw new Error("Start two-step setup first.");
    const counter = checkTotp(u.totp.secret, code);
    if (counter < 0) throw new Error("That code didn't match. Check the time on your phone and try the next code.");
    const codes = Array.from({ length: 8 }, () => randomCode(10));
    u.totp.enabled = true;
    u.totp.lastCounter = counter;
    u.totp.recovery = codes.map((c) => sha256(c));
    this.save();
    return codes.map((c) => `${c.slice(0, 5)}-${c.slice(5)}`);
  }

  async totpDisable(userId: string, password: string): Promise<void> {
    const u = this.get(userId);
    if (!u) throw new Error("Account not found.");
    if (!(await verifyPassword(password.slice(0, 256), u.passHash))) throw new Error("Your password is wrong.");
    u.totp = null;
    this.save();
  }

  // -------------------------------------------------------------- people (owner/admin)

  createInvite(by: User | "cli", role: Role, label: string, days = this.opts.inviteDays): { id: string; code: string; expiresAt: number; role: Role } {
    if (!INVITABLE_ROLES.includes(role)) throw new Error("Pick admin, member, approver or viewer.");
    if (by !== "cli" && role === "admin" && by.role !== "owner") throw new Error("Only the owner can invite admins.");
    if (!this.hasOwner()) throw new Error("Create the owner account first.");
    const code = randomCode(12);
    const now = Date.now();
    const inv: Invite = { id: randomId(6), codeHash: sha256(code), role, label: cleanName(label) || role, createdBy: by === "cli" ? "terminal" : by.username, createdAt: now, expiresAt: now + Math.min(90, Math.max(1, days)) * 86_400_000 };
    this.data.invites = this.data.invites.filter((i) => i.expiresAt > now);
    this.data.invites.push(inv);
    this.save();
    return { id: inv.id, code, expiresAt: inv.expiresAt, role };
  }

  invites(): Omit<Invite, "codeHash">[] {
    const now = Date.now();
    return this.data.invites.filter((i) => i.expiresAt > now).map(({ codeHash: _c, ...rest }) => rest);
  }

  revokeInvite(id: string): boolean {
    const before = this.data.invites.length;
    this.data.invites = this.data.invites.filter((i) => i.id !== id);
    if (before !== this.data.invites.length) this.save();
    return before !== this.data.invites.length;
  }

  setRole(by: User | "cli", id: string, role: Role): PublicUser {
    const u = this.get(id);
    if (!u) throw new Error("Account not found.");
    if (by !== "cli" && u.id === by.id) throw new Error("You can't change your own role.");
    if (u.role === "owner") throw new Error("The owner's role can't be changed.");
    if (!INVITABLE_ROLES.includes(role)) throw new Error("Pick admin, member, approver or viewer.");
    if (by !== "cli" && (role === "admin" || u.role === "admin") && by.role !== "owner") throw new Error("Only the owner can add or remove admins.");
    u.role = role;
    this.save();
    return toPublic(u);
  }

  remove(by: User | "cli", id: string): User {
    const u = this.get(id);
    if (!u) throw new Error("Account not found.");
    if (u.role === "owner") throw new Error("The owner account can't be removed.");
    if (by !== "cli") {
      if (u.id === by.id) throw new Error("You can't remove yourself.");
      if (u.role === "admin" && by.role !== "owner") throw new Error("Only the owner can remove admins.");
    }
    this.data.users = this.data.users.filter((x) => x.id !== id);
    this.save();
    return u;
  }

  // -------------------------------------------------------------- password reset (terminal only)

  createReset(username: string, minutes = 15): { code: string; expiresAt: number } {
    const u = this.data.users.find((x) => x.username === username.trim().toLowerCase());
    if (!u) throw new Error("No account with that username.");
    const code = randomCode(12);
    const expiresAt = Date.now() + minutes * 60_000;
    this.resets = this.resets.filter((r) => r.expiresAt > Date.now() && r.userId !== u.id);
    this.resets.push({ userId: u.id, codeHash: sha256(code), expiresAt });
    return { code, expiresAt };
  }

  async redeemReset(input: { username: string; code: string; password: string }, ip: string): Promise<{ ok: true; user: User } | { ok: false; error: string; status: number }> {
    if (this.failIp.blocked(ip)) return { ok: false, error: "Too many failed attempts. Wait 15 minutes.", status: 429 };
    const u = this.data.users.find((x) => x.username === input.username.trim().toLowerCase());
    const hash = sha256(input.code.toUpperCase().replace(/[^0-9A-Z]/g, ""));
    const idx = u ? this.resets.findIndex((r) => r.userId === u.id && r.expiresAt > Date.now() && safeEqual(r.codeHash, hash)) : -1;
    if (!u || idx < 0) {
      this.failIp.take(ip);
      return { ok: false, error: "That reset code is wrong or expired. Run `vesyra reset-password <username>` for a new one.", status: 401 };
    }
    const err = this.checkPassword(input.password, u.username);
    if (err) return { ok: false, error: err, status: 400 };
    this.resets.splice(idx, 1);
    u.passHash = await hashPassword(input.password);
    u.passwordChangedAt = Date.now();
    u.totp = null; // a terminal reset also clears two-step, since the phone may be the thing that was lost
    this.save();
    return { ok: true, user: u };
  }

  private save(): void {
    writeJson(paths.users(), this.data);
  }
}

export function toPublic(u: User): PublicUser {
  return { id: u.id, username: u.username, displayName: u.displayName, role: u.role, createdAt: u.createdAt, lastLoginAt: u.lastLoginAt, twoFactor: !!u.totp?.enabled };
}

function cleanName(s: string): string {
  return String(s ?? "").replace(/[^\p{L}\p{N} ._\-()'&]/gu, "").trim().slice(0, 48);
}
