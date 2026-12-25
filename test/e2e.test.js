import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { connect } from "node:net";
import WebSocket from "ws";

process.env.VESYRA_HOME = mkdtempSync(join(tmpdir(), "vesyra-e2e-"));
process.env.VESYRA_DEMO = "1";

const { startServer } = await import("../dist/server/server.js");
const { defaultConfig } = await import("../dist/config.js");
const { AuditLog } = await import("../dist/security/audit.js");

let srv;
let base;
let origin;
const repo = mkdtempSync(join(tmpdir(), "vesyra-repo-"));

function client(cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { Origin: origin, Cookie: cookie } });
    const events = [];
    const waiters = [];
    let seq = 0;
    const pending = new Map();
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.t === "result") {
        const p = pending.get(m.ref);
        pending.delete(m.ref);
        m.ok ? p.resolve(m.data) : p.reject(new Error(m.error));
        return;
      }
      events.push(m);
      for (const w of [...waiters]) if (w.pred(m)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(m); }
    });
    ws.on("unexpected-response", (_req, res) => reject(new Error(`ws ${res.statusCode}`)));
    ws.on("error", reject);
    const api = {
      ws, events,
      req: (t, p = {}) => new Promise((res, rej) => { const ref = "r" + ++seq; pending.set(ref, { resolve: res, reject: rej }); ws.send(JSON.stringify({ t, ref, ...p })); }),
      wait: (pred, ms = 8000) => {
        const hit = events.find(pred);
        if (hit) { events.splice(events.indexOf(hit), 1); return Promise.resolve(hit); }
        return new Promise((res, rej) => {
          const w = { pred, resolve: (m) => { clearTimeout(timer); events.splice(events.indexOf(m), 1); res(m); } };
          const timer = setTimeout(() => rej(new Error("timeout waiting for event")), ms);
          waiters.push(w);
        });
      },
      close: () => ws.close(),
    };
    api.wait((m) => m.t === "hello").then(() => resolve(api), reject);
  });
}

async function pair(scope = "full") {
  const { code } = srv.createPairing(scope, "test");
  const r = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ code, name: `test-${scope}` }) });
  assert.equal(r.status, 200);
  return r.headers.get("set-cookie").split(";")[0];
}

before(async () => {
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  execFileSync("git", ["config", "user.email", "t@example.com"], { cwd: repo });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: repo });
  writeFileSync(join(repo, "package.json"), '{ "name": "demo" }\n');
  execFileSync("git", ["add", "."], { cwd: repo });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });
  const cfg = defaultConfig();
  cfg.port = 0;
  srv = await startServer(cfg);
  base = `http://127.0.0.1:${srv.port}`;
  origin = base;
});

after(async () => { await srv.close(); });

test("security headers and host checks", async () => {
  const r = await fetch(`${base}/`);
  assert.equal(r.status, 200);
  const csp = r.headers.get("content-security-policy");
  assert.match(csp, /script-src 'self'/);
  assert.match(csp, /frame-ancestors 'none'/);
  assert.equal(r.headers.get("x-content-type-options"), "nosniff");
  const { request } = await import("node:http");
  const status = await new Promise((res, rej) => {
    const r = request({ host: "127.0.0.1", port: srv.port, path: "/api/health", headers: { Host: "evil.example.com" } }, (resp) => { resp.resume(); res(resp.statusCode); });
    r.on("error", rej);
    r.end();
  });
  assert.equal(status, 421, "DNS-rebinding host is rejected");
  const traversal = await fetch(`${base}/..%2F..%2Fpackage.json`);
  assert.notEqual(await traversal.text(), '{ "name": "demo" }\n');
});

test("pairing: codes are single use, cross-origin blocked, brute force throttled", async () => {
  const { code } = srv.createPairing("full", "x");
  const ok = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ code }) });
  assert.equal(ok.status, 200);
  const cookie = ok.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  const again = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ code }) });
  assert.equal(again.status, 401, "code cannot be reused");
  const xo = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "https://evil.example.com" }, body: JSON.stringify({ code: "X" }) });
  assert.equal(xo.status, 403, "cross-origin POST rejected");
});

