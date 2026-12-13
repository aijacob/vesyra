// VESYRA web client. Vanilla JS, no build step, no third-party code.
// Everything renders through h() with textContent; the only innerHTML is the
// markdown renderer, which escapes all input before adding its own tags.

const $ = (sel, root = document) => root.querySelector(sel);

// Theme-aware wordmark (currentColor + accent variable), loaded once from our own origin.
let WORDMARK = "";
fetch("wordmark.svg").then((r) => r.text()).then((t) => {
  if (!t.trimStart().startsWith("<svg")) return;
  WORDMARK = t;
  document.querySelectorAll(".wordmark").forEach((el) => { el.innerHTML = t; });
}).catch(() => {});
function wordmarkEl(cls = "") {
  const el = document.createElement("span");
  el.className = `wordmark ${cls}`.trim();
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", "VESYRA");
  if (WORDMARK) el.innerHTML = WORDMARK; else el.textContent = "VESYRA";
  return el;
}

// DOM append/replaceChildren turn null into the text "null"; drop empty slots instead.
for (const name of ["append", "replaceChildren", "prepend"]) {
  const orig = Element.prototype[name];
  Element.prototype[name] = function (...kids) {
    return orig.apply(this, kids.flat(Infinity).filter((k) => k !== null && k !== undefined && k !== false));
  };
}

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k === "text") el.textContent = v;
    else if (k.startsWith("on") && typeof v === "function") el.addEventListener(k.slice(2), v);
    else if (k === "style" && typeof v === "object") Object.assign(el.style, v);
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, String(v));
  }
  for (const kid of kids.flat(Infinity)) {
    if (kid === null || kid === undefined || kid === false) continue;
    el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const fmt = {
  n(v) {
    v = Number(v) || 0;
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e4) return (v / 1e3).toFixed(1) + "k";
    return Math.round(v).toLocaleString();
  },
  usd(v) {
    v = Number(v) || 0;
    if (v === 0) return "$0";
    return v < 0.01 ? "$" + v.toFixed(4) : "$" + v.toFixed(2);
  },
  pct(v) { return Math.round((Number(v) || 0) * 100) + "%"; },
  ago(ts) {
    const s = Math.round((Date.now() - ts) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return Math.round(s / 60) + "m ago";
    if (s < 86400) return Math.round(s / 3600) + "h ago";
    return Math.round(s / 86400) + "d ago";
  },
  ms(v) { return v < 1000 ? v + "ms" : (v / 1000).toFixed(1) + "s"; },
};

function toast(msg, ms = 2800) {
  const t = h("div", { class: "toast", role: "status", text: msg });
  document.body.append(t);
  setTimeout(() => t.remove(), ms);
}

// ------------------------------------------------------------------ markdown

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function inline(s) {
  let out = esc(s);
  out = out.replace(/`([^`\n]+)`/g, (_, c) => `<code>${c}</code>`);
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<em>$2</em>");
  out = out.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text, url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${text}</a>`);
  return out;
}

function markdown(src) {
  src = String(src);
  let html = "";
  // Fenced code blocks; an unclosed fence (mid-stream) runs to the end.
  const re = /```[^\n]*\n([\s\S]*?)(?:\n?```|$)/g;
  let last = 0;
  let m;
  while ((m = re.exec(src))) {
    html += blocks(src.slice(last, m.index));
    html += `<pre><code>${esc(m[1])}</code></pre>`;
    last = re.lastIndex;
    if (m[0].length === 0) re.lastIndex++;
  }
  html += blocks(src.slice(last));
  return html;
}

function blocks(text) {
  const lines = text.split("\n");
  let html = "";
  let list = null;
  let para = [];
  const flushPara = () => {
    if (para.length) html += `<p>${para.map(inline).join("<br>")}</p>`;
    para = [];
  };
  const flushList = () => {
    if (list) html += `<${list.tag}>${list.items.map((i) => `<li>${inline(i)}</li>`).join("")}</${list.tag}>`;
    list = null;
  };
  for (const line of lines) {
    const hm = line.match(/^(#{1,4})\s+(.*)$/);
    const ul = line.match(/^\s*[-*]\s+(.*)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.*)$/);
    if (hm) { flushPara(); flushList(); html += `<h${hm[1].length + 1}>${inline(hm[2])}</h${hm[1].length + 1}>`; }
    else if (ul || ol) {
      flushPara();
      const tag = ul ? "ul" : "ol";
      if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
      list.items.push((ul || ol)[1]);
    } else if (!line.trim()) { flushPara(); flushList(); }
    else { flushList(); para.push(line); }
  }
  flushPara();
  flushList();
  return html;
}

// ------------------------------------------------------------------ state

const S = {
  device: null,
  providers: [],
  threads: new Map(),
  approvals: new Map(),
  today: null,
  settings: {},
  home: "",
  recentDirs: [],
  current: null,
  events: new Map(),
  live: new Map(), // threadId -> {id, text}
  liveUsage: new Map(),
  pairCode: null,
  version: "",
};

// ------------------------------------------------------------------ preferences (per device)

const WIDGETS = {
  today: "Today's spend",
  thread: "This thread",
  cache: "Prompt cache reuse",
  context: "Context window",
  saved: "Tokens saved",
  live: "Live turn",
  trend: "7-day trend",
  agents: "Agents",
  savings: "Savings controls",
};
const DEFAULT_PREFS = {
  theme: "system", accent: "lime", density: "comfortable", font: "m", width: "normal",
  sidebar: true, meter: true, meterSide: "right",
  widgets: Object.keys(WIDGETS).map((id) => ({ id, on: id !== "agents" })),
  topbar: { mode: true, agent: true, auto: true, diff: true },
  transcript: { tools: "collapsed", turnStats: true, timestamps: false, infoNotices: true },
  browserModel: { model: "", autoload: false },
};
function loadPrefs() {
  let p = {};
  try { p = JSON.parse(localStorage.getItem("vesyra.prefs") || "{}"); } catch { /* private mode */ }
  const merged = { ...DEFAULT_PREFS, ...p, topbar: { ...DEFAULT_PREFS.topbar, ...(p.topbar || {}) }, transcript: { ...DEFAULT_PREFS.transcript, ...(p.transcript || {}) }, browserModel: { ...DEFAULT_PREFS.browserModel, ...(p.browserModel || {}) } };
  // Keep widget order from prefs, add any new widgets at the end.
  const known = (Array.isArray(p.widgets) ? p.widgets : []).filter((w) => WIDGETS[w.id]);
  for (const id of Object.keys(WIDGETS)) if (!known.some((w) => w.id === id)) known.push({ id, on: DEFAULT_PREFS.widgets.find((w) => w.id === id).on });
  merged.widgets = known;
  return merged;
}
let P = loadPrefs();
function savePrefs() {
  try { localStorage.setItem("vesyra.prefs", JSON.stringify(P)); } catch { /* private mode */ }
  applyPrefs();
}
function applyPrefs() {
  const r = document.documentElement;
  if (P.theme === "system") delete r.dataset.theme; else r.dataset.theme = P.theme;
  r.dataset.accent = P.accent;
  r.dataset.density = P.density;
  r.dataset.font = P.font;
  r.dataset.width = P.width;
  const shell = document.querySelector(".shell");
  if (shell) {
    shell.classList.toggle("no-side", !P.sidebar);
    shell.classList.toggle("no-meter", !P.meter);
    shell.classList.toggle("meter-left", P.meterSide === "left");
  }
}
applyPrefs();

const full = () => S.device?.scope === "full";
const canApprove = () => S.device && S.device.scope !== "read";

// ------------------------------------------------------------------ socket

let ws = null;
let wsRetry = 0;
let refSeq = 0;
const pending = new Map();

function connect() {
  ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  ws.addEventListener("open", () => {
    wsRetry = 0;
    setConn(null);
  });
  ws.addEventListener("message", (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onServer(m);
  });
  ws.addEventListener("close", async (e) => {
    for (const p of pending.values()) p.reject(new Error("Disconnected"));
    pending.clear();
    if (e.code === 4001) return showPair("This device was signed out.");
    const me = await fetch("/api/me", { cache: "no-store" }).catch(() => null);
    if (me && me.status === 401) return showPair();
    setConn("Reconnecting...");
    setTimeout(connect, Math.min(10000, 500 * 2 ** wsRetry++));
  });
}

function req(t, payload = {}) {
  return new Promise((resolve, reject) => {
    if (!ws || ws.readyState !== 1) return reject(new Error("Not connected"));
    const ref = "r" + ++refSeq;
    pending.set(ref, { resolve, reject });
    ws.send(JSON.stringify({ t, ref, ...payload }));
    setTimeout(() => {
      if (pending.has(ref)) {
        pending.delete(ref);
        reject(new Error("Timed out"));
      }
    }, 120000);
  });
}

async function act(t, payload, okMsg) {
  try {
    const r = await req(t, payload);
    if (okMsg) toast(okMsg);
    return r;
  } catch (e) {
    toast(e.message || "Failed");
    throw e;
  }
}

let connEl = null;
function setConn(msg) {
  connEl?.remove();
  connEl = msg ? h("div", { class: "conn chip amber", text: msg }) : null;
  if (connEl) document.body.append(connEl);
}

function onServer(m) {
  switch (m.t) {
    case "hello":
      S.device = m.device;
      S.providers = m.providers;
      S.threads = new Map(m.threads.map((t) => [t.id, t]));
      S.approvals = new Map(m.approvals.map((a) => [a.id, a]));
      S.today = m.today;
      S.settings = m.settings;
      S.home = m.home;
      S.recentDirs = m.recentDirs;
      S.version = m.version;
      if (!S.current || !S.threads.has(S.current)) S.current = pickInitialThread();
      renderShell();
      if (S.current) openThread(S.current);
      Engine.announce();
      loadTrend();
      if (P.browserModel.autoload && P.browserModel.model && Engine.state === "idle" && Engine.supported()) void Engine.load(P.browserModel.model).catch(() => {});
      break;
    case "result": {
      const p = pending.get(m.ref);
      if (!p) return;
      pending.delete(m.ref);
      m.ok ? p.resolve(m.data) : p.reject(new Error(m.error));
      break;
    }
    case "error":
      toast(m.message);
      break;
    case "thread.meta":
      S.threads.set(m.thread.id, m.thread);
      renderSide();
      if (m.thread.id === S.current) { renderTop(); renderMeter(); renderComposerState(); }
      break;
    case "thread.removed":
      S.threads.delete(m.threadId);
      if (S.current === m.threadId) { S.current = pickInitialThread(); renderMain(); }
      renderSide();
      break;
    case "thread.event": {
      const list = S.events.get(m.threadId);
      if (list) {
        const i = list.findIndex((e) => e.id === m.event.id);
        if (i >= 0) list[i] = m.event; else list.push(m.event);
      }
      if (m.event.kind === "turn") S.liveUsage.delete(m.threadId);
      if (m.threadId === S.current) upsertEvent(m.event);
      break;
    }
    case "thread.delta": {
      const cur = S.live.get(m.threadId);
      const next = cur && cur.id === m.id ? { id: m.id, text: cur.text + m.text } : { id: m.id, text: m.text };
      S.live.set(m.threadId, next);
      if (m.threadId === S.current) renderStreaming();
      break;
    }
    case "thread.delta.reset":
      S.live.delete(m.threadId);
      if (m.threadId === S.current) renderStreaming();
      break;
    case "thread.liveUsage":
      S.liveUsage.set(m.threadId, { usage: m.usage, estimated: m.estimated });
      if (m.threadId === S.current) renderMeter();
      break;
    case "approval.new":
      S.approvals.set(m.approval.id, m.approval);
      renderApprovals();
      renderSide();
      notifyApproval(m.approval);
      break;
    case "approval.done":
      S.approvals.delete(m.id);
      renderApprovals();
      renderSide();
      break;
    case "usage":
      S.today = m.today;
      loadTrend();
      renderMeter();
      renderSide();
      break;
    case "providers":
      S.providers = m.providers;
      renderTop();
      renderMeter();
      break;
    case "engine.run":
      void Engine.run(m);
      break;
    case "engine.abort":
      Engine.abort(m.jobId);
      break;
    case "settings":
      S.settings = m.settings;
      if (m.providers) S.providers = m.providers;
      renderMeter();
      renderTop();
      break;
  }
}

function pickInitialThread() {
  const saved = sessionStorageGet("vesyra.thread");
  if (saved && S.threads.has(saved)) return saved;
  const first = [...S.threads.values()].filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt)[0];
  return first ? first.id : null;
}

