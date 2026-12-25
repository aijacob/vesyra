import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";

process.env.VESYRA_HOME = mkdtempSync(join(tmpdir(), "vesyra-acct-"));

const { startServer } = await import("../dist/server/server.js");
const { defaultConfig, paths } = await import("../dist/config.js");
const acc = await import("../dist/security/accounts.js");

let srv, base, origin;
const PW = "correct horse battery staple";

before(async () => {
  const cfg = defaultConfig();
  cfg.port = 0;
  cfg.security.maxFailedLoginsPerUser = 4;
  srv = await startServer(cfg);
  base = `http://127.0.0.1:${srv.port}`;
  origin = base;
});
after(async () => { await srv.close(); });

const post = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", Origin: origin }, body: JSON.stringify(body) });
const cookieOf = (r) => r.headers.get("set-cookie")?.split(";")[0];

function client(cookie) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { Origin: origin, Cookie: cookie } });
    let seq = 0;
    const pending = new Map();
    let hello;
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.t === "hello" && !hello) { hello = m; resolve(api); }
      if (m.t !== "result") return;
      const p = pending.get(m.ref);
      pending.delete(m.ref);
      m.ok ? p.resolve(m.data) : p.reject(new Error(m.error));
    });
    ws.on("unexpected-response", (_q, res) => reject(new Error(`ws ${res.statusCode}`)));
    ws.on("error", reject);
    const api = {
      get hello() { return hello; },
      req: (t, p = {}) => new Promise((res, rej) => { const ref = "r" + ++seq; pending.set(ref, { resolve: res, reject: rej }); ws.send(JSON.stringify({ t, ref, ...p })); }),
      closed: () => new Promise((res) => ws.on("close", (code) => res(code))),
      close: () => ws.close(),
    };
  });
}

