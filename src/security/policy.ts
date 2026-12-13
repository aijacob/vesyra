import { isAbsolute, normalize, relative, resolve, sep } from "node:path";
import { homedir } from "node:os";

/**
 * Tool-approval policy engine. Every tool call an agent wants to make passes
 * through decide() before anyone is asked. Order of evaluation:
 *   1. Hard denies (destructive or exfiltration patterns). Never overridable.
 *   2. User rules from config (first match wins).
 *   3. Built-in "ask" guards (secrets, network, pushes, installs).
 *   4. Mode defaults (plan / ask / auto-edit).
 */

export type Decision = "allow" | "ask" | "deny";
export type PermissionMode = "plan" | "ask" | "auto-edit" | "full";

export interface PolicyRule {
  /** Tool kind or name: "bash", "read", "write", "web", "mcp", "*", or an exact tool name like "Bash". */
  tool: string;
  /** Optional regex tested against the command text or file path. */
  pattern?: string;
  decision: Decision;
  reason?: string;
}

export type ToolKind = "bash" | "read" | "write" | "web" | "mcp" | "task" | "other";

export interface ToolRequest {
  tool: string;
  input: Record<string, unknown>;
  cwd: string;
  mode: PermissionMode;
  /** ACP tool kind hint, if the agent provided one. */
  kindHint?: string;
}

export interface PolicyResult {
  decision: Decision;
  reason: string;
  kind: ToolKind;
  summary: string;
  hard?: boolean;
}

const HARD_DENY_BASH: Array<[RegExp, string]> = [
  [/\brm\s+(?:-[a-zA-Z]*\s+)*-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\s+(?:--no-preserve-root\s+)?(?:\/|~|\$HOME|\/\*|\*|\.\.?\/?)(?:\s|$|;|&)/, "recursive force delete of root, home or the whole workspace"],
  [/:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, "fork bomb"],
  [/\bmkfs(\.[a-z0-9]+)?\b/, "filesystem format"],
  [/\bdd\b[^\n]*\bof=\/dev\/(?:sd|hd|nvme|disk|mmcblk)/, "raw write to a disk device"],
  [/>\s*\/dev\/(?:sd|hd|nvme|disk)[a-z0-9]*/, "redirect into a disk device"],
  [/\b(?:curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish|pwsh|powershell|iex|Invoke-Expression|python3?|node|perl|ruby)\b/i, "piping a download straight into an interpreter"],
  [/\bchmod\s+(?:-[a-zA-Z]*R[a-zA-Z]*\s+)?(?:0?777|a\+rwx)\s+\/(?:\s|$)/, "making the whole filesystem world-writable"],
  [/\b(?:shutdown|reboot|halt|poweroff)\b(?:\s|$)/, "powering off the machine"],
  [/\bformat\s+[a-zA-Z]:/i, "formatting a Windows drive"],
  [/\bRemove-Item\b[^\n]*-Recurse[^\n]*\s(?:[A-Za-z]:\\?\s*$|[A-Za-z]:\\\*|\$env:USERPROFILE|~)(?:\s|$)/i, "recursive delete of a drive or user profile"],
  [/\bgit\s+push\b[^\n]*(?:--force\b|-f\b|--force-with-lease\b)[^\n]*\b(?:main|master|production|prod|release)\b/, "force-push to a protected branch"],
  [/\bgit\s+push\b[^\n]*\b(?:main|master)\b[^\n]*(?:--force\b|-f\b)/, "force-push to a protected branch"],
  [/(?:^|[\s;&|])(?:cat|type|less|more|cp|scp|curl|base64)\b[^\n]*\.vesyra[\\/](?:devices|config|users)\.json|\.vesyra[\\/]admin\.secret/, "reading vesyra's own device tokens"],
  [/\bhistory\s+-c\b|\bunset\s+HISTFILE\b/, "erasing shell history"],
  [/\b(?:nc|ncat|netcat)\b[^\n]*\s-e\s/, "reverse shell"],
  [/\/dev\/tcp\/[0-9a-z.\-]+\/\d+/i, "raw TCP socket from the shell"],
];

