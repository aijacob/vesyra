import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import WebSocket from "ws";

process.env.VESYRA_HOME = mkdtempSync(join(tmpdir(), "vesyra-rl-"));
process.env.VESYRA_DEMO = "1";

const { classifyTask, route, defaultRouting, validateRouting, isLimitError, nextFallback } = await import("../dist/core/router.js");
const { LocalProvider, defaultLocal, pickModel } = await import("../dist/providers/local.js");

// ---------------------------------------------------------------- mock OpenAI-compatible server

const calls = [];
let mock;
let mockUrl;
function sse(res, chunks) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
}
before(async () => {
  mock = createServer((req, res) => {
    if (req.url === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ data: [{ id: "llama3.1:8b" }, { id: "nomic-embed-text" }, { id: "qwen3-coder:30b" }] }));
    }
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const j = JSON.parse(body);
      calls.push(j);
      const last = j.messages.at(-1);
      const firstUser = j.messages.find((m) => m.role === "user")?.content || "";
      if (last.role === "user") {
        const tool = /edit/.test(firstUser)
          ? { name: "edit_file", arguments: JSON.stringify({ path: "hello.txt", old_string: "hello", new_string: "goodbye" }) }
          : /wipe/.test(firstUser)
            ? { name: "run_command", arguments: JSON.stringify({ command: "rm -rf /" }) }
            : { name: "read_file", arguments: JSON.stringify({ path: "package.json" }) };
        // Arguments arrive split across chunks, like real servers do.
        const half = Math.floor(tool.arguments.length / 2);
        return sse(res, [
          { choices: [{ delta: { tool_calls: [{ index: 0, id: "call_1", function: { name: tool.name, arguments: tool.arguments.slice(0, half) } }] } }] },
          { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: tool.arguments.slice(half) } }] } }] },
          { choices: [{ delta: {}, finish_reason: "tool_calls" }], usage: { prompt_tokens: 900, completion_tokens: 20 } },
        ]);
      }
      return sse(res, [
        { choices: [{ delta: { content: "<think>internal</think>Done: " } }] },
        { choices: [{ delta: { content: "the package is named demo." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1100, completion_tokens: 12, prompt_tokens_details: { cached_tokens: 800 } } },
      ]);
    });
  });
  await new Promise((r) => mock.listen(0, "127.0.0.1", r));
  mockUrl = `http://127.0.0.1:${mock.address().port}/v1`;
});
after(() => mock.close());

// ---------------------------------------------------------------- router (pure)

test("classifier recognises task types without spending tokens", () => {
  assert.deepEqual(classifyTask("What does useEffect cleanup do?"), ["question"]);
  assert.ok(classifyTask("Fix the login bug, it throws TypeError: cannot read 'id'").includes("debug"));
  assert.ok(classifyTask("Add a dark mode toggle to settings").includes("edit"));
  assert.ok(classifyTask("Review this PR for security issues").includes("review"));
  assert.ok(classifyTask("How should we design the sync architecture?").includes("plan"));
  assert.ok(classifyTask("x ".repeat(9000)).includes("long"));
});

const ctx = (over = {}) => ({
  text: "What does this function return?", tokens: 30, mode: "ask", firstMessage: true, budgetUsed: null, contextFill: 0,
  current: { provider: "claude", model: "default", effort: "default" }, available: new Set(["claude", "codex", "local"]), ...over,
});

test("router: rules, availability, stickiness and signals", () => {
  const cfg = { ...defaultRouting(), enabled: true };
  assert.equal(route({ ...cfg, enabled: false }, ctx()), null, "off means off");
  assert.equal(route(cfg, ctx()).use.provider, "local", "basic question goes to the free local model");
  assert.equal(route(cfg, ctx({ available: new Set(["claude", "codex"]) })).use.model, "haiku", "no local model: falls to the light cloud model");
  assert.equal(route(cfg, ctx({ text: "Refactor the auth module to use JWT", tokens: 40 })).use.model, "default");
  assert.equal(route(cfg, ctx({ firstMessage: false })), null, "per-thread stickiness: later messages keep the agent");
  assert.equal(route(cfg, ctx({ firstMessage: false, budgetUsed: 0.85 })).use.provider, "codex", "budget signal still fires");
  assert.equal(route(cfg, ctx({ firstMessage: false, budgetUsed: 0.97 })).use.provider, "local");
  assert.equal(route({ ...cfg, stickiness: "message" }, ctx({ firstMessage: false })).use.provider, "local");
  assert.equal(route({ ...cfg, stickiness: "signal" }, ctx()), null, "signal-only ignores task type");
  const d = route(cfg, ctx({ current: { provider: "local", model: "default", effort: "default" } }));
  assert.equal(d.changed, false, "already on the right agent");
});