test("password hashing and RFC 6238 TOTP vectors", async () => {
  const h = await acc.hashPassword("hunter2 is not enough");
  assert.match(h, /^scrypt\$15\$8\$1\$/);
  assert.equal(await acc.verifyPassword("hunter2 is not enough", h), true);
  assert.equal(await acc.verifyPassword("hunter2 is not enougH", h), false);
  // RFC 6238 appendix B, SHA-1 seed "12345678901234567890" (last 6 of the 8-digit values).
  const secret = acc.base32Encode(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(acc.totpAt(secret, Math.floor(59 / 30)), "287082");
  assert.equal(acc.totpAt(secret, Math.floor(1111111109 / 30)), "081804");
  assert.equal(acc.totpAt(secret, Math.floor(2000000000 / 30)), "279037");
  assert.equal(acc.checkTotp(secret, "287082", 59_000), 1);
  assert.equal(acc.checkTotp(secret, "000000", 59_000), -1);
});

test("status, owner signup with the setup code, then no second owner", async () => {
  let st = await (await fetch(`${base}/api/auth/status`)).json();
  assert.equal(st.hasOwner, false);
  assert.equal(st.minLength, 12);
  assert.ok(srv.setupCode);

  const bad = await post("/api/auth/signup", { code: "WRONGWRONG12", username: "athul", password: PW });
  assert.equal(bad.status, 401);
  const weak = await post("/api/auth/signup", { code: srv.setupCode, username: "athul", password: "short" });
  assert.equal(weak.status, 400);
  const userInPw = await post("/api/auth/signup", { code: srv.setupCode, username: "athul", password: "athul-likes-long-passwords" });
  assert.equal(userInPw.status, 400);
  const badName = await post("/api/auth/signup", { code: srv.setupCode, username: "A!", password: PW });
  assert.equal(badName.status, 400);

  const code = srv.setupCode;
  const ok = await post("/api/auth/signup", { code, username: "Athul", displayName: "Athul", password: PW });
  assert.equal(ok.status, 200);
  const j = await ok.json();
  assert.equal(j.user.username, "athul");
  assert.equal(j.user.role, "owner");
  assert.equal(j.device.scope, "full");
  assert.equal(j.manager, true);
  const set = ok.headers.get("set-cookie");
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  assert.equal(srv.setupCode, null);

  const again = await post("/api/auth/signup", { code, username: "mallory", password: PW });
  assert.equal(again.status, 401);
  st = await (await fetch(`${base}/api/auth/status`)).json();
  assert.equal(st.hasOwner, true);

  const me = await (await fetch(`${base}/api/me`, { headers: { Cookie: cookieOf(ok) } })).json();
  assert.equal(me.user.username, "athul");

  const file = readFileSync(paths.users(), "utf8");
  assert.ok(!file.includes(PW), "password never stored in clear");
  assert.ok(!file.includes(code), "setup code never stored");
  if (process.platform !== "win32") assert.equal(statSync(paths.users()).mode & 0o777, 0o600);
});

test("login: generic errors, success, cross-origin blocked", async () => {
  const wrongPw = await post("/api/auth/login", { username: "athul", password: "nope nope nope nope" });
  const noUser = await post("/api/auth/login", { username: "ghost", password: "nope nope nope nope" });
  assert.equal(wrongPw.status, 401);
  assert.equal(noUser.status, 401);
  assert.equal((await wrongPw.json()).error, (await noUser.json()).error);

  const xo = await fetch(`${base}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json", Origin: "http://evil.example" }, body: JSON.stringify({ username: "athul", password: PW }) });
  assert.equal(xo.status, 403);

  const ok = await post("/api/auth/login", { username: "ATHUL ", password: PW });
  assert.equal(ok.status, 200);
  const c = await client(cookieOf(ok));
  assert.equal(c.hello.user.role, "owner");
  assert.equal(c.hello.manager, true);
  c.close();
});

test("invites, roles, scopes and people management", async () => {
  const owner = await client(cookieOf(await post("/api/auth/login", { username: "athul", password: PW })));

  const inv = await owner.req("people.invite", { role: "member", label: "Sara" });
  assert.match(inv.code, /^[0-9A-Z]{12}$/);
  assert.match(inv.url, /#invite=/);
  const listed = await owner.req("people.list");
  assert.equal(listed.invites.length, 1);
  assert.ok(!JSON.stringify(listed).includes(inv.code), "invite code is not listed back");

  const sara = await post("/api/auth/signup", { code: inv.code, username: "sara", displayName: "Sara", password: "a different long passphrase" });
  assert.equal(sara.status, 200);
  assert.equal((await sara.json()).user.role, "member");
  const reuse = await post("/api/auth/signup", { code: inv.code, username: "sara2", password: "a different long passphrase" });
  assert.equal(reuse.status, 401, "invite is single use");

  const member = await client(cookieOf(sara));
  assert.equal(member.hello.manager, false);
  await assert.rejects(member.req("people.list"), /owner or an admin/);
  await assert.rejects(member.req("audit.tail"), /owner or an admin/);
  const devs = await member.req("devices.list");
  assert.ok(devs.every((d) => d.account === "sara"), "members only see their own devices");

  // Approver invite: their session is limited to approvals.
  const ainv = await owner.req("people.invite", { role: "approver" });
  const appr = await post("/api/auth/signup", { code: ainv.code, username: "phone-only", password: "another long passphrase here" });
  const aj = await appr.json();
  assert.equal(aj.device.scope, "approve");
  const approver = await client(cookieOf(appr));
  await assert.rejects(approver.req("thread.create", { cwd: "/tmp" }), /limited to approvals/);
  // An approver can't pair a device with more access than they have.
  const pairing = await approver.req("devices.pair", { scope: "full" }).catch((e) => e);
  assert.ok(pairing instanceof Error, "approvers can't pair (write scope needed)");

  // Only the owner can make admins; role changes reach live sessions.
  const all = await owner.req("people.list");
  const saraId = all.users.find((u) => u.username === "sara").id;
  await member.req("engine.ready", { model: "Qwen3.5-4B-q4f16_1-MLC", contextTokens: 4096 });
  assert.equal((await owner.req("engine.hosts")).length, 1);
  const early = await member.req("devices.pair", { scope: "full" });
  await owner.req("people.role", { id: saraId, role: "viewer" });
  // Someone who may only watch can't answer for the model: the host sees prompts and writes the replies.
  assert.equal((await owner.req("engine.hosts")).length, 0, "a new viewer stops hosting the browser model");
  await assert.rejects(member.req("engine.ready", { model: "Qwen3.5-4B-q4f16_1-MLC", contextTokens: 4096 }), /limited|only view/);
  await assert.rejects(approver.req("engine.ready", { model: "Qwen3.5-4B-q4f16_1-MLC", contextTokens: 4096 }), /limited|only view/);
  assert.equal((await post("/api/pair", { code: early.code, name: "old code" })).status, 401, "a code made with the old role is gone");
  const devsAfter = await owner.req("devices.list");
  assert.ok(devsAfter.filter((d) => d.account === "sara").every((d) => d.scope === "read"));
  await assert.rejects(owner.req("people.role", { id: all.users.find((u) => u.role === "owner").id, role: "member" }), /own role|owner/);

  // Removing someone signs their sessions out immediately.
  const closed = member.closed();
  await owner.req("people.remove", { id: saraId });
  assert.equal(await closed, 4001);
  const gone = await post("/api/auth/login", { username: "sara", password: "a different long passphrase" });
  assert.equal(gone.status, 401);
  approver.close();
  owner.close();
});

test("two-step sign-in: setup, required code, replay refused, recovery code single use", async () => {
  const owner = await client(cookieOf(await post("/api/auth/login", { username: "athul", password: PW })));
  const begin = await owner.req("account.totp.begin");
  assert.match(begin.secret, /^[A-Z2-7]{32}$/);
  assert.match(begin.qr, /^data:image\/svg\+xml;base64,/);
  await assert.rejects(owner.req("account.totp.enable", { code: "000000" }), /didn't match/);
  const t = Math.floor(Date.now() / 30_000);
  const { recovery } = await owner.req("account.totp.enable", { code: acc.totpAt(begin.secret, t) });
  assert.equal(recovery.length, 8);
  owner.close();

  const need = await post("/api/auth/login", { username: "athul", password: PW });
  assert.equal(need.status, 401);
  assert.equal((await need.json()).needTotp, true);
  assert.equal(cookieOf(need), undefined, "no session before the second factor");

  // The code used to turn it on can't be replayed; the next step's code works.
  const replay = await post("/api/auth/login", { username: "athul", password: PW, totp: acc.totpAt(begin.secret, t) });
  assert.equal(replay.status, 401);
  const fresh = await post("/api/auth/login", { username: "athul", password: PW, totp: acc.totpAt(begin.secret, t + 1) });
  assert.equal(fresh.status, 200);

  const rc = await post("/api/auth/login", { username: "athul", password: PW, totp: recovery[0] });
  assert.equal(rc.status, 200);
  const rc2 = await post("/api/auth/login", { username: "athul", password: PW, totp: recovery[0] });
  assert.equal(rc2.status, 401, "recovery codes work once");

  const c = await client(cookieOf(rc));
  await assert.rejects(c.req("account.totp.disable", { password: "wrong password!!" }), /wrong/);
  await c.req("account.totp.disable", { password: PW });
  c.close();
  const plain = await post("/api/auth/login", { username: "athul", password: PW });
  assert.equal(plain.status, 200);
});

test("password change signs out other sessions; prefs sync round-trips", async () => {
  const a = await client(cookieOf(await post("/api/auth/login", { username: "athul", password: PW })));
  const b = await client(cookieOf(await post("/api/auth/login", { username: "athul", password: PW })));
  await a.req("account.prefs", { prefs: { skin: "note", updatedAt: 123 } });
  const got = await b.req("account.get");
  assert.equal(got.prefs.skin, "note");
  await assert.rejects(a.req("account.password", { current: "wrong wrong wrong", next: "new long passphrase 2026" }), /current password/);
  const bClosed = b.closed();
  const r = await a.req("account.password", { current: PW, next: "new long passphrase 2026" });
  assert.ok(r.signedOut >= 1);
  assert.equal(await bClosed, 4001);
  a.close();
  assert.equal((await post("/api/auth/login", { username: "athul", password: "new long passphrase 2026" })).status, 200);
});

test("terminal reset code, and per-user lockout", async () => {
  const secret = readFileSync(paths.admin(), "utf8").trim();
  const adm = (path, body) => fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", "X-Vesyra-Admin": secret }, body: JSON.stringify(body) });
  const r = await (await adm("/api/admin/reset", { username: "athul" })).json();
  assert.match(r.code, /^[0-9A-Z]{12}$/);
  assert.equal((await post("/api/auth/reset", { username: "athul", code: "BADBADBADBAD", password: "reset passphrase works" })).status, 401);
  assert.equal((await post("/api/auth/reset", { username: "athul", code: r.code, password: "reset passphrase works" })).status, 200);
  assert.equal((await post("/api/auth/reset", { username: "athul", code: r.code, password: "reset passphrase twice" })).status, 401, "reset codes work once");

  const inv = await (await adm("/api/admin/invite", { role: "viewer" })).json();
  assert.equal(inv.role, "viewer");
  const users = await (await adm("/api/admin/users", {})).json();
  assert.ok(users.users.some((u) => u.username === "athul"));

  // maxFailedLoginsPerUser = 4 in this test config.
  for (let i = 0; i < 4; i++) await post("/api/auth/login", { username: "athul", password: `wrong guess number ${i}` });
  const locked = await post("/api/auth/login", { username: "athul", password: "reset passphrase works" });
  assert.equal(locked.status, 429, "correct password is refused while locked");
});