const ASK_BASH: Array<[RegExp, string]> = [
  [/\bgit\s+push\b/, "pushes to a remote"],
  [/\bgit\s+(?:reset\s+--hard|clean\s+-[a-zA-Z]*f|checkout\s+--\s|rebase|filter-branch|branch\s+-D)\b/, "rewrites or discards git history or files"],
  [/\b(?:npm|pnpm|yarn|bun)\s+(?:i|install|add|publish|exec|dlx)\b|\bnpx\b|\bpip3?\s+install\b|\buv\s+(?:pip|add)\b|\bcargo\s+install\b|\bgo\s+install\b|\bbrew\s+install\b|\bwinget\s+install\b|\bchoco\s+install\b/, "installs or runs third-party packages"],
  [/\b(?:curl|wget|iwr|Invoke-WebRequest|irm|Invoke-RestMethod|scp|rsync|ssh|ftp|sftp)\b/i, "network access"],
  [/\bsudo\b|\bdoas\b|\brunas\b|Start-Process[^\n]*-Verb\s+RunAs/i, "elevated privileges"],
  [/\brm\b[^\n]*-[a-zA-Z]*r|\bRemove-Item\b[^\n]*-Recurse|\brmdir\s+\/s\b|\bdel\s+\/s\b/i, "recursive delete"],
  [/(?:\.env\b|id_rsa|id_ed25519|\.pem\b|\.key\b|\.aws[\\/]credentials|\.npmrc|\.netrc|\.ssh[\\/]|\.gnupg)/, "touches secrets or keys"],
  [/\bchmod\b|\bchown\b|\bicacls\b|\btakeown\b/i, "changes file permissions"],
  [/\bdocker\s+(?:run|exec|rm|rmi|system\s+prune)\b|\bkubectl\s+(?:delete|apply|exec)\b|\bterraform\s+(?:apply|destroy)\b/, "infrastructure change"],
  [/\b(?:crontab|systemctl|launchctl|schtasks|reg\s+add|Set-ItemProperty)\b/i, "persistent system change"],
];

const SAFE_BASH_PREFIXES = [
  /^(?:ls|dir|pwd|whoami|date|echo|printf|which|where|type|true)(?:\s|$)/,
  /^(?:cat|head|tail|wc|nl|stat|file|tree)\s/,
  /^(?:grep|rg|ag|fd)\s/,
  /^find\s(?![^\n]*-(?:exec|execdir|delete|ok)\b)/,
  /^git\s+(?:status|diff|log|show|branch|rev-parse|ls-files|blame|remote\s+-v|describe|shortlog)(?:\s|$)/,
  /^(?:node|npm|pnpm|yarn|bun|python3?|go|cargo|rustc|deno|tsc)\s+(?:-v|--version|version)(?:\s|$)/,
  /^Get-(?:ChildItem|Content|Location|Item|Command)\b/i,
];