test("websocket rejects missing auth and foreign origins", async () => {
  await assert.rejects(client(""), /401/);
  const cookie = await pairDirect();
  await assert.rejects(new Promise((res, rej) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { Origin: "http://localhost:9999", Cookie: cookie } });
    ws.on("open", res);
    ws.on("unexpected-response", (_q, r) => rej(new Error(`ws ${r.statusCode}`)));
    ws.on("error", rej);
  }), /403/);
});

// Pairing helper that bypasses the IP lockout from the previous test by using the server object.
async function pairDirect(scope = "full") {
  const { code } = srv.createPairing(scope, "t");
  const r = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin, "X-Forwarded-For": "ignored" }, body: JSON.stringify({ code }) });
  if (r.status !== 200) throw new Error("pair failed " + r.status + " " + (await r.text()));
  return r.headers.get("set-cookie").split(";")[0];
}

test("full flow: thread, approval from a second device, hard block, metering, audit", async () => {
  const desk = await client(await pairDirect("full"));
  const phone = await client(await pairDirect("approve"));

  const t = await desk.req("thread.create", { cwd: repo, provider: "demo", mode: "ask" });
  assert.equal(t.isGit, true);

  // Approve-only device cannot send messages.
  await assert.rejects(phone.req("thread.send", { threadId: t.id, text: "hi" }), /limited to approvals/);

  await desk.req("thread.send", { threadId: t.id, text: "please run the test suite" });
  const ap = await phone.wait((m) => m.t === "approval.new");
  assert.equal(ap.approval.summary, "npm test");
  await phone.req("approval.resolve", { id: ap.approval.id, decision: "allow" });
  const turn = await desk.wait((m) => m.t === "thread.event" && m.event.kind === "turn", 10000);
  assert.ok(turn.event.usage.input > 0);
  assert.ok(turn.event.costUsd > 0);

  // Hard block never reaches a human.
  await desk.req("thread.send", { threadId: t.id, text: "wipe everything" });
  const blocked = await desk.wait((m) => m.t === "thread.event" && m.event.kind === "tool" && m.event.status === "denied", 10000);
  assert.match(blocked.event.decision.reason, /Blocked/);
  await desk.wait((m) => m.t === "thread.event" && m.event.kind === "turn", 10000);
  assert.equal(phone.events.filter((m) => m.t === "approval.new").length, 0, "no approval prompt for hard-blocked actions");

  // Secrets read needs approval; deny it and confirm the secret never shows up.
  await desk.req("thread.send", { threadId: t.id, text: "show me the secret env" });
  const ap2 = await phone.wait((m) => m.t === "approval.new");
  await phone.req("approval.resolve", { id: ap2.approval.id, decision: "deny" });
  await desk.wait((m) => m.t === "thread.event" && m.event.kind === "turn", 10000);
  const hist = await desk.req("thread.history", { threadId: t.id });
  assert.ok(!JSON.stringify(hist).includes("sk-ant-demo"), "denied secret never stored");

  const usage = await desk.req("usage.summary", { days: 1 });
  assert.equal(usage.total.turns, 3);

  // Slash commands: memory pins and project notes.
  await desk.req("thread.send", { threadId: t.id, text: "/remember We use pnpm, never npm." });
  const mem = await desk.req("memory.list", { threadId: t.id });
  assert.equal(mem.facts.length, 1);
  assert.match(mem.rendered, /pnpm/);

  desk.close();
  phone.close();
  const v = AuditLog.verify(join(process.env.VESYRA_HOME, "audit.jsonl"));
  assert.ok(v.ok && v.count > 5, JSON.stringify(v));
});

