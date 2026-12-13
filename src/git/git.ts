import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { paths } from "../config.js";
import { ensureDir, slug } from "../util.js";
import { resolveCommand } from "../providers/spawn.js";

/** All git calls use argv arrays (no shell), so branch names and messages can't inject commands. */
export function git(args: string[], cwd: string, opts: { maxBuffer?: number; timeout?: number } = {}): Promise<{ ok: boolean; out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    execFile("git", args, { cwd, maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024, timeout: opts.timeout ?? 60_000, windowsHide: true, env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? ((error as unknown as { code: number }).code) : 1) : 0;
      resolve({ ok: !error, out: String(stdout), err: String(stderr), code });
    });
  });
}

export async function repoRoot(cwd: string): Promise<string | null> {
  const r = await git(["rev-parse", "--show-toplevel"], cwd);
  return r.ok ? r.out.trim() : null;
}

export async function currentBranch(cwd: string): Promise<string> {
  const r = await git(["rev-parse", "--abbrev-ref", "HEAD"], cwd);
  return r.ok ? r.out.trim() : "";
}

/** Fingerprint of the exact working-tree state; changes whenever any tracked or untracked file changes. */
export async function stateFingerprint(cwd: string): Promise<string | null> {
  const head = await git(["rev-parse", "HEAD"], cwd);
  if (!head.ok) return null;
  const status = await git(["status", "--porcelain=v1", "-uall"], cwd);
  const diff = await git(["diff", "HEAD", "--no-color", "--no-ext-diff"], cwd, { maxBuffer: 64 * 1024 * 1024 });
  const h = createHash("sha256").update(head.out).update(status.out).update(diff.out);
  // Untracked file contents are not in `git diff`, so hash them too (bounded).
  for (const line of status.out.split("\n")) {
    if (!line.startsWith("?? ")) continue;
    const f = join(cwd, line.slice(3));
    try {
      const st = statSync(f);
      if (st.isFile() && st.size < 2_000_000) h.update(f).update(readFileSync(f));
      else h.update(f + ":" + st.size + ":" + st.mtimeMs);
    } catch { /* deleted mid-scan */ }
  }
  return h.digest("hex");
}

export interface DiffResult {
  branch: string;
  stat: string;
  patch: string;
  untracked: string[];
  truncated: boolean;
}

const MAX_PATCH = 400_000;

export async function diff(cwd: string): Promise<DiffResult> {
  const [branch, stat, patch, status] = await Promise.all([
    currentBranch(cwd),
    git(["diff", "HEAD", "--stat", "--no-color"], cwd),
    git(["diff", "HEAD", "--no-color", "--no-ext-diff"], cwd, { maxBuffer: 64 * 1024 * 1024 }),
    git(["status", "--porcelain=v1", "-uall"], cwd),
  ]);
  const untracked = status.out.split("\n").filter((l) => l.startsWith("?? ")).map((l) => l.slice(3));
  const truncated = patch.out.length > MAX_PATCH;
  return { branch, stat: stat.out, patch: truncated ? patch.out.slice(0, MAX_PATCH) : patch.out, untracked, truncated };
}

export async function commitAll(cwd: string, message: string): Promise<{ ok: boolean; out: string }> {
  const msg = message.trim().slice(0, 5000);
  if (!msg) return { ok: false, out: "Commit message is empty." };
  const add = await git(["add", "-A"], cwd);
  if (!add.ok) return { ok: false, out: add.err };
  const c = await git(["commit", "-m", msg], cwd);
  return { ok: c.ok, out: (c.out + c.err).trim() };
}

export async function push(cwd: string): Promise<{ ok: boolean; out: string }> {
  const branch = await currentBranch(cwd);
  if (!branch || branch === "HEAD") return { ok: false, out: "Not on a branch." };
  if (/^(main|master)$/.test(branch)) return { ok: false, out: `Refusing to push straight to ${branch}. Work on a branch and open a pull request.` };
  const r = await git(["push", "-u", "origin", branch], cwd, { timeout: 120_000 });
  return { ok: r.ok, out: (r.out + r.err).trim() };
}

export async function openPullRequest(cwd: string, title: string): Promise<{ ok: boolean; out: string }> {
  const gh = resolveCommand("gh");
  if (!gh) return { ok: false, out: "GitHub CLI (gh) is not installed. Push the branch and open the PR on github.com." };
  return new Promise((resolve) => {
    execFile(gh, ["pr", "create", "--fill", "--title", title.slice(0, 200)], { cwd, timeout: 120_000, windowsHide: true }, (error, stdout, stderr) => {
      resolve({ ok: !error, out: (String(stdout) + String(stderr)).trim() });
    });
  });
}

export async function createWorktree(root: string, threadId: string, title: string): Promise<{ ok: boolean; path?: string; branch?: string; error?: string }> {
  ensureDir(paths.worktrees());
  const branch = `vesyra/${slug(title, 32)}-${threadId.slice(0, 5).toLowerCase().replace(/[^a-z0-9]/g, "x")}`;
  const path = join(paths.worktrees(), threadId.replace(/[^A-Za-z0-9_-]/g, "_"));
  if (existsSync(path)) return { ok: true, path, branch };
  const r = await git(["worktree", "add", "-b", branch, path, "HEAD"], root);
  if (!r.ok) return { ok: false, error: r.err.trim() || "git worktree add failed" };
  return { ok: true, path, branch };
}

export async function removeWorktree(root: string, path: string): Promise<void> {
  await git(["worktree", "remove", "--force", path], root);
}

export async function trackedFiles(root: string): Promise<string[]> {
  const r = await git(["ls-files", "-z"], root, { maxBuffer: 64 * 1024 * 1024 });
  return r.ok ? r.out.split("\0").filter(Boolean) : [];
}