function sessionStorageGet(k) { try { return sessionStorage.getItem(k); } catch { return null; } }
function sessionStorageSet(k, v) { try { sessionStorage.setItem(k, v); } catch { /* private mode */ } }

// ------------------------------------------------------------------ pairing

function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  if (/Windows/.test(ua)) return "Windows PC";
  if (/Mac OS X/.test(ua)) return "Mac";
  if (/Linux/.test(ua)) return "Linux";
  return "Browser";
}

function showPair(message) {
  ws = null;
  const app = $("#app");
  app.className = "";
  const code = h("input", { class: "code-input", maxlength: 14, autocomplete: "one-time-code", inputmode: "text", "aria-label": "Pairing code", value: S.pairCode || "", placeholder: "XXXXXXXXXX" });
  const name = h("input", { value: deviceName(), maxlength: 48, "aria-label": "Device name" });
  const err = h("div", { class: "err", role: "alert" }, message || "");
  const btn = h("button", { class: "btn primary", type: "submit", text: "Pair this device" });
  const form = h("form", { class: "pair-card", onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true;
    err.textContent = "";
    try {
      const r = await fetch("/api/pair", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code: code.value, name: name.value }) });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error || "Pairing failed");
      S.pairCode = null;
      app.replaceChildren(h("div", { class: "boot-mark" }));
      app.className = "boot";
      connect();
    } catch (e2) {
      err.textContent = e2.message;
      btn.disabled = false;
    }
  } },
    h("div", { class: "brand" }, wordmarkEl("lg")),
    h("p", { class: "tagline", text: "Virtual Execution, Security & Yield Routing Assistant" }),
    h("h1", { text: "Pair this device" }),
    h("p", { text: "Enter the code printed by `vesyra` in your terminal, or scan its QR code. Codes are single-use and expire in minutes." }),
    h("label", { class: "field" }, h("span", { text: "Code" }), code),
    h("label", { class: "field" }, h("span", { text: "Name this device" }), name),
    err,
    btn,
    h("p", { class: "caption", text: "Lost the code? Run `vesyra pair` on the computer running VESYRA." }),
  );
  app.replaceChildren(h("main", { class: "pair" }, form));
  if (S.pairCode) form.requestSubmit();
  else code.focus();
}

// ------------------------------------------------------------------ shell

let els = {};

function renderShell() {
  const app = $("#app");
  app.className = "";
  els = {};
  els.side = h("aside", { class: "side", "aria-label": "Threads" });
  els.main = h("main", { class: "main" });
  els.meter = h("aside", { class: "meter", "aria-label": "Token meter" });
  app.replaceChildren(h("div", { class: "shell" }, els.side, els.main, els.meter));
  applyPrefs();
  renderSide();
  renderMain();
  renderMeter();
}

function closeDrawers() {
  els.side?.classList.remove("open");
  els.meter?.classList.remove("sheet");
  document.querySelectorAll(".scrim").forEach((s) => s.remove());
}
function openDrawer(el, cls) {
  closeDrawers();
  el.classList.add(cls);
  document.body.append(h("div", { class: "scrim", onclick: closeDrawers }));
}

function renderSide() {
  if (!els.side) return;
  const threads = [...S.threads.values()].filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const waitingIn = new Set([...S.approvals.values()].map((a) => a.threadId));
  els.side.replaceChildren(
    h("div", { class: "side-head" },
      h("div", { class: "brand" }, wordmarkEl()),
      h("button", { class: "btn ghost sm mobile-only", onclick: closeDrawers, "aria-label": "Close" }, "Close"),
    ),
    h("div", { class: "side-actions" },
      full() ? h("button", { class: "btn primary", onclick: newThreadDialog }, "New thread") : h("div", { class: "chip amber", text: S.device?.scope === "approve" ? "Approve-only device" : "View-only device" }),
    ),
    h("nav", { class: "thread-list" },
      threads.length ? threads.map((t) => {
        const status = waitingIn.has(t.id) ? "waiting" : t.status;
        return h("button", {
          class: "thread-item", "aria-current": t.id === S.current ? "true" : "false",
          onclick: () => { openThread(t.id); closeDrawers(); },
        },
          h("span", { class: `dot ${status}`, title: status }),
          h("span", { class: "t-title", text: t.title }),
          h("span", { class: "t-cost", text: t.totals.costUsd ? fmt.usd(t.totals.costUsd) : fmt.n(t.totals.input + t.totals.output + t.totals.cacheRead) }),
          h("span", { class: "t-sub", text: `${providerName(t.provider)} · ${modeLabel(t.mode)}${status === "waiting" ? " · needs you" : status === "running" ? " · working" : ""}` }),
        );
      }) : h("p", { class: "caption", style: { padding: "8px" }, text: "No threads yet." }),
    ),
    h("div", { class: "side-foot" },
      h("span", {}, S.today ? `Today ${fmt.usd(S.today.costUsd)}` : ""),
      h("button", { class: "btn ghost sm", onclick: settingsDialog }, "Settings"),
    ),
  );
}

function providerName(id) {
  return S.providers.find((p) => p.id === id)?.name || id;
}
function modeLabel(m) {
  return { plan: "Plan", ask: "Ask", "auto-edit": "Auto-edit", full: "Full access" }[m] || m;
}

function renderMain() {
  els.main.replaceChildren();
  els.top = h("header", { class: "topbar" });
  els.approvals = h("div", { class: "approvals", "aria-live": "polite" });
  els.feed = h("div", { class: "feed" });
  els.feedInner = h("div", { class: "feed-inner" });
  els.feed.append(els.feedInner);
  els.composer = h("footer", { class: "composer" });
  els.main.append(els.top, els.approvals, els.feed, els.composer);
  renderTop();
  renderApprovals();
  renderComposer();
  if (!S.current) renderEmpty();
}

function renderEmpty() {
  const avail = S.providers.filter((p) => p.available);
  els.feedInner.replaceChildren(h("div", { class: "empty" },
    wordmarkEl("lg"),
    h("h2", { text: "Run every agent from one place, for fewer tokens." }),
    h("p", { text: avail.length ? `Found ${avail.map((p) => p.name).join(", ")}. Start a thread in any folder. Every message is slimmed before it is sent, every token is metered, and risky actions wait for your approval here or on your phone.` : "No agents found on this computer yet. Install Claude Code or Codex, sign in, then start a thread." }),
    full() ? h("button", { class: "btn primary", onclick: newThreadDialog }, "New thread") : null,
  ));
}

function renderTop() {
  if (!els.top) return;
  const t = S.threads.get(S.current);
  const menu = h("button", { class: "btn ghost icon mobile-only", "aria-label": "Threads", onclick: () => openDrawer(els.side, "open") }, "☰");
  const meterBtn = h("button", { class: "btn ghost sm meter-toggle", onclick: () => openDrawer(els.meter, "sheet") }, "Meter");
  const layoutBtns = h("span", { class: "row desktop-only" },
    !P.sidebar ? h("button", { class: "btn ghost sm", title: "Show threads", onclick: () => { P.sidebar = true; savePrefs(); } }, "Threads") : null,
    !P.meter ? h("button", { class: "btn ghost sm", title: "Show meter", onclick: () => { P.meter = true; savePrefs(); } }, "Meter") : null);
  if (!t) {
    els.top.replaceChildren(menu, h("div", { class: "title", text: "VESYRA" }), layoutBtns, meterBtn);
    return;
  }
  const disabled = !full();
  const routingOn = S.settings.routing?.enabled;
  const autoOn = routingOn && t.autoRoute !== false;
  const autoBtn = routingOn && P.topbar.auto ? h("button", {
    class: `chip tb-auto ${autoOn ? "signal" : ""}`, disabled, style: { border: 0, cursor: disabled ? "default" : "pointer" },
    title: autoOn ? "Auto-switch picks the agent per message. Click to pin this thread to its current agent." : "This thread is pinned. Click to let auto-switch pick the agent.",
    onclick: () => act("thread.update", { threadId: t.id, autoRoute: !autoOn }, autoOn ? "Pinned to the current agent" : "Auto-switch on for this thread"),
  }, autoOn ? "Auto" : "Pinned") : null;
  const modes = [["plan", "Plan", "Read-only. Answers are cached against the exact repo state."], ["ask", "Ask", "Risky actions wait for approval."], ["auto-edit", "Auto-edit", "Edits inside the workspace are allowed; commands still ask."], ["full", "Full", "No prompts except hard blocks."]];
  const seg = P.topbar.mode ? h("div", { class: "seg tb-seg", role: "group", "aria-label": "Permission mode" },
    modes.filter(([v]) => v !== "full" || S.settings.allowFullAccess).map(([v, label, tip]) => h("button", {
      "aria-pressed": t.mode === v ? "true" : "false", title: tip, disabled,
      onclick: () => act("thread.update", { threadId: t.id, mode: v }),
    }, label))) : null;
  const prov = S.providers.find((p) => p.id === t.provider);
  const pill = P.topbar.agent ? h("button", { class: "agent-pill tb-pill", disabled, title: "Agent, model and effort", onclick: () => agentDialog(t) },
    h("span", { class: `dot ${prov?.available ? "running" : "error"}` }),
    h("span", { text: `${providerName(t.provider)}${t.model !== "default" ? " · " + t.model : ""}${t.effort !== "default" ? " · " + t.effort : ""}` })) : null;
  els.top.replaceChildren(
    menu,
    h("div", { class: "title" }, t.title, h("small", { text: `${t.worktree ? t.worktree.branch + " · " : ""}${t.cwd}` })),
    autoBtn,
    seg,
    pill,
    t.isGit && P.topbar.diff ? h("button", { class: "btn sm tb-diff", onclick: () => diffDialog(t) }, "Diff") : null,
    h("button", { class: "btn ghost sm tb-more", title: "Thread options", onclick: () => threadDialog(t) }, "More"),
    layoutBtns,
    meterBtn,
  );
}

