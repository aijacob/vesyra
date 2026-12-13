#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import QRCode from "qrcode";
import { loadConfig, paths, isLoopback, type Config } from "./config.js";
import { startServer, VERSION } from "./server/server.js";
import { AuditLog } from "./security/audit.js";
import { Ledger, type Totals } from "./tokens/ledger.js";
import { ProviderRegistry } from "./providers/registry.js";
import { readJson, formatNumber } from "./util.js";
import type { Device } from "./security/auth.js";

const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith("-") ? argv[0] : "start";
const flags = new Map<string, string | true>();
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (!a.startsWith("--")) continue;
  const [k, v] = a.slice(2).split("=", 2);
  if (v !== undefined) flags.set(k!, v);
  else if (argv[i + 1] && !argv[i + 1]!.startsWith("-")) flags.set(k!, argv[++i]!);
  else flags.set(k!, true);
}

const c = {
  dim: (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s),
  bold: (s: string) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s),
  lime: (s: string) => (process.stdout.isTTY ? `\x1b[38;5;155m${s}\x1b[0m` : s),
  red: (s: string) => (process.stdout.isTTY ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s: string) => (process.stdout.isTTY ? `\x1b[33m${s}\x1b[0m` : s),
};

function help(): void {
  console.log(`${c.bold("VESYRA")} ${VERSION}  Virtual Execution, Security & Yield Routing Assistant

${c.bold("Usage")}
  vesyra [start] [--port 4317] [--lan] [--tls] [--open]   start the server
  vesyra pair [--scope full|approve|read]                 new pairing code (+ QR)
  vesyra devices                                          list paired devices
  vesyra revoke <id> | --all                              revoke device access
  vesyra usage [--days 7]                                 token and cost report
  vesyra doctor                                           check setup and security
  vesyra audit [verify|tail]                              tamper-evident audit log
  vesyra config                                           show config file path

${c.bold("Start flags")}
  --lan        listen on your network so your phone can connect (pair first)
  --tls        serve HTTPS with a self-signed cert (recommended with --lan)
  --open       open the browser
  --demo       add an offline demo agent (spends no tokens)

Docs: https://github.com/aijacob/vesyra`);
}

