/**
 * Secret redaction. Applied to everything streamed to clients and to everything
 * written to disk (transcripts, cache, audit), so a leaked key in agent output
 * never lands on a phone screen or in a log file.
 */

interface Pattern {
  name: string;
  re: RegExp;
  /** Index of the capture group holding the secret. 0 = whole match. */
  group?: number;
}

const PATTERNS: Pattern[] = [
  { name: "private-key", re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g },
  { name: "anthropic", re: /\bsk-ant-[A-Za-z0-9_\-]{20,}/g },
  { name: "openai", re: /\bsk-(?:proj-|svcacct-|admin-)?[A-Za-z0-9_\-]{32,}/g },
  { name: "github", re: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})/g },
  { name: "gitlab", re: /\bglpat-[A-Za-z0-9_\-]{20,}/g },
  { name: "aws-access-key", re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: "google-api", re: /\bAIza[0-9A-Za-z_\-]{35}\b/g },
  { name: "slack", re: /\bxox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "stripe", re: /\b(?:sk|rk)_live_[A-Za-z0-9]{20,}/g },
  { name: "sendgrid", re: /\bSG\.[A-Za-z0-9_\-]{22}\.[A-Za-z0-9_\-]{43}\b/g },
  { name: "npm", re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { name: "huggingface", re: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { name: "jwt", re: /\beyJ[A-Za-z0-9_\-]{10,}\.eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}/g },
  { name: "url-credentials", re: /\b([a-z][a-z0-9+.\-]{0,40}:\/\/[^\s:/@]+:)([^\s@/]{3,})(@)/gi, group: 2 },
  {
    name: "assignment",
    re: /\b((?:[A-Z0-9_]*?(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|ACCESS_KEY|PRIVATE_KEY|CLIENT_SECRET|AUTH))\s*[:=]\s*["']?)([^\s"'`]{8,})/gi,
    group: 2,
  },
];

export interface RedactResult {
  text: string;
  hits: string[];
}

export function redact(input: string): RedactResult {
  if (!input) return { text: input, hits: [] };
  let text = input;
  const hits: string[] = [];
  for (const p of PATTERNS) {
    p.re.lastIndex = 0;
    text = text.replace(p.re, (...m: string[]) => {
      hits.push(p.name);
      if (!p.group) return `[redacted:${p.name}]`;
      const full = m[0]!;
      const secret = m[p.group]!;
      return full.replace(secret, `[redacted:${p.name}]`);
    });
  }
  return { text, hits };
}

export function redactText(input: string, enabled = true): string {
  return enabled ? redact(input).text : input;
}

/** Deep-redact string fields of a JSON-like value. */
export function redactDeep<T>(value: T, enabled = true): T {
  if (!enabled) return value;
  if (typeof value === "string") return redact(value).text as unknown as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, enabled)) as unknown as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v, enabled);
    return out as T;
  }
  return value;
}