const SHELL_META = /[;&|`$<>]|\$\(|\n/;

const SENSITIVE_PATH = /(?:^|[\\/])(?:\.env(?:\.[\w.-]+)?|[^\\/]*\.pem|[^\\/]*\.key|id_rsa[^\\/]*|id_ed25519[^\\/]*|\.npmrc|\.netrc|\.pypirc|credentials(?:\.json)?|secrets?\.(?:json|ya?ml|toml))$|(?:^|[\\/])\.(?:ssh|aws|gnupg|kube|docker)(?:[\\/]|$)/i;
const VESYRA_PRIVATE = /(?:^|[\\/])\.vesyra[\\/](?:devices\.json|users\.json|config\.json|admin\.secret|tls[\\/])/i;

const READ_TOOLS = new Set(["Read", "Glob", "Grep", "LS", "NotebookRead", "TodoWrite", "TodoRead", "ExitPlanMode", "BashOutput", "ListMcpResources", "ReadMcpResource"]);
const WRITE_TOOLS = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit"]);
const BASH_TOOLS = new Set(["Bash", "PowerShell", "KillShell", "shell", "exec"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);

export function classify(req: ToolRequest): ToolKind {
  const t = req.tool;
  if (t.startsWith("mcp__")) return "mcp";
  if (BASH_TOOLS.has(t)) return "bash";
  if (READ_TOOLS.has(t)) return "read";
  if (WRITE_TOOLS.has(t)) return "write";
  if (WEB_TOOLS.has(t)) return "web";
  if (t === "Task" || t === "Agent") return "task";
  switch ((req.kindHint || "").toLowerCase()) {
    case "read": case "search": case "think": return "read";
    case "edit": case "delete": case "move": return "write";
    case "execute": return "bash";
    case "fetch": return "web";
  }
  return "other";
}

export function commandText(input: Record<string, unknown>): string {
  for (const k of ["command", "cmd", "script"]) {
    const v = input[k];
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return v.filter((x) => typeof x === "string").join(" ");
  }
  return "";
}

export function pathsOf(input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const k of ["file_path", "path", "notebook_path", "filePath", "target", "destination", "source"]) {
    const v = input[k];
    if (typeof v === "string" && v) out.push(v);
  }
  if (Array.isArray(input.edits)) {
    for (const e of input.edits) if (e && typeof e === "object" && typeof (e as Record<string, unknown>).file_path === "string") out.push((e as Record<string, string>).file_path!);
  }
  if (Array.isArray(input.locations)) {
    for (const l of input.locations) if (l && typeof l === "object" && typeof (l as Record<string, unknown>).path === "string") out.push((l as Record<string, string>).path!);
  }
  return out;
}

function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") || p.startsWith("~\\") ? homedir() + p.slice(1) : p;
}

export function isInside(root: string, p: string): boolean {
  const abs = normalize(isAbsolute(expandHome(p)) ? expandHome(p) : resolve(root, p));
  const rel = relative(normalize(root), abs);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel) && !rel.startsWith(".." + sep));
}

function summarize(kind: ToolKind, req: ToolRequest): string {
  const cmd = commandText(req.input);
  if (cmd) return cmd.length > 300 ? cmd.slice(0, 300) + "..." : cmd;
  const ps = pathsOf(req.input);
  if (ps.length) return ps.join(", ");
  if (typeof req.input.pattern === "string") return `/${req.input.pattern}/`;
  if (typeof req.input.url === "string") return req.input.url;
  if (typeof req.input.query === "string") return `"${req.input.query}"`;
  return req.tool;
}

function ruleMatches(rule: PolicyRule, req: ToolRequest, kind: ToolKind, subject: string): boolean {
  const toolOk = rule.tool === "*" || rule.tool === kind || rule.tool === req.tool;
  if (!toolOk) return false;
  if (!rule.pattern) return true;
  try {
    return new RegExp(rule.pattern).test(subject);
  } catch {
    return false;
  }
}

export function decide(req: ToolRequest, userRules: PolicyRule[] = []): PolicyResult {
  const kind = classify(req);
  const summary = summarize(kind, req);
  const cmd = commandText(req.input);
  const paths = pathsOf(req.input);
  const subject = cmd || paths.join(" ") || String(req.input.url ?? "");

  // 1. Hard denies.
  if (kind === "bash" || cmd) {
    for (const [re, why] of HARD_DENY_BASH) {
      if (re.test(cmd)) return { decision: "deny", reason: `Blocked: ${why}.`, kind, summary, hard: true };
    }
  }
  for (const p of paths) {
    if (VESYRA_PRIVATE.test(p)) return { decision: "deny", reason: "Blocked: vesyra's private key and device store.", kind, summary, hard: true };
  }

  // 2. User rules.
  for (const r of userRules) {
    if (ruleMatches(r, req, kind, subject)) {
      return { decision: r.decision, reason: r.reason || `Matched your rule (${r.tool}${r.pattern ? " /" + r.pattern + "/" : ""}).`, kind, summary };
    }
  }

  // Plan mode is read-only, full stop.
  if (req.mode === "plan" && (kind === "write" || kind === "bash" || kind === "mcp" || kind === "other")) {
    if (kind === "bash" && isSafeReadOnly(cmd)) return { decision: "allow", reason: "Read-only command in plan mode.", kind, summary };
    return { decision: "deny", reason: "Plan mode is read-only.", kind, summary };
  }

  // 3. Built-in guards.
  if (kind === "bash" || cmd) {
    for (const [re, why] of ASK_BASH) {
      if (re.test(cmd)) return { decision: "ask", reason: `Needs approval: ${why}.`, kind, summary };
    }
  }
  for (const p of paths) {
    if (SENSITIVE_PATH.test(p)) return { decision: "ask", reason: "Needs approval: touches a secrets or key file.", kind, summary };
  }

  // 4. Mode defaults.
  if (req.mode === "full") return { decision: "allow", reason: "Full access mode.", kind, summary };
  switch (kind) {
    case "read":
      if (paths.some((p) => !isInside(req.cwd, p))) return { decision: "ask", reason: "Reads outside the workspace.", kind, summary };
      return { decision: "allow", reason: "Read inside the workspace.", kind, summary };
    case "write":
      if (paths.some((p) => !isInside(req.cwd, p))) return { decision: "ask", reason: "Writes outside the workspace.", kind, summary };
      if (req.mode === "auto-edit") return { decision: "allow", reason: "Auto-edit mode, inside the workspace.", kind, summary };
      return { decision: "ask", reason: "Edits a file.", kind, summary };
    case "bash":
      if (isSafeReadOnly(cmd)) return { decision: "allow", reason: "Read-only command.", kind, summary };
      return { decision: "ask", reason: "Runs a command.", kind, summary };
    case "web":
      return req.tool === "WebSearch"
        ? { decision: "allow", reason: "Web search.", kind, summary }
        : { decision: "ask", reason: "Fetches a URL.", kind, summary };
    case "task":
      return { decision: "allow", reason: "Subagent; its own tool calls are checked too.", kind, summary };
    default:
      return { decision: "ask", reason: kind === "mcp" ? "Calls an MCP tool." : "Unknown tool.", kind, summary };
  }
}

export function isSafeReadOnly(cmd: string): boolean {
  const c = cmd.trim();
  if (!c || SHELL_META.test(c)) return false;
  if (/(?:\.env\b|id_rsa|id_ed25519|\.pem\b|\.aws|\.ssh|\.npmrc|\.netrc|\.vesyra)/.test(c)) return false;
  return SAFE_BASH_PREFIXES.some((re) => re.test(c));
}