test("router: custom rules with keywords, modes, token bounds", () => {
  const cfg = {
    ...defaultRouting(), enabled: true, stickiness: "message",
    rules: [
      { id: "css", name: "CSS to codex", enabled: true, when: { keywords: "\\b(css|tailwind)\\b", modes: ["auto-edit"] }, use: { provider: "codex", model: "gpt-5.5" } },
      { id: "big", name: "Big pastes", enabled: true, when: { minTokens: 5000 }, use: { provider: "claude", model: "fable" } },
      { id: "off", name: "Disabled", enabled: false, when: {}, use: { provider: "local" } },
    ],
  };
  assert.equal(route(cfg, ctx({ text: "tweak the tailwind config", mode: "auto-edit" })).use.provider, "codex");
  assert.equal(route(cfg, ctx({ text: "tweak the tailwind config", mode: "ask" })), null);
  assert.equal(route(cfg, ctx({ tokens: 8000 })).use.model, "fable");
  assert.deepEqual(validateRouting(cfg), []);
  assert.ok(validateRouting({ ...cfg, rules: [{ id: "Bad Id", name: "", when: { kinds: ["nope"], keywords: "(" }, use: {} }] }).length >= 4);
});

test("limit detection and fallback order", () => {
  const cfg = defaultRouting();
  assert.ok(isLimitError(cfg, "API Error: 429 Too Many Requests"));
  assert.ok(isLimitError(cfg, "You've hit your usage limit. Resets at 5pm"));
  assert.ok(!isLimitError(cfg, "SyntaxError: unexpected token"));
  assert.equal(nextFallback(cfg, "claude", new Set(["claude", "codex", "local"]), new Set(["claude"])), "codex");
  assert.equal(nextFallback(cfg, "codex", new Set(["claude", "codex", "local"]), new Set(["claude", "codex"])), "local");
  assert.equal(nextFallback(cfg, "local", new Set(["local"]), new Set(["local"])), null);
});

test("local model picker prefers the strongest coder and skips embeddings", () => {
  assert.equal(pickModel(["llama3.1:8b", "qwen3-coder:30b", "qwen3-coder:480b"]), "qwen3-coder:480b");
  assert.equal(pickModel(["mistral", "gpt-oss:20b"]), "gpt-oss:20b");
});

// ---------------------------------------------------------------- local agent loop

function runLocal(prompt, cwd, allow = true) {
  return new Promise((resolve) => {
    const events = [];
    const p = new LocalProvider(() => ({ ...defaultLocal(), baseUrl: mockUrl }));
    const s = p.start({ threadId: "t1", cwd, mode: "ask" }, {
      onEvent: (e) => { events.push(e); if (e.type === "turn-end") resolve(events); },
      requestApproval: async (r) => { events.push({ type: "approval", ...r }); return allow ? { allow: true } : { allow: false, message: "nope" }; },
    });
    s.send(prompt);
  });
}

test("local agent: streams tool calls, executes through approvals, reports $0 usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vesyra-local-"));
  writeFileSync(join(dir, "package.json"), '{ "name": "demo" }\n');
  const before = calls.length;
  const ev = await runLocal("What is this package called?", dir);
  const appr = ev.find((e) => e.type === "approval");
  assert.equal(appr.tool, "Read");
  assert.equal(appr.input.file_path, "package.json");
  const result = ev.find((e) => e.type === "tool-result");
  assert.match(result.output, /"name": "demo"/);
  const text = ev.filter((e) => e.type === "text").map((e) => e.text).join("");
  assert.equal(text, "Done: the package is named demo.", "think tags stripped");
  const end = ev.at(-1);
  assert.equal(end.ok, true);
  assert.equal(end.costUsdTurn, 0);
  const usage = ev.filter((e) => e.type === "usage");
  assert.equal(usage.length, 2);
  assert.equal(usage[1].usage.cacheRead, 800);
  assert.equal(calls[before].model, "qwen3-coder:30b", "auto-picked the strongest installed model");
  assert.ok(calls[before].tools.some((t) => t.function.name === "edit_file"));
  assert.equal(calls[before + 1].messages.at(-1).role, "tool", "tool output fed back to the model");
});

test("local agent: edits files, and denials are reported back to the model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vesyra-local-"));
  writeFileSync(join(dir, "hello.txt"), "hello world\n");
  await runLocal("please edit the greeting", dir);
  assert.equal(readFileSync(join(dir, "hello.txt"), "utf8"), "goodbye world\n");

  writeFileSync(join(dir, "hello.txt"), "hello world\n");
  const n = calls.length;
  const ev = await runLocal("please edit the greeting", dir, false);
  assert.equal(readFileSync(join(dir, "hello.txt"), "utf8"), "hello world\n", "denied edit not applied");
  assert.match(ev.find((e) => e.type === "tool-result").output, /Denied/);
  assert.match(calls[n + 1].messages.at(-1).content, /Do not retry/);
});

