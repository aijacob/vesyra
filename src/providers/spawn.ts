import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";

const IS_WIN = process.platform === "win32";

/** Find an executable on PATH (honours PATHEXT on Windows). */
export function resolveCommand(cmd: string): string | null {
  if (!cmd) return null;
  const exts = IS_WIN ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";").filter(Boolean) : [""];
  const candidates = (base: string) => (IS_WIN ? [...exts.map((e) => base + e.toLowerCase()), ...exts.map((e) => base + e), base] : [base]);
  const isFile = (p: string) => {
    try { return statSync(p).isFile(); } catch { return false; }
  };
  if (isAbsolute(cmd) || cmd.includes("/") || cmd.includes("\\")) {
    for (const c of candidates(cmd)) if (isFile(c)) return c;
    return null;
  }
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const c of candidates(join(dir, cmd))) if (existsSync(c) && isFile(c)) return c;
  }
  return null;
}

/** Strip vesyra's own variables so agents never see them. */
export function agentEnv(extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("VESYRA_")) env[k] = v;
  return { ...env, ...extra };
}

/** Arguments that are safe to hand to cmd.exe unquoted. */
const SAFE_SHELL_ARG = /^[A-Za-z0-9_\-.:=/\\@+,]+$/;

/**
 * Spawn an agent CLI. Prompts never travel as arguments (they go over stdin),
 * so argv only holds flags vesyra controls. On Windows, npm installs `.cmd`
 * shims that require a shell; in that case every argument must match a strict
 * allowlist or we refuse to start.
 */
export function spawnAgent(command: string, args: string[], opts: { cwd: string; env?: NodeJS.ProcessEnv }): ChildProcess {
  const needsShell = IS_WIN && /\.(cmd|bat)$/i.test(command);
  if (needsShell) {
    const bad = args.find((a) => !SAFE_SHELL_ARG.test(a));
    if (bad !== undefined) throw new Error(`Refusing to pass an unsafe argument through cmd.exe: ${JSON.stringify(bad)}`);
    return spawn(`"${command}"`, args, { cwd: opts.cwd, env: opts.env ?? agentEnv(), shell: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
  }
  return spawn(command, args, { cwd: opts.cwd, env: opts.env ?? agentEnv(), windowsHide: true, detached: !IS_WIN, stdio: ["pipe", "pipe", "pipe"] });
}

/** Kill the agent and everything it spawned. */
export function killTree(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  const pid = child.pid;
  if (IS_WIN) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => child.kill());
    return;
  }
  try { process.kill(-pid, signal); } catch { try { child.kill(signal); } catch { /* gone */ } }
  if (signal !== "SIGKILL") {
    setTimeout(() => { if (child.exitCode === null) killTree(child, "SIGKILL"); }, 3000).unref();
  }
}

/** Newline-delimited JSON reader with a hard cap on line size. */
export function onJsonLines(stream: NodeJS.ReadableStream, handler: (obj: Record<string, unknown>) => void, onText?: (line: string) => void): void {
  let buf = "";
  const MAX = 32 * 1024 * 1024;
  stream.setEncoding?.("utf8");
  stream.on("data", (chunk: string) => {
    buf += chunk;
    if (buf.length > MAX) buf = buf.slice(-MAX);
    let i: number;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      if (line[0] === "{") {
        try {
          handler(JSON.parse(line) as Record<string, unknown>);
          continue;
        } catch { /* fall through to text */ }
      }
      onText?.(line);
    }
  });
}

export const MODEL_RE = /^[A-Za-z0-9._:\-\[\]/@]{1,80}$/;
export const UUIDISH_RE = /^[A-Za-z0-9_\-]{6,80}$/;