async function admin(path: string, body: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  const srv = readJson<{ port: number; tls: boolean } | null>(paths.server(), null);
  if (!srv || !existsSync(paths.admin())) throw new Error("VESYRA is not running. Start it with `vesyra`.");
  const secret = readFileSync(paths.admin(), "utf8").trim();
  const prev = process.env.NODE_TLS_REJECT_UNAUTHORIZED;
  // Talking to our own self-signed loopback server only.
  if (srv.tls) process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
  try {
    const r = await fetch(`${srv.tls ? "https" : "http"}://127.0.0.1:${srv.port}${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Vesyra-Admin": secret },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    const j = (await r.json()) as Record<string, unknown>;
    if (!r.ok) throw new Error(String(j.error ?? r.status));
    return j;
  } catch (e) {
    if ((e as Error).message.includes("fetch failed")) throw new Error("VESYRA is not running. Start it with `vesyra`.");
    throw e;
  } finally {
    if (srv.tls) {
      if (prev === undefined) delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      else process.env.NODE_TLS_REJECT_UNAUTHORIZED = prev;
    }
  }
}

async function printQr(text: string): Promise<void> {
  console.log(await QRCode.toString(text, { type: "terminal", small: true }));
}

function openBrowser(url: string): void {
  const [bin, args] = process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : process.platform === "darwin" ? ["open", [url]] : ["xdg-open", [url]];
  try { spawn(bin!, args as string[], { stdio: "ignore", detached: true, windowsHide: true }).unref(); } catch { /* ignore */ }
}

async function start(): Promise<void> {
  const cfg = loadConfig();
  if (flags.has("port")) cfg.port = Number(flags.get("port"));
  if (flags.has("host")) cfg.host = String(flags.get("host"));
  if (flags.has("lan")) cfg.host = "0.0.0.0";
  if (flags.has("tls")) cfg.tls.enabled = true;
  if (flags.has("demo")) process.env.VESYRA_DEMO = "1";

  const srv = await startServer(cfg);
  const owner = srv.createPairing("full", "this computer");
  const local = srv.pairUrl(owner.code, false);

  console.log("");
  console.log(`  ${c.lime("VESYRA")} ${c.dim(VERSION)} is running`);
  console.log("");
  console.log(`  ${c.bold("Open on this computer")}  ${local}`);
  if (srv.urls.lan.length) {
    console.log(`  ${c.bold("On your network")}        ${srv.urls.lan.join("  ")}`);
    if (!cfg.tls.enabled) console.log(`  ${c.yellow("!")} LAN traffic is unencrypted. Use --tls, or Tailscale (see README).`);
    const phone = srv.createPairing("full", "phone");
    console.log("");
    console.log(`  Scan to pair your phone ${c.dim(`(code ${phone.code}, expires in ${cfg.security.pairingCodeTtlMinutes} min)`)}`);
    await printQr(srv.pairUrl(phone.code, true));
  } else {
    console.log(`  ${c.dim("Phone access: restart with --lan --tls, or use Tailscale. Run `vesyra pair` for more codes.")}`);
  }
  console.log(`  ${c.dim(`Pairing link is single-use and expires in ${cfg.security.pairingCodeTtlMinutes} minutes. Ctrl+C to stop.`)}`);
  console.log("");
  if (flags.has("open")) openBrowser(local);

  const stop = async () => {
    console.log(c.dim("\n  stopping..."));
    await srv.close();
    process.exit(0);
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

async function pair(): Promise<void> {
  const scope = String(flags.get("scope") ?? "full");
  const r = await admin("/api/admin/pair", { scope, label: flags.get("label") ?? "device" });
  console.log(`\n  Code ${c.bold(String(r.code))} ${c.dim(`(${scope}, single use)`)}`);
  console.log(`  This computer: ${r.local}`);
  const lan = r.lan as string[];
  if (lan.length) {
    console.log(`  Phone:         ${lan[0]}\n`);
    await printQr(lan[0]!);
  } else console.log(c.dim("  Server is loopback-only. Start with --lan --tls for phone access."));
}

function devices(): void {
  const list = readJson<Device[]>(paths.devices(), []);
  if (!list.length) return console.log("No paired devices.");
  for (const d of list) {
    console.log(`${c.bold(d.id)}  ${d.name.padEnd(24)} ${d.scope.padEnd(8)} last seen ${new Date(d.lastSeenAt).toLocaleString()}`);
  }
}

async function revoke(): Promise<void> {
  const body = flags.has("all") ? { all: true } : { id: argv[1] };
  if (!flags.has("all") && !argv[1]) throw new Error("Usage: vesyra revoke <device-id> | --all");
  const r = await admin("/api/admin/revoke", body);
  console.log(r.revoked !== undefined ? `Revoked ${r.revoked} devices.` : r.ok ? "Revoked." : "No such device.");
}

function row(label: string, t: Totals): string {
  const tok = t.input + t.cacheRead + t.cacheWrite;
  return `${label.padEnd(12)} ${formatNumber(tok).padStart(8)} in  ${formatNumber(t.output).padStart(7)} out  ${formatNumber(t.cacheRead).padStart(8)} cached  $${t.costUsd.toFixed(4).padStart(9)}  saved ${formatNumber(t.savedSlim + t.savedCache).padStart(7)}`;
}

function usage(): void {
  const cfg = loadConfig();
  const days = Number(flags.get("days") ?? 7);
  const s = new Ledger(paths.usage(), () => cfg).summary(days);
  console.log(c.bold(`\nLast ${days} days`));
  for (const [day, t] of Object.entries(s.byDay).sort()) console.log(row(day, t));
  console.log(c.dim("-".repeat(86)));
  for (const [p, t] of Object.entries(s.byProvider)) console.log(row(p, t));
  console.log(c.bold(row("total", s.total)));
  const fresh = s.total.input + s.total.cacheWrite;
  const all = fresh + s.total.cacheRead;
  if (all) console.log(c.dim(`\nCache reads covered ${Math.round((s.total.cacheRead / all) * 100)}% of input. Slimmer and response cache saved ${formatNumber(s.total.savedSlim + s.total.savedCache)} tokens.`));
}

async function doctor(): Promise<void> {
  let cfg: Config;
  try {
    cfg = loadConfig();
    console.log(`${c.lime("ok")}   config ${paths.config()}`);
  } catch (e) {
    console.log(`${c.red("fail")} ${(e as Error).message}`);
    process.exitCode = 1;
    return;
  }
  const major = Number(process.versions.node.split(".")[0]);
  console.log(`${major >= 20 ? c.lime("ok") : c.red("fail")}   node ${process.versions.node}${major >= 20 ? "" : " (need 20+)"}`);
  for (const p of await new ProviderRegistry(() => cfg).list(true)) {
    console.log(`${p.available ? c.lime("ok") : c.yellow("--")}   ${p.name.padEnd(12)} ${p.available ? `${p.version ?? ""} ${c.dim(p.path ?? "")}` : c.dim(p.note ?? "not found")}`);
  }
  if (!isLoopback(cfg.host) && !cfg.tls.enabled) console.log(`${c.yellow("warn")} host is ${cfg.host} without TLS: tokens cross your network in clear text.`);
  if (cfg.security.allowFullAccess) console.log(`${c.yellow("warn")} security.allowFullAccess is on: agents can be given unrestricted mode.`);
  if (!cfg.security.redactSecrets) console.log(`${c.yellow("warn")} secret redaction is off.`);
  if (process.platform !== "win32" && existsSync(paths.devices())) {
    const mode = statSync(paths.devices()).mode & 0o777;
    console.log(`${mode & 0o077 ? c.yellow("warn") : c.lime("ok")}   device store permissions ${mode.toString(8)}${mode & 0o077 ? " (should be 600)" : ""}`);
  }
  const v = AuditLog.verify(paths.audit());
  console.log(`${v.ok ? c.lime("ok") : c.red("fail")}   audit log ${v.count} entries${v.ok ? ", chain intact" : `, broken at line ${v.brokenAt}: ${v.reason}`}`);
}

function audit(): void {
  const sub = argv[1] ?? "verify";
  if (sub === "verify") {
    const v = AuditLog.verify(paths.audit());
    console.log(v.ok ? `${c.lime("intact")} ${v.count} entries` : `${c.red("BROKEN")} at line ${v.brokenAt}: ${v.reason}`);
    if (!v.ok) process.exitCode = 2;
    return;
  }
  for (const e of new AuditLog(paths.audit()).tail(Number(flags.get("n") ?? 30))) {
    console.log(`${c.dim(e.ts)} ${e.event.padEnd(18)} ${e.actor.padEnd(28)} ${JSON.stringify(e.data).slice(0, 120)}`);
  }
}

async function main(): Promise<void> {
  if (flags.has("version") || cmd === "version") return console.log(VERSION);
  if (flags.has("help") || cmd === "help") return help();
  switch (cmd) {
    case "start": return start();
    case "pair": return pair();
    case "devices": return devices();
    case "revoke": return revoke();
    case "usage": return usage();
    case "doctor": return doctor();
    case "audit": return audit();
    case "config": return console.log(paths.config());
    default:
      help();
      process.exitCode = 1;
  }
}

main().catch((e: Error) => {
  console.error(c.red("error:"), e.message);
  process.exit(1);
});
