import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync, chmodSync, existsSync, readFileSync, openSync, closeSync, fsyncSync } from "node:fs";
import { dirname } from "node:path";

export const now = (): number => Date.now();

export function sha256(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function randomId(bytes = 9): string {
  return randomBytes(bytes).toString("base64url");
}

/** Crockford-style base32 without ambiguous characters (no I, L, O, U). */
const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function randomCode(len = 10): string {
  const buf = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += B32[buf[i]! % 32];
  return out;
}

export function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) {
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

export function ensureDir(path: string): void {
  if (!existsSync(path)) mkdirSync(path, { recursive: true, mode: 0o700 });
}

/** Write a file atomically with owner-only permissions. */
export function writeFileAtomic(path: string, data: string | Buffer): void {
  ensureDir(dirname(path));
  const tmp = `${path}.${process.pid}.${randomId(4)}.tmp`;
  writeFileSync(tmp, data, { mode: 0o600 });
  try {
    const fd = openSync(tmp, "r+");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  } catch { /* fsync is best effort on some filesystems */ }
  renameSync(tmp, path);
  try { chmodSync(path, 0o600); } catch { /* Windows ignores POSIX modes */ }
}

export function readJson<T>(path: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return fallback;
  }
}

export function writeJson(path: string, value: unknown): void {
  writeFileAtomic(path, JSON.stringify(value, null, 2) + "\n");
}

export function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

export function slug(input: string, max = 40): string {
  const s = input.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  return (s || "thread").slice(0, max).replace(/-+$/, "");
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function str(v: unknown, max = 100_000): string | undefined {
  if (typeof v !== "string") return undefined;
  return v.length > max ? undefined : v;
}

export function formatNumber(n: number): string {
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + "M";
  if (n >= 10_000) return (n / 1_000).toFixed(1) + "k";
  return String(Math.round(n));
}

export function dayKey(ts = Date.now()): string {
  const d = new Date(ts);
  const p = (x: number) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