function agentDialog(t) {
  const chosen = { provider: t.provider, model: t.model, effort: t.effort };
  const body = h("div", { class: "stack" });
  const render = () => {
    const prov = S.providers.find((p) => p.id === chosen.provider);
    const models = [...new Set([...(prov?.models || ["default"]), chosen.model])];
    body.replaceChildren(
      h("div", { class: "agents" }, S.providers.map((p) => h("button", {
        type: "button", class: "agent-opt", "aria-pressed": p.id === chosen.provider ? "true" : "false", disabled: !p.available,
        onclick: () => { chosen.provider = p.id; chosen.model = "default"; chosen.effort = "default"; render(); },
      }, h("span", { class: `dot ${p.available ? "running" : ""}` }), h("strong", { text: p.name }), h("small", { text: p.available ? (p.version || "ready") : (p.note || "not installed").slice(0, 80) })))),
      h("div", { class: "grid2" },
        h("label", { class: "field" }, h("span", { text: "Model" }), h("select", { onchange: (e) => { chosen.model = e.target.value; } }, models.map((m) => h("option", { value: m, selected: m === chosen.model }, m === "default" ? "Default" : m)))),
        prov?.efforts && prov.efforts.length > 1 ? h("label", { class: "field" }, h("span", { text: "Effort (lower spends fewer thinking tokens)" }), h("select", { onchange: (e) => { chosen.effort = e.target.value; } }, prov.efforts.map((x) => h("option", { value: x, selected: x === chosen.effort }, x === "default" ? "Default" : x)))) : null,
      ),
      prov?.note ? h("p", { class: "caption", text: prov.note }) : null,
      chosen.provider !== t.provider ? h("p", { class: "caption", text: "Switching agents sends a compact handoff with your next message instead of replaying the thread." }) : null,
    );
  };
  render();
  const { close } = dialog("Agent", body, [
    h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"),
    h("button", { class: "btn primary", onclick: async () => { await act("thread.update", { threadId: t.id, ...chosen }); close(); } }, "Use this agent"),
  ]);
}

// ------------------------------------------------------------------ feed

const nodes = new Map();

async function openThread(id) {
  S.current = id;
  sessionStorageSet("vesyra.thread", id);
  renderSide();
  renderMain();
  renderMeter();
  els.feedInner.replaceChildren(h("p", { class: "caption", text: "Loading..." }));
  try {
    const r = await req("thread.history", { threadId: id });
    if (S.current !== id) return;
    S.events.set(id, r.events);
    nodes.clear();
    els.feedInner.replaceChildren();
    for (const e of r.events) upsertEvent(e, false);
    if (!r.events.length) els.feedInner.append(h("p", { class: "caption", id: "hint", text: "Tip: /remember pins a project fact, /fresh resets context with a compact summary, /cost shows spend." }));
    renderStreaming();
    scrollBottom(true);
  } catch (e) {
    els.feedInner.replaceChildren(h("p", { class: "notice error", text: e.message }));
  }
}

function nearBottom() {
  const f = els.feed;
  return !f || f.scrollHeight - f.scrollTop - f.clientHeight < 140;
}
function scrollBottom(force) {
  if (!els.feed) return;
  if (force || nearBottom()) requestAnimationFrame(() => { els.feed.scrollTop = els.feed.scrollHeight; });
}

function upsertEvent(e, scroll = true) {
  if (!els.feedInner) return;
  const stick = nearBottom();
  $("#hint")?.remove();
  const node = renderEvent(e);
  const old = nodes.get(e.id);
  if (old) old.replaceWith(node);
  else {
    const stream = $(".streaming", els.feedInner);
    stream ? stream.before(node) : els.feedInner.append(node);
  }
  nodes.set(e.id, node);
  if (scroll && stick) scrollBottom(true);
}

function renderEvent(e) {
  switch (e.kind) {
    case "user": {
      const lines = e.text.split("\n");
      const long = lines.length > 14 || e.text.length > 1800;
      const body = h("div", { class: "msg-body", text: long ? lines.slice(0, 10).join("\n").slice(0, 1200) + "\n..." : e.text });
      const more = long ? h("button", { class: "btn ghost sm", style: { justifySelf: "start" }, onclick: (ev) => {
        const open = ev.target.dataset.open === "1";
        body.textContent = open ? lines.slice(0, 10).join("\n").slice(0, 1200) + "\n..." : e.text;
        ev.target.dataset.open = open ? "0" : "1";
        ev.target.textContent = open ? `Show all ${lines.length} lines` : "Show less";
      } }, `Show all ${lines.length} lines`) : null;
      return h("div", { class: "msg user" },
        h("div", { class: "msg-who" }, "You", P.transcript.timestamps ? h("span", { class: "ts", text: new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }) : null, e.slim ? h("span", { class: "chip signal", title: e.slim.notes.join("; ") }, `slimmed −${fmt.n(e.slim.saved)} tokens`) : null),
        body, more);
    }
    case "assistant": {
      const body = h("div", { class: "msg-body" });
      body.innerHTML = markdown(e.text);
      return h("div", { class: "msg assistant" },
        h("div", { class: "msg-who" }, providerName(S.threads.get(S.current)?.provider), P.transcript.timestamps ? h("span", { class: "ts", text: new Date(e.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) }) : null, e.cached ? h("span", { class: "chip signal", text: "from cache · 0 tokens" }) : null),
        body);
    }
    case "tool": {
      if (P.transcript.tools === "hidden" && e.status !== "denied" && e.status !== "waiting") return h("div", { hidden: true });
      const statusChip = {
        running: h("span", { class: "chip", text: "running" }),
        waiting: h("span", { class: "chip amber", text: "waiting for you" }),
        done: h("span", { class: "chip", text: "done" }),
        error: h("span", { class: "chip red", text: "failed" }),
        denied: h("span", { class: "chip red", text: "blocked" }),
      }[e.status];
      return h("details", { class: `tool ${e.status}`, open: P.transcript.tools === "expanded" && !!e.output },
        h("summary", {}, h("span", { class: "t-name", text: e.name }), h("span", { class: "t-sum", text: e.summary }), statusChip),
        e.decision && e.decision.by !== "policy" || e.status === "denied" ? h("div", { class: "t-why", text: `${e.decision?.decision === "deny" ? "Denied" : "Allowed"} by ${e.decision?.by}: ${e.decision?.reason}` }) : null,
        e.output ? h("pre", { text: e.output }) : null);
    }
    case "notice":
      if (e.level === "info" && !P.transcript.infoNotices) return h("div", { hidden: true });
      return h("div", { class: `notice ${e.level}`, text: e.text });
    case "turn": {
      if (!P.transcript.turnStats) return h("div", { hidden: true });
      const u = e.usage;
      const saved = (e.savedSlim || 0) + (e.savedCache || 0);
      return h("div", { class: "turn", title: `${e.provider} · ${e.model}` },
        h("span", { text: `${e.estimated ? "≈" : ""}${fmt.n(u.input + u.cacheWrite)} in` }),
        u.cacheRead ? h("span", { text: `${fmt.n(u.cacheRead)} cached` }) : null,
        h("span", { text: `${fmt.n(u.output)} out` }),
        e.costUsd !== null ? h("span", { text: fmt.usd(e.costUsd) }) : null,
        saved ? h("span", { class: "saved", text: `saved ${fmt.n(saved)}` }) : null,
        e.durationMs ? h("span", { text: fmt.ms(e.durationMs) }) : null,
        !e.ok ? h("span", { class: "saved", style: { color: "var(--red)" }, text: "failed" }) : null);
    }
    default:
      return h("div");
  }
}

function renderStreaming() {
  if (!els.feedInner) return;
  const live = S.live.get(S.current);
  let node = $(".streaming", els.feedInner);
  if (!live || !live.text) { node?.remove(); return; }
  const stick = nearBottom();
  if (!node) {
    node = h("div", { class: "msg assistant streaming" }, h("div", { class: "msg-who", text: providerName(S.threads.get(S.current)?.provider) }), h("div", { class: "msg-body" }));
    els.feedInner.append(node);
  }
  $(".msg-body", node).innerHTML = markdown(live.text);
  if (stick) scrollBottom(true);
}

// ------------------------------------------------------------------ approvals

let approvalTick = null;