// ---------------------------------------------------------------- end to end through the server

test("server: auto-switch routes to the local agent and falls back on rate limits", async () => {
  const { startServer } = await import("../dist/server/server.js");
  const { defaultConfig } = await import("../dist/config.js");
  const repo = mkdtempSync(join(tmpdir(), "vesyra-rl-repo-"));
  execFileSync("git", ["init", "-q"], { cwd: repo });
  writeFileSync(join(repo, "package.json"), '{ "name": "demo" }\n');
  const cfg = defaultConfig();
  cfg.port = 0;
  cfg.providers.local.baseUrl = mockUrl;
  cfg.providers.claude.command = "definitely-not-installed-claude";
  cfg.providers.codex.command = "definitely-not-installed-codex";
  cfg.providers.acp = [];
  const srv = await startServer(cfg);
  const base = `http://127.0.0.1:${srv.port}`;
  const { code } = srv.createPairing("full", "t");
  const pr = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ code }) });
  const cookie = pr.headers.get("set-cookie").split(";")[0];
  const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { Origin: base, Cookie: cookie } });
  const events = [];
  const pending = new Map();
  let seq = 0;
  ws.on("message", (d) => {
    const m = JSON.parse(String(d));
    if (m.t === "result") { const p = pending.get(m.ref); pending.delete(m.ref); m.ok ? p.res(m.data) : p.rej(new Error(m.error)); } else events.push(m);
  });
  await new Promise((r) => ws.on("open", r));
  const req = (t, p = {}) => new Promise((res, rej) => { const ref = "r" + ++seq; pending.set(ref, { res, rej }); ws.send(JSON.stringify({ t, ref, ...p })); });
  const waitFor = async (pred, ms = 10000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) { const i = events.findIndex(pred); if (i >= 0) return events.splice(i, 1)[0]; await new Promise((r) => setTimeout(r, 25)); }
    throw new Error("timeout");
  };

  const routing = { ...defaultRouting(), enabled: true, stickiness: "message", fallbackOrder: ["demo", "local"],
    rules: [{ id: "q-local", name: "Questions to local", enabled: true, when: { kinds: ["question"] }, use: { provider: "local" } }] };
  const s = await req("settings.update", { settings: { routing } });
  assert.equal(s.routing.enabled, true);
  await assert.rejects(req("settings.update", { settings: { routing: { ...routing, stickiness: "sometimes" } } }), /stickiness/);

  const preview = await req("routing.preview", { text: "What is in package.json?" });
  assert.equal(preview.decision.use.provider, "local");
  const local = await req("local.status", { force: true });
  assert.equal(local.ok, true);

  const t = await req("thread.create", { cwd: repo, provider: "demo", mode: "ask" });
  await req("thread.send", { threadId: t.id, text: "What is the package called?" });
  const switched = await waitFor((m) => m.t === "thread.event" && m.event.kind === "notice" && /Auto-switched/.test(m.event.text));
  assert.match(switched.event.text, /demo → local/);
  const turn = await waitFor((m) => m.t === "thread.event" && m.event.kind === "turn");
  assert.equal(turn.event.provider, "local");
  assert.equal(turn.event.costUsd, 0);

  // Pin the thread, then hit a rate limit on demo: fallback must still be off for pinned threads.
  await req("thread.update", { threadId: t.id, provider: "demo", autoRoute: false });
  await req("thread.send", { threadId: t.id, text: "trigger ratelimit please, then fix it" });
  await waitFor((m) => m.t === "thread.event" && m.event.kind === "turn");
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!events.some((m) => m.t === "thread.event" && /hit a limit/.test(m.event.text || "")), "pinned thread does not fall back");

  // Unpin: the same failure now retries on the next agent with a handoff.
  await req("thread.update", { threadId: t.id, autoRoute: true });
  await req("thread.send", { threadId: t.id, text: "trigger ratelimit please, then fix it" });
  await waitFor((m) => m.t === "thread.event" && m.event.kind === "notice" && /demo hit a limit\. Retrying on local/.test(m.event.text));
  const handoff = await waitFor((m) => m.t === "thread.event" && m.event.kind === "notice" && /compact handoff/.test(m.event.text));
  assert.ok(handoff);
  const retryTurn = await waitFor((m) => m.t === "thread.event" && m.event.kind === "turn" && m.event.provider === "local");
  assert.equal(retryTurn.event.ok, true);
  const hist = await req("thread.history", { threadId: t.id });
  assert.equal(hist.events.filter((e) => e.kind === "user" && /ratelimit/.test(e.text)).length, 2, "retry does not duplicate the user message");

  ws.close();
  await srv.close();
});