test("plan mode: identical question on identical code is served from cache at zero tokens", async () => {
  const desk = await client(await pairDirect("full"));
  const t = await desk.req("thread.create", { cwd: repo, provider: "demo", mode: "plan" });
  await desk.req("thread.send", { threadId: t.id, text: "Explain the package layout" });
  const first = await desk.wait((m) => m.t === "thread.event" && m.event.kind === "turn", 10000);
  assert.ok(first.event.usage.input > 0);
  await desk.req("thread.send", { threadId: t.id, text: "Explain the package layout" });
  const cached = await desk.wait((m) => m.t === "thread.event" && m.event.kind === "assistant" && m.event.cached, 10000);
  assert.ok(cached);
  const second = await desk.wait((m) => m.t === "thread.event" && m.event.kind === "turn", 10000);
  assert.equal(second.event.usage.input, 0);
  assert.ok(second.event.savedCache > 0);

  // Changing any file invalidates the cache.
  writeFileSync(join(repo, "NOTES.md"), "new file\n");
  await desk.req("thread.send", { threadId: t.id, text: "Explain the package layout" });
  const third = await desk.wait((m) => m.t === "thread.event" && m.event.kind === "turn", 10000);
  assert.ok(third.event.usage.input > 0, "repo changed, so the agent runs again");
  desk.close();
});

test("full access mode is refused unless enabled on the computer", async () => {
  const desk = await client(await pairDirect("full"));
  await assert.rejects(desk.req("thread.create", { cwd: repo, provider: "demo", mode: "full" }), /Full access is turned off/);
  await assert.rejects(desk.req("settings.update", { settings: { slim: "nonsense" } }), /Bad slim/);
  const s = await desk.req("settings.update", { settings: { allowFullAccess: true, slim: "aggressive" } });
  assert.equal(s.allowFullAccess, false, "browser can't flip allowFullAccess");
  assert.equal(s.slim, "aggressive");
  desk.close();
});

test("revoking a device closes its socket", async () => {
  const desk = await client(await pairDirect("full"));
  const phoneCookie = await pairDirect("approve");
  const phone = await client(phoneCookie);
  const list = await desk.req("devices.list");
  const target = list.filter((d) => d.scope === "approve").at(-1);
  const closed = new Promise((res) => phone.ws.on("close", (code) => res(code)));
  await desk.req("devices.revoke", { id: target.id });
  assert.equal(await closed, 4001);
  await assert.rejects(client(phoneCookie), /401/);
  desk.close();
});

test("brute force: repeated bad codes lock the caller out, even with a valid code", async () => {
  let blocked = false;
  for (let i = 0; i < 8; i++) {
    const r = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify({ code: "WRONGCODE" + i }) });
    const j = await r.json();
    if (/Too many/.test(j.error || "")) blocked = true;
  }
  assert.ok(blocked, "repeated failures lock out the IP");
  await assert.rejects(pairDirect("full"), /Too many/);
});

test("malformed requests are refused and never stop the server", async () => {
  const { host, port } = new URL(base);
  const raw = (target, ...headers) => new Promise((resolve) => {
    let out = "";
    const s = connect(Number(port), "127.0.0.1", () => s.write([`GET ${target} HTTP/1.1`, `Host: ${host}`, ...headers, "", ""].join("\r\n")));
    s.on("data", (d) => { out += d; s.end(); });
    s.on("error", () => {});
    s.on("close", () => resolve(out.split("\r\n")[0]));
  });
  const upgrade = ["Connection: Upgrade", "Upgrade: websocket", "Sec-WebSocket-Version: 13", "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=="];
  assert.match(await raw("//", "Connection: close"), / 400 /);
  assert.match(await raw("//", ...upgrade), / 403 /);
  assert.match(await raw("/ws", ...upgrade, `Origin: ${origin}`, `Cookie: vesyra_${port}=%E0%A4%A`), / 401 /);
  assert.equal((await fetch(`${base}/api/health`)).status, 200);
});