function renderApprovals() {
  if (!els.approvals) return;
  const list = [...S.approvals.values()].filter((a) => a.threadId === S.current);
  const others = [...S.approvals.values()].filter((a) => a.threadId !== S.current);
  els.approvals.replaceChildren(
    ...list.map((a) => h("section", { class: "approval", "aria-label": "Approval needed" },
      h("div", { class: "approval-head" }, h("strong", { text: a.kind === "bash" ? `${a.tool} wants to run` : a.kind === "write" ? `${a.tool} wants to change` : a.kind === "read" ? `${a.tool} wants to read` : `${a.tool} needs approval` }), h("span", { class: "num", "data-exp": a.expiresAt })),
      h("code", { text: a.summary }),
      h("div", { class: "why", text: a.reason }),
      canApprove() ? h("div", { class: "approval-actions" },
        h("button", { class: "btn danger", onclick: () => act("approval.resolve", { id: a.id, decision: "deny" }) }, "Deny"),
        h("button", { class: "btn go", onclick: () => act("approval.resolve", { id: a.id, decision: "allow" }) }, "Allow once"),
        h("button", { class: "btn", onclick: () => act("approval.resolve", { id: a.id, decision: "allow-thread" }), title: a.kind === "write" ? "Allow all edits inside this workspace for this thread" : "Allow this exact command again in this thread" }, a.kind === "write" ? "Allow edits in thread" : "Always in thread"),
      ) : h("div", { class: "caption", text: "This device can only view." }),
    )),
    others.length ? h("button", { class: "approval btn", style: { justifyContent: "flex-start" }, onclick: () => openThread(others[0].threadId) }, `${others.length} approval${others.length > 1 ? "s" : ""} waiting in other threads: ${others[0].threadTitle}`) : null,
  );
  clearInterval(approvalTick);
  if (S.approvals.size) {
    const tick = () => document.querySelectorAll("[data-exp]").forEach((el) => {
      const s = Math.max(0, Math.round((Number(el.dataset.exp) - Date.now()) / 1000));
      el.textContent = `auto-deny in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
    });
    tick();
    approvalTick = setInterval(tick, 1000);
  }
}

async function notifyApproval(a) {
  if (!canApprove() || !document.hidden || !("Notification" in window) || Notification.permission !== "granted") return;
  const opts = { body: `${a.threadTitle}: ${a.summary}`.slice(0, 180), tag: a.id, requireInteraction: true, icon: "icon.svg" };
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    if (reg) reg.showNotification("VESYRA needs approval", opts);
    else new Notification("VESYRA needs approval", opts);
  } catch { /* ignore */ }
}

// ------------------------------------------------------------------ composer

let previewTimer = null;

function renderComposer() {
  if (!els.composer) return;
  const t = S.threads.get(S.current);
  if (!t) { els.composer.replaceChildren(); return; }
  if (!full()) {
    els.composer.replaceChildren(h("div", { class: "composer-inner caption", text: "This device is paired for approvals only. Pair with full access to send messages." }));
    return;
  }
  const ta = h("textarea", { rows: 1, placeholder: window.matchMedia("(max-width: 520px)").matches ? "Message the agent" : "Message the agent. /help for commands", "aria-label": "Message" });
  const meta = h("div", { class: "composer-meta" });
  const est = h("span", { text: "" });
  const slimToggle = h("input", { type: "checkbox", checked: S.settings.slim !== "off" });
  const cacheToggle = h("input", { type: "checkbox", checked: true });
  const sendBtn = h("button", { class: "btn primary", type: "submit" }, "Send");
  const stopBtn = h("button", { class: "btn danger", type: "button", onclick: () => act("thread.interrupt", { threadId: t.id }) }, "Stop");
  els.sendBtn = sendBtn;
  els.stopBtn = stopBtn;

  const autosize = () => { ta.style.height = "auto"; ta.style.height = Math.min(ta.scrollHeight, window.innerHeight * 0.4) + "px"; };
  const preview = () => {
    clearTimeout(previewTimer);
    const text = ta.value;
    if (!text.trim()) { est.textContent = ""; est.className = ""; return; }
    previewTimer = setTimeout(async () => {
      try {
        const fam = t.provider === "claude" ? "claude" : t.provider === "codex" ? "codex" : "default";
        const r = await req("slim.preview", { text, family: fam });
        if (ta.value !== text) return;
        if (slimToggle.checked && r.saved > 0) {
          est.className = "saved";
          est.textContent = `≈ ${fmt.n(r.before)} → ${fmt.n(r.after)} tokens after slimming (−${Math.round((r.saved / r.before) * 100)}%)`;
          est.title = r.notes.join("; ");
        } else {
          est.className = "";
          est.textContent = `≈ ${fmt.n(r.before)} tokens`;
          est.title = "";
        }
      } catch { /* offline */ }
    }, 300);
  };
  ta.addEventListener("input", () => { autosize(); preview(); });
  ta.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && window.matchMedia("(pointer: fine)").matches) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  const form = h("form", { class: "composer-inner", onsubmit: async (e) => {
    e.preventDefault();
    const text = ta.value;
    if (!text.trim()) return;
    sendBtn.disabled = true;
    try {
      await req("thread.send", { threadId: t.id, text, slim: slimToggle.checked, useCache: cacheToggle.checked });
      ta.value = "";
      autosize();
      est.textContent = "";
    } catch (err) {
      toast(err.message);
    } finally {
      sendBtn.disabled = false;
      renderComposerState();
    }
  } },
    h("div", { class: "composer-box" }, ta, h("div", { class: "row" }, stopBtn, sendBtn)),
    meta,
  );
  meta.append(est, h("span", { class: "row" },
    h("label", { class: "check", title: "Strip noise, fold repeats, trim pasted logs, swap pasted repo files for a path" }, slimToggle, "Slim"),
    t.mode === "plan" && S.settings.cacheEnabled ? h("label", { class: "check", title: "Reuse an earlier answer to the identical question about the identical code" }, cacheToggle, "Cache") : null,
  ));
  els.composer.replaceChildren(form);
  renderComposerState();
}

function renderComposerState() {
  const t = S.threads.get(S.current);
  if (!t || !els.sendBtn) return;
  const busy = t.status === "running" || t.status === "waiting";
  els.stopBtn.hidden = !busy;
  els.sendBtn.hidden = busy;
}

// ------------------------------------------------------------------ meter

let trendTimer = null;
function loadTrend() {
  clearTimeout(trendTimer);
  trendTimer = setTimeout(async () => {
    try { S.trend = await req("usage.summary", { days: 7 }); renderMeter(); } catch { /* offline */ }
  }, 400);
}

const W = {
  today() {
    const today = S.today || { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, savedSlim: 0, savedCache: 0, turns: 0 };
    const budget = S.settings.dailyBudgetUsd;
    const bud = budget ? Math.min(1, today.costUsd / budget) : 0;
    return h("div", { class: "stack" },
      h("h3", { text: "Today" }),
      h("div", { class: "big" }, fmt.usd(today.costUsd), h("small", { text: budget ? ` of $${budget}` : " spent" })),
      budget ? h("div", { class: `bar ${bud > 0.95 ? "red" : bud > 0.8 ? "amber" : ""}` }, h("i", { style: { width: fmt.pct(bud) } })) : null,
      h("div", { class: "caption" }, `${today.turns} turns · ${fmt.n(today.input + today.cacheRead + today.cacheWrite)} in · ${fmt.n(today.output)} out`));
  },
  thread(t) {
    if (!t) return null;
    const x = t.totals;
    const totalIn = x.input + x.cacheRead + x.cacheWrite;
    const tb = S.settings.threadTokenBudget;
    const threadTok = x.input + x.output + x.cacheWrite;
    return h("div", { class: "stack" },
      h("h3", { text: "This thread" }),
      h("div", { class: "big" }, x.costUsd ? fmt.usd(x.costUsd) : fmt.n(totalIn + x.output), h("small", { text: x.costUsd ? "" : " tokens" })),
      tb ? h("div", { class: `bar ${threadTok / tb > 0.8 ? "amber" : ""}`, title: "Thread token budget" }, h("i", { style: { width: fmt.pct(Math.min(1, threadTok / tb)) } })) : null,
      h("dl", { class: "kv" },
        h("dt", { text: "Fresh input" }), h("dd", { text: fmt.n(x.input) }),
        h("dt", { text: "Cache reads" }), h("dd", { text: fmt.n(x.cacheRead) }),
        h("dt", { text: "Cache writes" }), h("dd", { text: fmt.n(x.cacheWrite) }),
        h("dt", { text: "Output" }), h("dd", { text: fmt.n(x.output) }),
        h("dt", { text: "Turns" }), h("dd", { text: String(x.turns) })));
  },
  cache(t) {
    if (!t) return null;
    const x = t.totals;
    const totalIn = x.input + x.cacheRead + x.cacheWrite;
    const reuse = totalIn ? x.cacheRead / totalIn : 0;
    return h("div", { class: "stack" },
      h("h3", { text: "Prompt cache reuse" }),
      h("div", { class: "bar signal" }, h("i", { style: { width: fmt.pct(reuse) } })),
      h("div", { class: "caption", text: `${fmt.pct(reuse)} of input billed at cache rates.` }));
  },
  context(t) {
    if (!t) return null;
    const last = t.lastTurnUsage;
    const fill = last ? Math.min(1, (last.input + last.cacheRead + last.cacheWrite) / 200000) : 0;
    return h("div", { class: "stack" },
      h("h3", { text: "Context window" }),
      h("div", { class: `bar ${fill > 0.8 ? "red" : fill > 0.6 ? "amber" : ""}` }, h("i", { style: { width: fmt.pct(fill) } })),
      h("div", { class: "caption", text: last ? `${fmt.pct(fill)} used.${fill > 0.6 ? " /fresh restarts with a compact summary." : ""}` : "No requests yet." }));
  },
  saved(t) {
    const today = S.today || {};
    return h("div", { class: "stack" },
      h("h3", { text: "Tokens saved" }),
      h("dl", { class: "kv" },
        t ? [h("dt", { text: "Slimming (thread)" }), h("dd", { class: "saved-total", text: fmt.n(t.totals.savedSlim) }),
          h("dt", { text: "Answer cache (thread)" }), h("dd", { class: "saved-total", text: fmt.n(t.totals.savedCache) })] : null,
        h("dt", { text: "Today, all threads" }), h("dd", { class: "saved-total", text: fmt.n((today.savedSlim || 0) + (today.savedCache || 0)) })));
  },
  live(t) {
    const live = t && S.liveUsage.get(t.id);
    if (!live) return null;
    return h("div", { class: "stack" },
      h("h3", { text: "Live turn" }),
      h("dl", { class: "kv" },
        h("dt", { text: "In" }), h("dd", { text: (live.estimated ? "≈" : "") + fmt.n(live.usage.input + live.usage.cacheWrite) }),
        h("dt", { text: "Cached" }), h("dd", { text: fmt.n(live.usage.cacheRead) }),
        h("dt", { text: "Out" }), h("dd", { text: fmt.n(live.usage.output) })));
  },
  trend() {
    const by = S.trend?.byDay || {};
    const days = [];
    for (let i = 6; i >= 0; i--) {
      const d = new Date(Date.now() - i * 86400000);
      const k = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      const v = by[k] || { costUsd: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      days.push({ k, cost: v.costUsd, tok: v.input + v.output + v.cacheRead + v.cacheWrite });
    }
    const useCost = days.some((d) => d.cost > 0);
    const max = Math.max(...days.map((d) => (useCost ? d.cost : d.tok)), 1e-9);
    const total = days.reduce((a, d) => a + (useCost ? d.cost : d.tok), 0);
    return h("div", { class: "stack" },
      h("h3", { text: "Last 7 days" }),
      h("div", { class: "spark", role: "img", "aria-label": `Spend over the last 7 days: ${useCost ? fmt.usd(total) : fmt.n(total) + " tokens"}` },
        days.map((d, i) => h("i", { class: i === 6 ? "today" : "", title: `${d.k}: ${useCost ? fmt.usd(d.cost) : fmt.n(d.tok) + " tokens"}`, style: { height: `${Math.max(4, ((useCost ? d.cost : d.tok) / max) * 100)}%` } }))),
      h("div", { class: "caption", text: useCost ? `${fmt.usd(total)} this week` : `${fmt.n(total)} tokens this week` }));
  },
  agents() {
    return h("div", { class: "stack" },
      h("h3", { text: "Agents" }),
      h("div", { class: "list" }, S.providers.map((p) => h("div", { class: "row", style: { fontSize: "13px" } },
        h("span", { class: `dot ${p.available ? "running" : ""}` }), h("span", { text: p.name }), h("span", { class: "caption", style: { marginLeft: "auto" }, text: p.available ? (p.version || "ready").slice(0, 28) : "off" })))));
  },
  savings() {
    if (!full()) return null;
    const slimSel = h("select", { "aria-label": "Prompt slimming", onchange: (e) => act("settings.update", { settings: { slim: e.target.value } }, "Saved") },
      [["off", "Off"], ["safe", "Safe"], ["aggressive", "Aggressive"]].map(([v, l]) => h("option", { value: v, selected: S.settings.slim === v }, l)));
    const terseSel = h("select", { "aria-label": "Reply style", onchange: (e) => act("settings.update", { settings: { terse: e.target.value } }, "Saved. Applies to new sessions.") },
      [["off", "Normal"], ["concise", "Concise"], ["minimal", "Minimal"]].map(([v, l]) => h("option", { value: v, selected: S.settings.terse === v }, l)));
    return h("div", { class: "stack" },
      h("h3", { text: "Savings" }),
      h("label", { class: "field" }, h("span", { text: "Prompt slimming" }), slimSel),
      h("label", { class: "field" }, h("span", { text: "Reply style" }), terseSel));
  },
};

function renderMeter() {
  if (!els.meter) return;
  const t = S.threads.get(S.current);
  const parts = P.widgets.filter((w) => w.on && W[w.id]).map((w) => W[w.id](t)).filter(Boolean);
  els.meter.replaceChildren(
    h("div", { class: "row mobile-only", style: { justifyContent: "flex-end" } }, h("button", { class: "btn ghost sm", onclick: closeDrawers }, "Close")),
    ...parts,
    h("div", { class: "meter-foot" }, h("button", { class: "btn ghost sm", onclick: () => settingsDialog("Customize") }, "Customize")),
  );
}

// ------------------------------------------------------------------ dialogs

function dialog(title, body, foot = [], { onclose, wide } = {}) {
  const d = h("dialog", { "aria-label": title, style: wide ? { width: "min(900px, calc(100vw - 24px))" } : undefined });
  const close = () => d.close();
  d.append(h("div", { class: "dlg" },
    h("div", { class: "dlg-head" }, h("h2", { text: title }), h("button", { class: "btn ghost sm", onclick: close, "aria-label": "Close" }, "Close")),
    h("div", { class: "dlg-body" }, body),
    foot.length ? h("div", { class: "dlg-foot" }, foot) : null,
  ));
  d.addEventListener("close", () => { d.remove(); onclose?.(); });
  d.addEventListener("click", (e) => { if (e.target === d) close(); });
  document.body.append(d);
  d.showModal();
  return { d, close };
}

function newThreadDialog() {
  closeDrawers();
  const avail = S.providers.filter((p) => p.available);
  let provider = (avail[0] || S.providers[0])?.id;
  let mode = "ask";
  const cwd = h("input", { value: S.recentDirs[0] || S.home, "aria-label": "Folder", spellcheck: "false", autocapitalize: "off" });
  const title = h("input", { placeholder: "Optional", maxlength: 80 });
  const worktree = h("input", { type: "checkbox" });
  const dirBox = h("div", { class: "dirlist", hidden: true });
  const agentBtns = h("div", { class: "agents" });
  const err = h("div", { class: "err" });
  const modeSeg = h("div", { class: "seg" });

  const renderAgents = () => agentBtns.replaceChildren(...S.providers.map((p) => h("button", {
    type: "button", class: "agent-opt", "aria-pressed": p.id === provider ? "true" : "false", disabled: !p.available,
    onclick: () => { provider = p.id; renderAgents(); },
  }, h("span", { class: `dot ${p.available ? "running" : ""}` }), h("strong", { text: p.name }), h("small", { text: p.available ? (p.version || "installed") + (p.liveApprovals ? " · live approvals" : " · sandboxed") : "not installed" }))));
  const renderModes = () => modeSeg.replaceChildren(...[["plan", "Plan"], ["ask", "Ask"], ["auto-edit", "Auto-edit"]].map(([v, l]) => h("button", { type: "button", "aria-pressed": mode === v ? "true" : "false", onclick: () => { mode = v; renderModes(); } }, l)));
  renderAgents();
  renderModes();

  const browse = async (path) => {
    try {
      const r = await req("dirs.list", { path });
      cwd.value = r.path;
      dirBox.hidden = false;
      dirBox.replaceChildren(
        r.parent ? h("button", { type: "button", onclick: () => browse(r.parent) }, "↑ ..") : null,
        ...r.dirs.map((d) => h("button", { type: "button", onclick: () => browse(r.path.replace(/[\\/]$/, "") + (r.path.includes("\\") ? "\\" : "/") + d) }, d)),
      );
    } catch (e) { err.textContent = e.message; }
  };

  const create = h("button", { class: "btn primary", onclick: async () => {
    err.textContent = "";
    create.disabled = true;
    try {
      const t = await req("thread.create", { cwd: cwd.value.trim(), provider, mode, title: title.value, worktree: worktree.checked });
      close();
      S.threads.set(t.id, t);
      openThread(t.id);
    } catch (e) {
      err.textContent = e.message;
      create.disabled = false;
    }
  } }, "Start thread");

  const { close } = dialog("New thread", [
    h("div", { class: "field" }, h("span", { text: "Folder" }), h("div", { class: "row" }, h("div", { class: "grow" }, cwd), h("button", { type: "button", class: "btn", onclick: () => browse(cwd.value) }, "Browse")), dirBox,
      S.recentDirs.length ? h("div", { class: "row" }, S.recentDirs.slice(0, 4).map((d) => h("button", { type: "button", class: "chip", onclick: () => { cwd.value = d; } }, d.split(/[\\/]/).pop() || d))) : null),
    h("div", { class: "field" }, h("span", { text: "Agent" }), agentBtns),
    h("div", { class: "field" }, h("span", { text: "Mode" }), modeSeg, h("small", { text: "Plan is read-only and its answers are cached. Ask pauses risky actions for your approval. Auto-edit lets edits inside the folder through." })),
    h("label", { class: "field" }, h("span", { text: "Title" }), title),
    h("label", { class: "check" }, worktree, "Isolated git worktree (its own branch, merge via pull request)"),
    err,
  ], [h("button", { class: "btn ghost", onclick: () => close() }, "Cancel"), create]);
}

async function diffDialog(t) {
  const body = h("div", { class: "stack" }, h("p", { class: "caption", text: "Loading diff..." }));
  const msg = h("input", { placeholder: "Commit message", value: t.title, maxlength: 200 });
  const foot = full() ? [
    h("div", { class: "grow", style: { flex: 1, minWidth: "200px" } }, msg),
    h("button", { class: "btn", onclick: async () => { await act("git.commit", { threadId: t.id, message: msg.value }, "Committed"); load(); } }, "Commit all"),
    h("button", { class: "btn", onclick: () => act("git.push", { threadId: t.id }, "Pushed") }, "Push"),
    h("button", { class: "btn primary", onclick: () => act("git.pr", { threadId: t.id, title: msg.value }, "Pull request opened") }, "Open PR"),
  ] : [];
  dialog(`Changes in ${t.worktree ? t.worktree.branch : t.title}`, body, foot, { wide: true });
  async function load() {
    try {
      const r = await req("git.diff", { threadId: t.id });
      const lines = r.patch.split("\n");
      const view = h("div", { class: "diff" }, lines.map((l) => h("div", {
        class: l.startsWith("diff --git") ? "file" : l.startsWith("@@") ? "hunk" : l.startsWith("+") && !l.startsWith("+++") ? "add" : l.startsWith("-") && !l.startsWith("---") ? "del" : "",
        text: l || " ",
      })));
      body.replaceChildren(
        h("div", { class: "row" }, h("span", { class: "chip", text: r.branch || "detached" }), r.truncated ? h("span", { class: "chip amber", text: "large diff truncated" }) : null),
        r.patch.trim() ? view : h("p", { class: "caption", text: "No changes to tracked files." }),
        r.untracked.length ? h("div", { class: "stack" }, h("h3", { style: { margin: 0, fontSize: "13px" }, text: "New files" }), h("div", { class: "mono caption", text: r.untracked.join("\n"), style: { whiteSpace: "pre-wrap" } })) : null,
      );
    } catch (e) {
      body.replaceChildren(h("p", { class: "notice error", text: e.message }));
    }
  }
  load();
}

async function memoryDialog(t) {
  const list = h("div", { class: "list" });
  const input = h("input", { placeholder: "e.g. Use pnpm, never npm. API code lives in apps/api.", maxlength: 500 });
  const tokens = h("p", { class: "caption" });
  const load = async () => {
    const r = await req("memory.list", { threadId: t.id });
    list.replaceChildren(...(r.facts.length ? r.facts.map((f, i) => h("div", { class: "list-item" },
      h("span", {}, f.text),
      full() ? h("button", { class: "btn ghost sm", onclick: async () => { await act("memory.remove", { threadId: t.id, id: String(i + 1) }); load(); } }, "Remove") : null)) : [h("p", { class: "caption", text: "Nothing pinned yet." })]));
    const est = await req("estimate", { text: r.rendered });
    tokens.textContent = `Rides along once per agent session in the system prompt: about ${fmt.n(est.tokens)} tokens, which the agent caches. Cheaper than retyping context every time.`;
  };
  const add = h("button", { class: "btn primary", onclick: async () => {
    if (!input.value.trim()) return;
    await act("memory.add", { threadId: t.id, text: input.value });
    input.value = "";
    load();
  } }, "Pin");
  dialog("Project memory", [
    h("p", { class: "caption", text: t.projectRoot }),
    list,
    full() ? h("div", { class: "row" }, h("div", { class: "grow" }, input), add) : null,
    tokens,
  ]);
  load();
}

function threadDialog(t) {
  const title = h("input", { value: t.title, maxlength: 80 });
  const { close } = dialog("Thread options", [
    full() ? h("label", { class: "field" }, h("span", { text: "Title" }), h("div", { class: "row" }, h("div", { class: "grow" }, title), h("button", { class: "btn", onclick: () => act("thread.update", { threadId: t.id, title: title.value }, "Renamed") }, "Rename"))) : null,
    h("div", { class: "list" },
      full() ? h("button", { class: "list-item btn", style: { justifyContent: "space-between" }, onclick: () => { close(); agentDialog(t); } }, "Agent and model", h("small", { text: providerName(t.provider) })) : null,
      h("button", { class: "list-item btn", style: { justifyContent: "space-between" }, onclick: () => { close(); memoryDialog(t); } }, "Project memory", h("small", { text: "pinned facts" })),
      t.isGit ? h("button", { class: "list-item btn", style: { justifyContent: "space-between" }, onclick: () => { close(); diffDialog(t); } }, "Changes and commit", h("small", { text: t.worktree ? t.worktree.branch : "" })) : null,
      full() ? h("button", { class: "list-item btn", style: { justifyContent: "space-between" }, onclick: () => { close(); act("thread.send", { threadId: t.id, text: "/fresh" }); } }, "Fresh context", h("small", { text: "compact summary, cold start" })) : null,
      h("button", { class: "list-item btn", style: { justifyContent: "space-between" }, onclick: () => { close(); settingsDialog("Customize"); } }, "Customize dashboard", h("small", { text: "theme, layout, widgets" })),
      full() ? h("button", { class: "list-item btn danger", style: { justifyContent: "space-between" }, onclick: () => act("thread.update", { threadId: t.id, archived: true }, "Archived").then(close) }, "Archive thread") : null,
    ),
  ]);
}

// ------------------------------------------------------------------ in-browser model engine

const Engine = {
  state: "idle", // idle | loading | ready | error
  model: "",
  progress: 0,
  status: "",
  ctx: 4096,
  engine: null,
  worker: null,
  busy: null,
  listeners: new Set(),
  supported() { return "gpu" in navigator && window.isSecureContext; },
  notify() { for (const f of this.listeners) { try { f(); } catch { /* detached */ } } },
  raw(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); },
  announce() {
    if (this.state === "ready") req("engine.ready", { model: this.model, contextTokens: this.ctx }).catch((e) => toast(e.message));
  },
  async load(modelId) {
    if (!this.supported()) throw new Error("This browser can't run local models. It needs WebGPU (Chrome, Edge or Safari 26+) and HTTPS or localhost.");
    if (this.state === "loading") return;
    await this.unload(false);
    this.state = "loading"; this.model = modelId; this.progress = 0; this.status = "Starting..."; this.notify();
    try {
      const webllm = await import("./vendor/web-llm.js");
      const rec = webllm.prebuiltAppConfig.model_list.find((x) => x.model_id === modelId);
      this.ctx = rec?.overrides?.context_window_size || 4096;
      this.worker = new Worker(new URL("./llm-worker.js", import.meta.url), { type: "module" });
      this.engine = await webllm.CreateWebWorkerMLCEngine(this.worker, modelId, {
        initProgressCallback: (r) => { this.progress = r.progress || 0; this.status = r.text || ""; this.notify(); },
      });
      this.state = "ready"; this.progress = 1; this.status = "Ready";
      this.announce();
      toast(`${modelId.replace(/-q4f16_1-MLC$/, "")} is ready in this browser`);
    } catch (e) {
      this.state = "error"; this.status = e.message || String(e);
      try { this.worker?.terminate(); } catch { /* ignore */ }
      this.engine = null; this.worker = null;
      throw e;
    } finally { this.notify(); }
  },
  async unload(tell = true) {
    if (this.engine) { try { await this.engine.unload(); } catch { /* ignore */ } }
    try { this.worker?.terminate(); } catch { /* ignore */ }
    this.engine = null; this.worker = null;
    if (this.state !== "idle" && tell) req("engine.gone").catch(() => {});
    this.state = "idle"; this.progress = 0; this.status = ""; this.notify();
  },
  async run(m) {
    const jobId = m.jobId;
    if (this.state !== "ready" || !this.engine) return this.raw({ t: "engine.error", jobId, message: "The model is not loaded in this browser anymore." });
    if (this.busy) return this.raw({ t: "engine.error", jobId, message: "This browser is already answering another message." });
    this.busy = jobId;
    let text = "";
    let sent = 0;
    let pending = "";
    let last = 0;
    let usage;
    const visible = (s) => s.replace(/<think>[\s\S]*?(?:<\/think>|$)/g, "");
    try {
      const opts = { messages: m.messages, stream: true, stream_options: { include_usage: true }, temperature: 0.3, max_tokens: m.maxTokens };
      if (/^Qwen3/.test(this.model)) opts.extra_body = { enable_thinking: false };
      const stream = await this.engine.chat.completions.create(opts);
      for await (const ch of stream) {
        if (ch.usage) usage = ch.usage;
        const d = ch.choices?.[0]?.delta?.content || "";
        if (d) {
          text += d;
          const vis = visible(text);
          if (vis.length > sent) { pending += vis.slice(sent); sent = vis.length; }
        }
        if (pending && Date.now() - last > 60) { this.raw({ t: "engine.delta", jobId, text: pending }); pending = ""; last = Date.now(); }
      }
      if (pending) this.raw({ t: "engine.delta", jobId, text: pending });
      this.raw({ t: "engine.done", jobId, usage: usage ? { prompt_tokens: usage.prompt_tokens, completion_tokens: usage.completion_tokens } : undefined });
    } catch (e) {
      this.raw({ t: "engine.error", jobId, message: e.message || String(e) });
    } finally {
      this.busy = null;
    }
  },
  abort(jobId) {
    if (this.busy === jobId) { try { this.engine?.interruptGenerate(); } catch { /* ignore */ } }
  },
};

// ------------------------------------------------------------------ customize

const ACCENTS = [["lime", "#c6f45e"], ["sky", "#7cc7ff"], ["coral", "#ff8a73"], ["amber", "#ffc04d"], ["mint", "#6ee7b7"], ["mono", "#b9b2a5"]];

function customizePane() {
  const wrap = h("div", { class: "stack" });
  const rerender = (feed) => { savePrefs(); renderTop(); renderMeter(); renderSide(); if (feed && S.current) openThread(S.current); paint(); };
  const segOf = (value, opts, set, feed) => h("div", { class: "seg" }, opts.map(([v, l]) => h("button", { type: "button", "aria-pressed": value === v ? "true" : "false", onclick: () => { set(v); rerender(feed); } }, l)));
  const check = (label, value, set, feed) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: value, onchange: (e) => { set(e.target.checked); rerender(feed); } }), label);
  const section = (title, ...kids) => h("div", { class: "field" }, h("span", { text: title }), ...kids);
  function paint() {
    wrap.replaceChildren(
      h("div", { class: "grid2" },
        section("Theme", segOf(P.theme, [["system", "System"], ["dark", "Dark"], ["light", "Light"]], (v) => { P.theme = v; })),
        section("Accent", h("div", { class: "swatches" }, ACCENTS.map(([id, hex]) => h("button", { type: "button", class: "swatch", title: id, "aria-label": `${id} accent`, "aria-pressed": P.accent === id ? "true" : "false", style: { background: hex }, onclick: () => { P.accent = id; rerender(); } })))),
        section("Density", segOf(P.density, [["comfortable", "Comfortable"], ["compact", "Compact"]], (v) => { P.density = v; })),
        section("Text size", segOf(P.font, [["s", "Small"], ["m", "Medium"], ["l", "Large"]], (v) => { P.font = v; })),
        section("Conversation width", segOf(P.width, [["narrow", "Narrow"], ["normal", "Normal"], ["wide", "Wide"], ["full", "Full"]], (v) => { P.width = v; })),
        section("Tool calls in the conversation", segOf(P.transcript.tools, [["collapsed", "Collapsed"], ["expanded", "Expanded"], ["hidden", "Hidden"]], (v) => { P.transcript.tools = v; }, true)),
      ),
      h("div", { class: "grid2" },
        section("Layout (desktop)",
          check("Show thread list", P.sidebar, (v) => { P.sidebar = v; }),
          check("Show meter panel", P.meter, (v) => { P.meter = v; }),
          check("Meter panel on the left", P.meterSide === "left", (v) => { P.meterSide = v ? "left" : "right"; })),
        section("Header controls",
          check("Mode switch (Plan, Ask, Auto-edit)", P.topbar.mode, (v) => { P.topbar.mode = v; }),
          check("Agent picker", P.topbar.agent, (v) => { P.topbar.agent = v; }),
          check("Auto-switch chip", P.topbar.auto, (v) => { P.topbar.auto = v; }),
          check("Diff button", P.topbar.diff, (v) => { P.topbar.diff = v; })),
        section("Conversation",
          check("Token stats after each turn", P.transcript.turnStats, (v) => { P.transcript.turnStats = v; }, true),
          check("Timestamps", P.transcript.timestamps, (v) => { P.transcript.timestamps = v; }, true),
          check("Info notes (switches, handoffs, memory)", P.transcript.infoNotices, (v) => { P.transcript.infoNotices = v; }, true)),
      ),
      section("Meter widgets (shown in this order)",
        h("div", { class: "list" }, P.widgets.map((w, i) => h("div", { class: "widget-row" },
          h("input", { type: "checkbox", checked: w.on, "aria-label": `Show ${WIDGETS[w.id]}`, onchange: (e) => { w.on = e.target.checked; rerender(); } }),
          h("span", { text: WIDGETS[w.id] }),
          h("span", { class: "row" },
            h("button", { class: "btn ghost sm", disabled: i === 0, "aria-label": "Move up", onclick: () => { [P.widgets[i - 1], P.widgets[i]] = [P.widgets[i], P.widgets[i - 1]]; rerender(); } }, "↑"),
            h("button", { class: "btn ghost sm", disabled: i === P.widgets.length - 1, "aria-label": "Move down", onclick: () => { [P.widgets[i + 1], P.widgets[i]] = [P.widgets[i], P.widgets[i + 1]]; rerender(); } }, "↓")))))),
      h("div", { class: "row" },
        h("span", { class: "caption", style: { marginRight: "auto" }, text: "Saved on this device. Each phone or computer can have its own layout." }),
        h("button", { class: "btn ghost", onclick: () => { const bm = P.browserModel; P = { ...structuredClone(DEFAULT_PREFS), browserModel: bm }; rerender(true); } }, "Reset to defaults")),
    );
  }
  paint();
  return wrap;
}

function settingsDialog(initial) {
  closeDrawers();
  const tabs = ["Customize", "Savings", "Auto-switch", "Local model", "Devices", "Usage", "Audit"].filter((x) => full() || x === "Usage" || x === "Customize" || x === "Local model");
  let active = tabs.includes(initial) ? initial : tabs[0];
  const body = h("div", { class: "stack" });
  const tabBar = h("div", { class: "tabs", role: "tablist" });
  const renderTabs = () => tabBar.replaceChildren(...tabs.map((x) => h("button", { role: "tab", "aria-selected": x === active ? "true" : "false", onclick: () => { active = x; renderTabs(); show(); } }, x)));
  const show = async () => {
    body.replaceChildren(h("p", { class: "caption", text: "Loading..." }));
    try {
      if (active === "Customize") body.replaceChildren(customizePane());
      if (active === "Savings") body.replaceChildren(savingsPane());
      if (active === "Auto-switch") body.replaceChildren(routingPane());
      if (active === "Local model") body.replaceChildren(await localPane());
      if (active === "Devices") body.replaceChildren(await devicesPane());
      if (active === "Usage") body.replaceChildren(await usagePane());
      if (active === "Audit") body.replaceChildren(await auditPane());
    } catch (e) {
      body.replaceChildren(h("p", { class: "notice error", text: e.message }));
    }
  };
  const d = dialog("Settings", [tabBar, body], [
    h("span", { class: "caption", style: { marginRight: "auto" }, text: `VESYRA ${S.version} · ${S.device?.name} (${S.device?.scope})` }),
    h("button", { class: "btn ghost", onclick: async () => { await fetch("/api/logout", { method: "POST" }); location.reload(); } }, "Sign out this device"),
  ], { wide: true });
  void d;
  renderTabs();
  show();
}

function savingsPane() {
  const s = S.settings;
  const daily = h("input", { type: "number", min: "0", step: "0.5", value: s.dailyBudgetUsd ?? "", placeholder: "No limit" });
  const thread = h("input", { type: "number", min: "0", step: "10000", value: s.threadTokenBudget ?? "", placeholder: "No limit" });
  const timeout = h("input", { type: "number", min: "10", step: "30", value: s.approvalTimeoutSeconds });
  const cache = h("input", { type: "checkbox", checked: s.cacheEnabled });
  const memory = h("input", { type: "checkbox", checked: s.memoryEnabled });
  const save = h("button", { class: "btn primary", onclick: () => act("settings.update", { settings: {
    dailyBudgetUsd: daily.value === "" ? null : Number(daily.value),
    threadTokenBudget: thread.value === "" ? null : Number(thread.value),
    approvalTimeoutSeconds: Number(timeout.value),
    cacheEnabled: cache.checked,
    memoryEnabled: memory.checked,
  } }, "Saved") }, "Save");
  const notifyBtn = "Notification" in window && Notification.permission !== "granted" ? h("button", { class: "btn", onclick: async () => { const p = await Notification.requestPermission(); toast(p === "granted" ? "Notifications on" : "Notifications blocked"); } }, "Notify me about approvals on this device") : null;
  return h("div", { class: "stack" },
    h("div", { class: "grid2" },
      h("label", { class: "field" }, h("span", { text: "Daily budget (USD)" }), daily, h("small", { text: "New messages are blocked once reached. Warns at 80%." })),
      h("label", { class: "field" }, h("span", { text: "Per-thread token budget" }), thread, h("small", { text: "Stops a runaway thread. /fresh resets cheaply." })),
      h("label", { class: "field" }, h("span", { text: "Approval timeout (seconds)" }), timeout, h("small", { text: "Unanswered approvals are denied." })),
      h("div", { class: "stack" },
        h("label", { class: "check" }, cache, "Answer cache in Plan mode"),
        h("label", { class: "check" }, memory, "Project memory in system prompt"),
      ),
    ),
    h("div", { class: "row" }, save, notifyBtn,
      h("button", { class: "btn ghost", onclick: async () => { const r = await act("cache.clear", {}); toast(`Cleared ${r.removed} cached answers`); } }, "Clear answer cache")),
    h("p", { class: "caption", text: "Full-access mode and secret redaction can only be changed in ~/.vesyra/config.json on the computer itself, never from a browser." }),
  );
}

// ------------------------------------------------------------------ auto-switch

const KIND_LABELS = { question: "Questions", edit: "Edits", debug: "Debugging", review: "Reviews", plan: "Planning", long: "Long prompts" };
const STICKY = [
  ["thread", "Per thread", "Decide on a thread's first message. Later, only budget and context signals switch. Keeps prompt caches warm."],
  ["message", "Every message", "Re-route each message. Most precise, but each switch costs a compact handoff and a cold cache."],
  ["signal", "Signals only", "Never switch on task type. Only budget/context rules and limit fallbacks."],
];

function routingPane() {
  const r = structuredClone(S.settings.routing);
  const wrap = h("div", { class: "stack" });
  const providerOpts = (sel) => S.providers.map((p) => h("option", { value: p.id, selected: p.id === sel }, p.name + (p.available ? "" : " (not installed)")));
  const numOrUndef = (v) => (v === "" || v === null || v === undefined ? undefined : Number(v));
  let previewOut;
  const save = async () => {
    try {
      const s = await req("settings.update", { settings: { routing: r } });
      S.settings = s;
      toast("Auto-switch saved");
      renderTop();
    } catch (e) { toast(e.message); }
  };

  const rulesBox = h("div", { class: "list" });
  const renderRules = () => rulesBox.replaceChildren(...r.rules.map((rule, i) => {
    const prov = S.providers.find((p) => p.id === rule.use.provider);
    const models = [...new Set(["", ...(prov?.models || []).filter((m) => m !== "default"), rule.use.model || ""])];
    const efforts = ["", ...((prov?.efforts || []).filter((x) => x !== "default"))];
    const w = rule.when;
    const kinds = h("div", { class: "row" }, Object.entries(KIND_LABELS).map(([k, l]) => h("label", { class: "check" },
      h("input", { type: "checkbox", checked: (w.kinds || []).includes(k), onchange: (e) => {
        const set = new Set(w.kinds || []);
        e.target.checked ? set.add(k) : set.delete(k);
        w.kinds = set.size ? [...set] : undefined;
      } }), l)));
    const field = (label, input, hint) => h("label", { class: "field" }, h("span", { text: label }), input, hint ? h("small", { text: hint }) : null);
    const pctInput = (key) => h("input", { type: "number", min: "0", max: "100", step: "5", placeholder: "off", value: w[key] !== undefined ? Math.round(w[key] * 100) : "",
      oninput: (e) => { w[key] = e.target.value === "" ? undefined : Math.min(1, Math.max(0, Number(e.target.value) / 100)); } });
    const card = h("details", { class: "tool", open: i === 0 && r.rules.length < 3 },
      h("summary", {},
        h("input", { type: "checkbox", checked: rule.enabled, title: "Enabled", onclick: (e) => e.stopPropagation(), onchange: (e) => { rule.enabled = e.target.checked; } }),
        h("span", { class: "t-sum", style: { fontFamily: "var(--sans)" }, text: `${i + 1}. ${rule.name}` }),
        h("span", { class: "chip", text: `→ ${providerName(rule.use.provider)}${rule.use.model ? " · " + rule.use.model : ""}` })),
      h("div", { class: "dlg-body", style: { paddingTop: "4px" } },
        field("Name", h("input", { value: rule.name, maxlength: 80, oninput: (e) => { rule.name = e.target.value; } })),
        h("div", { class: "field" }, h("span", { text: "When the message is (any of)" }), kinds, h("small", { text: "Leave all unchecked to match any task type." })),
        h("div", { class: "grid2" },
          field("Keywords (regex, optional)", h("input", { value: w.keywords || "", placeholder: "e.g. \\b(css|tailwind)\\b", spellcheck: "false", oninput: (e) => { w.keywords = e.target.value || undefined; } })),
          field("Only in modes", h("div", { class: "row" }, ["plan", "ask", "auto-edit"].map((m) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: (w.modes || []).includes(m), onchange: (e) => {
            const set = new Set(w.modes || []); e.target.checked ? set.add(m) : set.delete(m); w.modes = set.size ? [...set] : undefined;
          } }), modeLabel(m))))),
          field("Min prompt tokens", h("input", { type: "number", min: "0", placeholder: "any", value: w.minTokens ?? "", oninput: (e) => { w.minTokens = numOrUndef(e.target.value); } })),
          field("Max prompt tokens", h("input", { type: "number", min: "0", placeholder: "any", value: w.maxTokens ?? "", oninput: (e) => { w.maxTokens = numOrUndef(e.target.value); } })),
          field("Daily budget used above (%)", pctInput("budgetUsedAbove"), "Signal rule. Needs a daily budget."),
          field("Context window above (%)", pctInput("contextFillAbove"), "Signal rule. Based on the last request."),
        ),
        h("div", { class: "grid2" },
          field("Use agent", h("select", { onchange: (e) => { rule.use.provider = e.target.value; rule.use.model = undefined; rule.use.effort = undefined; renderRules(); } }, providerOpts(rule.use.provider))),
          field("Model", h("select", { onchange: (e) => { rule.use.model = e.target.value || undefined; } }, models.map((m) => h("option", { value: m, selected: (rule.use.model || "") === m }, m || "Agent default")))),
          efforts.length > 1 ? field("Effort", h("select", { onchange: (e) => { rule.use.effort = e.target.value || undefined; } }, efforts.map((x) => h("option", { value: x, selected: (rule.use.effort || "") === x }, x || "Agent default")))) : null,
        ),
        h("div", { class: "row" },
          h("button", { class: "btn sm", disabled: i === 0, onclick: () => { [r.rules[i - 1], r.rules[i]] = [r.rules[i], r.rules[i - 1]]; renderRules(); } }, "Move up"),
          h("button", { class: "btn sm", disabled: i === r.rules.length - 1, onclick: () => { [r.rules[i + 1], r.rules[i]] = [r.rules[i], r.rules[i + 1]]; renderRules(); } }, "Move down"),
          h("button", { class: "btn sm danger", onclick: () => { r.rules.splice(i, 1); renderRules(); } }, "Delete rule"),
        ),
      ));
    return card;
  }));
  renderRules();

  const fbBox = h("div", { class: "list" });
  const renderFb = () => fbBox.replaceChildren(...r.fallbackOrder.map((id, i) => h("div", { class: "list-item" },
    h("span", {}, `${i + 1}. ${providerName(id)}`, h("small", { text: S.providers.find((p) => p.id === id)?.available ? "available" : "not installed, skipped" })),
    h("span", { class: "row" },
      h("button", { class: "btn ghost sm", disabled: i === 0, onclick: () => { [r.fallbackOrder[i - 1], r.fallbackOrder[i]] = [r.fallbackOrder[i], r.fallbackOrder[i - 1]]; renderFb(); } }, "Up"),
      h("button", { class: "btn ghost sm", onclick: () => { r.fallbackOrder.splice(i, 1); renderFb(); } }, "Remove")))),
    h("div", { class: "row" }, h("select", { "aria-label": "Add fallback", onchange: (e) => { if (e.target.value && !r.fallbackOrder.includes(e.target.value)) { r.fallbackOrder.push(e.target.value); renderFb(); } e.target.value = ""; } },
      h("option", { value: "" }, "Add an agent..."), S.providers.filter((p) => !r.fallbackOrder.includes(p.id)).map((p) => h("option", { value: p.id }, p.name)))));
  renderFb();

  const testIn = h("textarea", { rows: 2, placeholder: "Try a prompt, e.g. 'Why does the login test fail with a 401?'" });
  previewOut = h("div", { class: "caption" });
  const runPreview = async () => {
    if (!testIn.value.trim()) { previewOut.textContent = ""; return; }
    try {
      const p = await req("routing.preview", { text: testIn.value, threadId: S.current, routing: r });
      previewOut.replaceChildren(
        h("div", {}, `Detected: ${p.kinds.map((k) => KIND_LABELS[k] || k).join(", ")} · ${fmt.n(p.tokens)} tokens`),
        p.decision ? h("div", { class: "saved-total" }, `Rule "${p.decision.rule.name}" → ${providerName(p.decision.use.provider)}${p.decision.use.model !== "default" ? " · " + p.decision.use.model : ""}${p.decision.use.effort !== "default" ? " · " + p.decision.use.effort + " effort" : ""}`) : null,
        p.note ? h("div", { text: p.note }) : null,
      );
    } catch (e) { previewOut.textContent = e.message; }
  };
  let pt;
  testIn.addEventListener("input", () => { clearTimeout(pt); pt = setTimeout(runPreview, 350); });

  wrap.append(
    h("label", { class: "check", style: { fontSize: "15px", color: "var(--ink)" } },
      h("input", { type: "checkbox", checked: r.enabled, onchange: (e) => { r.enabled = e.target.checked; } }),
      h("strong", { text: "Automatically switch agents to save tokens" })),
    h("p", { class: "caption", text: "VESYRA classifies each message locally (zero tokens) and routes it with the first matching rule below. Cheap work goes to cheap or free agents, hard work to the strongest. You can pin any thread with its Auto chip." }),
    h("div", { class: "field" }, h("span", { text: "How often to switch" }),
      h("div", { class: "seg" }, STICKY.map(([v, l, tip]) => h("button", { type: "button", title: tip, "aria-pressed": r.stickiness === v ? "true" : "false", onclick: (e) => { r.stickiness = v; e.target.parentElement.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(b === e.target))); } }, l))),
      h("small", { text: STICKY.map(([, l, tip]) => `${l}: ${tip}`).join(" ") })),
    h("div", { class: "field" }, h("span", { text: "Rules, first match wins" }), rulesBox,
      h("button", { class: "btn sm", onclick: () => { r.rules.push({ id: "rule-" + Math.random().toString(36).slice(2, 8), name: "New rule", enabled: true, when: {}, use: { provider: S.threads.get(S.current)?.provider || S.providers[0]?.id || "claude" } }); renderRules(); } }, "Add rule")),
    h("div", { class: "field" },
      h("label", { class: "check" }, h("input", { type: "checkbox", checked: r.fallbackOnLimits, onchange: (e) => { r.fallbackOnLimits = e.target.checked; } }), "When an agent hits a rate or usage limit, retry on the next agent"),
      fbBox,
      h("label", { class: "field" }, h("span", { text: "Limit detection (regex on agent errors)" }), h("input", { value: r.limitPattern, spellcheck: "false", oninput: (e) => { r.limitPattern = e.target.value; } }))),
    h("div", { class: "field" }, h("span", { text: "Test a prompt against these rules (unsaved edits included)" }), testIn, previewOut),
    h("div", { class: "row" }, h("button", { class: "btn primary", onclick: save }, "Save auto-switch"),
      h("button", { class: "btn ghost", onclick: async () => { if (!confirm("Reset auto-switch rules to the defaults?")) return; const d = await req("settings.update", { settings: { routing: { ...defaultRoutingClient(), enabled: r.enabled } } }); S.settings = d; toast("Defaults restored"); settingsDialog(); } }, "Reset to defaults")),
  );
  return wrap;
}

function defaultRoutingClient() {
  return {
    enabled: false, stickiness: "thread", fallbackOnLimits: true,
    fallbackOrder: ["claude", "codex", "acp:gemini", "acp:opencode", "local"],
    limitPattern: "rate.?limit|usage limit|quota|overloaded|too many requests|\\b429\\b|credit balance|limit reached|resets? at",
    rules: [
      { id: "budget-exhausted", name: "Budget nearly gone: free local model", enabled: true, when: { budgetUsedAbove: 0.95 }, use: { provider: "local" } },
      { id: "budget-saver", name: "Budget saver", enabled: true, when: { budgetUsedAbove: 0.8 }, use: { provider: "codex" } },
      { id: "basic-local", name: "Basic tasks to the free local model", enabled: true, when: { kinds: ["question"], maxTokens: 1200 }, use: { provider: "local" } },
      { id: "quick-questions", name: "Quick questions to a light model", enabled: true, when: { kinds: ["question"], maxTokens: 1500 }, use: { provider: "claude", model: "haiku", effort: "low" } },
      { id: "plans-reviews", name: "Plans and reviews", enabled: true, when: { kinds: ["plan", "review"] }, use: { provider: "claude", model: "sonnet" } },
      { id: "heavy-work", name: "Debugging and big changes to the strongest model", enabled: true, when: { kinds: ["debug", "edit", "long"] }, use: { provider: "claude", model: "default" } },
    ],
  };
}

// ------------------------------------------------------------------ local model

async function localPane() {
  const l = { ...S.settings.local };
  const status = await req("local.status", { force: true });
  const baseUrl = h("input", { value: l.baseUrl || "", placeholder: "Auto-detect (Ollama, LM Studio, llama.cpp, vLLM)", spellcheck: "false" });
  const model = h("select", {}, h("option", { value: "" }, `Auto: strongest installed${status.recommended ? " (" + status.recommended + ")" : ""}`),
    (status.models || []).map((m) => h("option", { value: m, selected: m === l.model }, m)));
  const ctx = h("input", { type: "number", min: "4096", step: "4096", value: l.contextTokens });
  const steps = h("input", { type: "number", min: "1", max: "200", value: l.maxSteps });
  const enabled = h("input", { type: "checkbox", checked: l.enabled });
  return h("div", { class: "stack" },
    browserSection(),
    h("h3", { style: { margin: "8px 0 0", fontSize: "14px" }, text: "On this computer (Ollama, LM Studio, llama.cpp, vLLM)" }),
    status.ok
      ? h("div", { class: "notice", text: `Connected to ${status.server} at ${status.baseUrl}. ${status.models.length} model${status.models.length === 1 ? "" : "s"} installed.` })
      : h("div", { class: "notice warn", text: status.error }),
    h("p", { class: "caption", text: "The local agent is a full coding agent: it lists, searches, reads and edits files and runs commands, all through the same approvals as cloud agents. It runs on this computer's GPU, costs $0 per token and nothing leaves your machine. Use it from any paired device." }),
    h("label", { class: "check" }, enabled, "Enable the local model agent"),
    h("div", { class: "grid2" },
      h("label", { class: "field" }, h("span", { text: "Server URL" }), baseUrl, h("small", { text: "OpenAI-compatible, ending in /v1. Leave empty to auto-detect on this computer." })),
      h("label", { class: "field" }, h("span", { text: "Model" }), model, h("small", { text: "Pick a tool-calling model. Auto picks the strongest coder installed." })),
      h("label", { class: "field" }, h("span", { text: "Context window (tokens)" }), ctx, h("small", { text: "Match your server setting (Ollama: OLLAMA_CONTEXT_LENGTH)." })),
      h("label", { class: "field" }, h("span", { text: "Max tool steps per message" }), steps),
    ),
    !full() ? null : h("div", { class: "row" }, h("button", { class: "btn primary", onclick: async () => {
      try {
        S.settings = await req("settings.update", { settings: { local: { enabled: enabled.checked, baseUrl: baseUrl.value.trim() || null, model: model.value || null, contextTokens: Number(ctx.value), maxSteps: Number(steps.value) } } });
        toast("Local model saved");
      } catch (e) { toast(e.message); }
    } }, "Save")),
    h("div", { class: "stack" },
      h("h3", { style: { margin: 0, fontSize: "13px" }, text: "Strongest models to install (best first)" }),
      h("div", { class: "mono caption", style: { whiteSpace: "pre-wrap" }, text: [
        "ollama pull qwen3-coder:30b     # best all-round local coder, 24GB+ VRAM or 32GB RAM",
        "ollama pull gpt-oss:20b         # fast, strong tool use, 16GB",
        "ollama pull devstral            # agentic coding, 24GB",
        "ollama pull qwen3:8b            # laptops, 8GB",
        "",
        "Raise the context window for agent work:",
        "  OLLAMA_CONTEXT_LENGTH=32768 ollama serve",
      ].join("\n") }),
    ),
  );
}

function browserSection() {
  const models = S.settings.browserModels || [];
  const box = h("div", { class: "stack", style: { border: "1px solid var(--line)", borderRadius: "var(--radius)", padding: "14px" } });
  if (!models.length) {
    box.append(h("p", { class: "caption", text: "The in-browser model is turned off in this computer's config (providers.browser.enabled)." }));
    return box;
  }
  const mobile = /Android|iPhone|iPad/.test(navigator.userAgent);
  const fallback = mobile ? "Qwen3.5-2B-q4f16_1-MLC" : "Qwen3.5-4B-q4f16_1-MLC";
  const sel = h("select", { "aria-label": "Browser model", onchange: (e) => { P.browserModel.model = e.target.value; savePrefs(); } },
    models.map((m) => h("option", { value: m.id, selected: (P.browserModel.model || fallback) === m.id }, `${m.label} · ${(m.vramMB / 1024).toFixed(1)} GB · ${m.note}`)));
  const auto = h("input", { type: "checkbox", checked: P.browserModel.autoload, onchange: (e) => { P.browserModel.autoload = e.target.checked; P.browserModel.model = sel.value; savePrefs(); } });
  const status = h("div", { class: "caption" });
  const bar = h("div", { class: "progress", hidden: true }, h("i", { style: { width: "0%" } }));
  const loadBtn = h("button", { class: "btn primary", onclick: async () => {
    P.browserModel.model = sel.value; savePrefs();
    try { await Engine.load(sel.value); } catch (e) { toast(e.message || "Could not load the model"); }
  } }, "Load model");
  const unloadBtn = h("button", { class: "btn ghost", onclick: () => Engine.unload() }, "Unload");
  const paint = () => {
    if (box.dataset.mounted && !box.isConnected) { Engine.listeners.delete(paint); return; }
    if (box.isConnected) box.dataset.mounted = "1";
    bar.hidden = Engine.state !== "loading";
    bar.firstChild.style.width = Math.round(Engine.progress * 100) + "%";
    loadBtn.disabled = Engine.state === "loading";
    loadBtn.textContent = Engine.state === "ready" ? "Load a different model" : Engine.state === "loading" ? "Loading..." : "Load model";
    unloadBtn.hidden = Engine.state !== "ready";
    status.textContent = Engine.state === "ready" ? `Ready: ${Engine.model.replace(/-q4f16_1-MLC$/, "")}. Pick "Browser model" as a thread's agent, or let auto-switch send basic questions here.`
      : Engine.state === "loading" ? `${Math.round(Engine.progress * 100)}% · ${Engine.status.slice(0, 140)}`
      : Engine.state === "error" ? `Failed: ${Engine.status}` : "Not loaded.";
  };
  Engine.listeners.add(paint);
  box.append(
    h("h3", { style: { margin: 0, fontSize: "14px" }, text: "In this browser (no install)" }),
    Engine.supported()
      ? h("p", { class: "caption", text: "Runs an open model on this device's GPU with WebGPU. The first load downloads the model once (about the size shown) and the browser caches it. Chat only: great for quick questions, explanations and drafts. $0 per token." })
      : h("p", { class: "notice warn", text: "This browser can't run local models. Use Chrome or Edge (or Safari 26+), opened on localhost or over HTTPS (start with `vesyra --tls`, or use Tailscale)." }),
    Engine.supported() ? [h("label", { class: "field" }, h("span", { text: "Model" }), sel),
      h("div", { class: "row" }, loadBtn, unloadBtn),
      bar, status,
      h("label", { class: "check" }, auto, "Load automatically when VESYRA opens on this device")] : null,
  );
  paint();
  return box;
}

async function devicesPane() {
  const list = await req("devices.list");
  const pairBox = h("div", { class: "stack" });
  const scopeSel = h("select", {}, [["approve", "Approve only (recommended for phones)"], ["full", "Full access"], ["read", "View only"]].map(([v, l]) => h("option", { value: v }, l)));
  const pair = h("button", { class: "btn primary", onclick: async () => {
    const r = await req("devices.pair", { scope: scopeSel.value, label: "phone" });
    pairBox.replaceChildren(
      h("img", { class: "qr", src: r.qr, alt: "Pairing QR code" }),
      h("div", { class: "mono", text: `Code ${r.code}` }),
      h("div", { class: "caption", text: r.url }),
      r.urls.length ? null : h("p", { class: "notice warn", text: "VESYRA is listening on this computer only, so a phone can't reach it. Restart with `vesyra --lan --tls`, or put it behind Tailscale." }),
      r.insecureLan ? h("p", { class: "notice warn", text: "This link is plain HTTP on your network. Prefer `--tls` or Tailscale so your session cookie is encrypted." }) : null,
      h("p", { class: "caption", text: "Single use. Expires in a few minutes." }),
    );
  } }, "Pair a new device");
  const rows = list.map((d) => h("div", { class: "list-item" },
    h("span", {}, d.name, h("small", { text: `${d.scope} · last seen ${fmt.ago(d.lastSeenAt)}${d.id === S.device.id ? " · this device" : ""}` })),
    h("span", { class: "row" },
      d.id !== S.device.id ? h("select", { "aria-label": "Access", onchange: (e) => act("devices.scope", { id: d.id, scope: e.target.value }, "Updated") },
        ["full", "approve", "read"].map((s) => h("option", { value: s, selected: s === d.scope }, s))) : null,
      d.id !== S.device.id ? h("button", { class: "btn danger sm", onclick: async (e) => { await act("devices.revoke", { id: d.id }, "Revoked"); e.target.closest(".list-item").remove(); } }, "Revoke") : null,
    )));
  return h("div", { class: "stack" },
    h("div", { class: "row" }, h("div", { class: "grow" }, scopeSel), pair),
    pairBox,
    h("div", { class: "list" }, rows),
  );
}

async function usagePane() {
  const r = await req("usage.summary", { days: 14 });
  const days = Object.entries(r.byDay).sort((a, b) => b[0].localeCompare(a[0]));
  const row = (label, t) => h("tr", {},
    h("td", { text: label }),
    h("td", { text: fmt.n(t.input + t.cacheWrite) }),
    h("td", { text: fmt.n(t.cacheRead) }),
    h("td", { text: fmt.n(t.output) }),
    h("td", { text: fmt.usd(t.costUsd) }),
    h("td", { class: "saved-total", text: fmt.n(t.savedSlim + t.savedCache) }));
  const head = h("tr", {}, ["Day", "Fresh in", "Cached", "Out", "Cost", "Saved"].map((x) => h("th", { text: x })));
  const tot = r.total;
  const allIn = tot.input + tot.cacheRead + tot.cacheWrite;
  return h("div", { class: "stack" },
    h("div", { class: "grid2" },
      h("div", {}, h("div", { class: "big" }, fmt.usd(tot.costUsd), h("small", { text: " last 14 days" }))),
      h("div", {}, h("div", { class: "big saved-total" }, fmt.n(tot.savedSlim + tot.savedCache), h("small", { text: " tokens saved" }))),
    ),
    allIn ? h("p", { class: "caption", text: `Agent prompt caches covered ${fmt.pct(tot.cacheRead / allIn)} of input. Answer cache: ${r.cache.entries} entries.` }) : null,
    h("table", { class: "table" }, h("thead", {}, head), h("tbody", {}, days.map(([d, t]) => row(d, t)))),
    Object.keys(r.byProvider).length ? h("table", { class: "table" }, h("thead", {}, h("tr", {}, ["Agent", "Fresh in", "Cached", "Out", "Cost", "Saved"].map((x) => h("th", { text: x })))), h("tbody", {}, Object.entries(r.byProvider).map(([p, t]) => row(providerName(p), t)))) : null,
  );
}

async function auditPane() {
  const list = await req("audit.tail", { n: 80 });
  return h("div", { class: "stack" },
    h("p", { class: "caption", text: "Hash-chained and append-only. Run `vesyra audit verify` on the computer to prove nothing was edited or removed." }),
    h("div", { class: "list" }, list.reverse().map((e) => h("div", { class: "list-item" },
      h("span", {}, e.event, h("small", { text: `${new Date(e.ts).toLocaleString()} · ${e.actor}` })),
      h("small", { class: "mono", style: { maxWidth: "50%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }, text: JSON.stringify(e.data) }),
    ))),
  );
}

// ------------------------------------------------------------------ boot

async function boot() {
  const m = location.hash.match(/pair=([0-9A-Za-z-]+)/);
  if (m) {
    S.pairCode = m[1];
    history.replaceState(null, "", location.pathname);
  }
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
  const me = await fetch("/api/me", { cache: "no-store" }).catch(() => null);
  if (me && me.ok && !S.pairCode) connect();
  else if (me && me.ok && S.pairCode) { S.pairCode = null; connect(); }
  else showPair();
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawers(); });
}

boot();
