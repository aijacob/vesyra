import type { SlimLevel } from "../config.js";
import { estimateTokens } from "./estimate.js";

/**
 * Prompt slimmer. Cuts tokens from what you send without changing what you mean.
 *
 * safe:
 *   - strips ANSI color codes and terminal noise
 *   - normalizes line endings and trailing whitespace, collapses blank-line runs
 *   - folds repeated identical lines ("line  (x37)")
 *   - trims huge pasted logs to head, tail and every error/warning line
 *   - swaps pasted file contents for a path reference when the file is in the repo
 * aggressive (adds):
 *   - drops politeness filler ("could you please", "thanks in advance")
 *   - collapses runs of spaces outside code blocks
 */

export interface SlimResult {
  text: string;
  before: number;
  after: number;
  saved: number;
  notes: string[];
}

export type FileResolver = (contentHash: string) => string | undefined;

const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g;
const LOG_HINT = /^\s*(?:\[?\d{4}-\d\d-\d\d[T ][\d:.]+|\[?\d\d:\d\d:\d\d|\s*at\s+\S+\s+\(|\s*File ".+", line \d+|(?:INFO|DEBUG|TRACE|WARN|ERROR|FATAL)\b|npm (?:ERR|WARN)|\s+\^+\s*$)/;
const IMPORTANT = /\b(?:error|err!|fail(?:ed|ure)?|exception|traceback|fatal|panic|warn(?:ing)?|cannot|unable|denied|undefined|not found|expected|assert)/i;
const FILLER: RegExp[] = [
  /^\s*(?:hi|hey|hello)(?: there)?[,!.\s]+/i,
  /\b(?:could|can|would) you (?:please |kindly )?/gi,
  /\bplease\s+(?=\w)/gi,
  /\bkindly\s+/gi,
  /\bI was wondering if you could\s+/gi,
  /\bI would like you to\s+/gi,
  /\bI want you to\s+/gi,
  /\b(?:thanks|thank you)(?: so much| very much)?(?: in advance)?[.!]*\s*$/gim,
  /\bif (?:that's|that is|it's) (?:ok|okay|possible|not too much trouble)[,.]?\s*/gi,
];

const LOG_BLOCK_MIN = 120;
const KEEP_HEAD = 40;
const KEEP_TAIL = 80;
const KEEP_IMPORTANT = 60;

export function normalizeForHash(s: string): string {
  return s.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim();
}

function foldRepeats(lines: string[]): { lines: string[]; folded: number } {
  const out: string[] = [];
  let folded = 0;
  for (let i = 0; i < lines.length; ) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i] && lines[i]!.trim() !== "") j++;
    const n = j - i;
    if (n >= 3) {
      out.push(`${lines[i]}  (x${n})`);
      folded += n - 1;
    } else {
      for (let k = i; k < j; k++) out.push(lines[k]!);
    }
    i = j;
  }
  return { lines: out, folded };
}

function trimLog(lines: string[]): { lines: string[]; trimmed: number } | null {
  if (lines.length < LOG_BLOCK_MIN) return null;
  const logLike = lines.filter((l) => LOG_HINT.test(l) || IMPORTANT.test(l)).length;
  if (logLike / lines.length < 0.25) return null;
  const keep = new Set<number>();
  for (let i = 0; i < KEEP_HEAD; i++) keep.add(i);
  for (let i = lines.length - KEEP_TAIL; i < lines.length; i++) keep.add(i);
  let imp = 0;
  for (let i = KEEP_HEAD; i < lines.length - KEEP_TAIL && imp < KEEP_IMPORTANT; i++) {
    if (IMPORTANT.test(lines[i]!)) {
      keep.add(i);
      imp++;
    }
  }
  const out: string[] = [];
  let gap = 0;
  let trimmed = 0;
  for (let i = 0; i < lines.length; i++) {
    if (keep.has(i)) {
      if (gap) {
        out.push(`[... ${gap} lines trimmed by vesyra ...]`);
        trimmed += gap;
        gap = 0;
      }
      out.push(lines[i]!);
    } else gap++;
  }
  if (gap) {
    out.push(`[... ${gap} lines trimmed by vesyra ...]`);
    trimmed += gap;
  }
  return { lines: out, trimmed };
}

interface Segment {
  code: boolean;
  fence?: string;
  lang?: string;
  body: string;
}

function segments(text: string): Segment[] {
  const out: Segment[] = [];
  const re = /^(```+|~~~+)([^\n]*)\n([\s\S]*?)\n\1[ \t]*$/gm;
  let last = 0;
  for (let m: RegExpExecArray | null; (m = re.exec(text)); ) {
    if (m.index > last) out.push({ code: false, body: text.slice(last, m.index) });
    out.push({ code: true, fence: m[1], lang: m[2]!.trim(), body: m[3]! });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ code: false, body: text.slice(last) });
  return out;
}

export function slimPrompt(input: string, level: SlimLevel, opts: { family?: string; resolveFile?: FileResolver; hash?: (s: string) => string } = {}): SlimResult {
  const before = estimateTokens(input, opts.family);
  if (level === "off" || !input.trim()) return { text: input, before, after: before, saved: 0, notes: [] };

  const notes: string[] = [];
  let text = input.replace(/\r\n?/g, "\n");
  const ansiCount = (text.match(ANSI) || []).length;
  if (ansiCount) {
    text = text.replace(ANSI, "");
    notes.push(`removed ${ansiCount} terminal color codes`);
  }

  let foldedTotal = 0;
  let trimmedTotal = 0;
  let swapped = 0;

  const segs = segments(text).map((seg) => {
    let lines = seg.body.split("\n").map((l) => l.replace(/[ \t]+$/, ""));

    if (seg.code && opts.resolveFile && opts.hash && lines.length >= 15) {
      const path = opts.resolveFile(opts.hash(normalizeForHash(seg.body)));
      if (path) {
        swapped++;
        return `(Contents of \`${path}\` from this repo, unchanged. Read it from disk.)`;
      }
    }

    const f = foldRepeats(lines);
    lines = f.lines;
    foldedTotal += f.folded;

    const t = trimLog(lines);
    if (t) {
      lines = t.lines;
      trimmedTotal += t.trimmed;
    }

    let body = lines.join("\n");
    if (!seg.code) {
      body = body.replace(/\n{3,}/g, "\n\n");
      if (level === "aggressive") {
        for (const re of FILLER) body = body.replace(re, "");
        body = body.replace(/[ \t]{2,}/g, " ");
      }
    }
    return seg.code ? `${seg.fence}${seg.lang ?? ""}\n${body}\n${seg.fence}` : body;
  });

  text = segs.join("").replace(/^\s+|\s+$/g, "");

  // Unfenced giant pastes (raw logs) get the same treatment.
  if (!/```|~~~/.test(text)) {
    const t = trimLog(text.split("\n"));
    if (t) {
      text = t.lines.join("\n");
      trimmedTotal += t.trimmed;
    }
  }

  if (foldedTotal) notes.push(`folded ${foldedTotal} repeated lines`);
  if (trimmedTotal) notes.push(`trimmed ${trimmedTotal} log lines (kept head, tail and errors)`);
  if (swapped) notes.push(`replaced ${swapped} pasted file${swapped > 1 ? "s" : ""} with a path reference`);
  if (level === "aggressive") notes.push("dropped filler phrasing");

  const after = estimateTokens(text, opts.family);
  return { text, before, after, saved: Math.max(0, before - after), notes };
}