test("browser model: a paired browser hosts the model, streams replies, and only its owner can answer", async () => {
  const { startServer } = await import("../dist/server/server.js");
  const { defaultConfig } = await import("../dist/config.js");
  const dir = mkdtempSync(join(tmpdir(), "vesyra-br-"));
  const cfg = defaultConfig();
  cfg.port = 0;
  cfg.providers.claude.command = "nope-claude";
  cfg.providers.codex.command = "nope-codex";
  cfg.providers.local.enabled = false;
  cfg.providers.acp = [];
  const srv = await startServer(cfg);
  const base = `http://127.0.0.1:${srv.port}`;

  const page = await fetch(base + "/");
  assert.match(page.headers.get("content-security-policy"), /'wasm-unsafe-eval'/);
  assert.match(page.headers.get("content-security-policy"), /huggingface\.co/);
  const vendor = await fetch(base + "/vendor/web-llm.js", { method: "HEAD" });
  assert.equal(vendor.status, 200, "engine bundle is served from node_modules");

  async function connect() {
    const { code } = srv.createPairing("full", "t");
    const pr = await fetch(`${base}/api/pair`, { method: "POST", headers: { "Content-Type": "application/json", Origin: base }, body: JSON.stringify({ code }) });
    const cookie = pr.headers.get("set-cookie").split(";")[0];
    const ws = new WebSocket(`${base.replace("http", "ws")}/ws`, { headers: { Origin: base, Cookie: cookie } });
    const events = [];
    const pending = new Map();
    let seq = 0;
    ws.on("message", (d) => {
      const m = JSON.parse(String(d));
      if (m.t === "result") { const p = pending.get(m.ref); pending.delete(m.ref); m.ok ? p.res(m.data) : p.rej(new Error(m.error)); } else events.push(m);
    });
    await new Promise((r) => ws.on("open", r));
    return {
      ws, events,
      raw: (m) => ws.send(JSON.stringify(m)),
      req: (t, p = {}) => new Promise((res, rej) => { const ref = "r" + ++seq; pending.set(ref, { res, rej }); ws.send(JSON.stringify({ t, ref, ...p })); }),
      waitFor: async (pred, ms = 8000) => {
        const t0 = Date.now();
        while (Date.now() - t0 < ms) { const i = events.findIndex(pred); if (i >= 0) return events.splice(i, 1)[0]; await new Promise((r) => setTimeout(r, 20)); }
        throw new Error("timeout");
      },
    };
  }

  const desk = await connect();
  const phone = await connect();
  let providers = await desk.req("providers.list");
  assert.equal(providers.find((p) => p.id === "browser").available, false, "no host yet");

  await phone.req("engine.ready", { model: "Qwen3.5-4B-q4f16_1-MLC", contextTokens: 4096 });
  await desk.waitFor((m) => m.t === "providers" && m.providers.find((p) => p.id === "browser").available);

  const t = await desk.req("thread.create", { cwd: dir, provider: "browser", mode: "ask" });
  await desk.req("thread.send", { threadId: t.id, text: "Explain what a closure is in one line" });
  const job = await phone.waitFor((m) => m.t === "engine.run");
  assert.equal(job.messages[0].role, "system");
  assert.equal(job.messages.at(-1).content, "Explain what a closure is in one line");

  // A different socket can't hijack the job.
  desk.raw({ t: "engine.delta", jobId: job.jobId, text: "HIJACK" });
  phone.raw({ t: "engine.delta", jobId: job.jobId, text: "A closure is a function " });
  phone.raw({ t: "engine.delta", jobId: job.jobId, text: "that remembers its scope." });
  phone.raw({ t: "engine.done", jobId: job.jobId, usage: { prompt_tokens: 120, completion_tokens: 11 } });
  const turn = await desk.waitFor((m) => m.t === "thread.event" && m.event.kind === "turn");
  assert.equal(turn.event.ok, true);
  assert.equal(turn.event.costUsd, 0);
  assert.equal(turn.event.usage.input, 120);
  const hist = await desk.req("thread.history", { threadId: t.id });
  const answer = hist.events.find((e) => e.kind === "assistant");
  assert.equal(answer.text, "A closure is a function that remembers its scope.");
  assert.ok(!JSON.stringify(hist).includes("HIJACK"));

  // Second turn carries history; host disconnects mid-job and the turn fails cleanly.
  await desk.req("thread.send", { threadId: t.id, text: "And in Python?" });
  const job2 = await phone.waitFor((m) => m.t === "engine.run");
  assert.ok(job2.messages.some((m) => m.role === "assistant" && /remembers its scope/.test(m.content)), "history is sent");
  phone.ws.close();
  const failed = await desk.waitFor((m) => m.t === "thread.event" && m.event.kind === "turn");
  assert.equal(failed.event.ok, false);
  providers = await desk.req("providers.list");
  assert.equal(providers.find((p) => p.id === "browser").available, false);

  desk.ws.close();
  await srv.close();
});
