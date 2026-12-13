import { spawnAgent } from "./spawn.js";

const cache = new Map<string, { at: number; version?: string }>();

/** Run `<cmd> --version` with a short timeout. Cached for 10 minutes. */
export function probeVersion(path: string, args: string[] = ["--version"]): Promise<string | undefined> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < 600_000) return Promise.resolve(hit.version);
  return new Promise((resolve) => {
    let out = "";
    let done = false;
    const finish = (v?: string) => {
      if (done) return;
      done = true;
      cache.set(path, { at: Date.now(), version: v });
      resolve(v);
    };
    try {
      const child = spawnAgent(path, args, { cwd: process.cwd() });
      child.stdin?.end();
      child.stdout?.on("data", (d) => (out += String(d)));
      child.on("error", () => finish(undefined));
      child.on("close", () => finish(out.trim().split("\n")[0]?.slice(0, 80) || undefined));
      setTimeout(() => { try { child.kill(); } catch { /* ignore */ } finish(undefined); }, 8000).unref();
    } catch {
      finish(undefined);
    }
  });
}
