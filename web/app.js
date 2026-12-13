// VESYRA web client. Vanilla JS, no build step, no third-party code.
// Everything renders through h() with textContent; the only innerHTML is the
// markdown renderer, which escapes all input before adding its own tags.

const $ = (sel, root = document) => root.querySelector(sel);

// Theme-aware wordmark (currentColor + accent variable), loaded once from our own origin.
// The split V uses two clip paths, so every copy on the page gets its own ids.
let WORDMARK = "";
let wmSeq = 0;
const wordmarkSvg = () => { const k = ++wmSeq; return WORDMARK.replace(/(id="|url\(#)(Lt|Rt)/g, `$1$2${k}`); };
fetch("wordmark.svg").then((r) => r.text()).then((t) => {
  if (!t.trimStart().startsWith("<svg")) return;
  WORDMARK = t;
  document.querySelectorAll(".wordmark").forEach((el) => { el.innerHTML = wordmarkSvg(); });
}).catch(() => {});
function wordmarkEl(cls = "") {
  const el = document.createElement("span");
  el.className = `wordmark ${cls}`.trim();
  el.setAttribute("role", "img");
  el.setAttribute("aria-label", "VESYRA");
  if (WORDMARK) el.innerHTML = wordmarkSvg(); else el.textContent = "VESYRA";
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
    if (typeof P !== "undefined" && P.numbers === "full") return Math.round(v).toLocaleString();
    if (v >= 1e6) return (v / 1e6).toFixed(2) + "M";
    if (v >= 1e4) return (v / 1e3).toFixed(1) + "k";
    return Math.round(v).toLocaleString();
  },
  /** Costs are tracked in USD and shown in the viewer's currency at their saved rate. */
  usd(v) {
    v = Number(v) || 0;
    const cur = (typeof P !== "undefined" && P.currency) || { code: "USD", rate: 1 };
    const x = v * (Number(cur.rate) || 1);
    const tiny = x !== 0 && Math.abs(x) < 0.01;
    try {
      return new Intl.NumberFormat(undefined, { style: "currency", currency: cur.code, minimumFractionDigits: x === 0 ? 0 : tiny ? 4 : 2, maximumFractionDigits: x === 0 ? 0 : tiny ? 4 : 2 }).format(x);
    } catch {
      return `${cur.code} ${x.toFixed(tiny ? 4 : 2)}`;
    }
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
  user: null,
  manager: false,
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
const SKINS = {
  flight: { name: "Flight Deck", desc: "Navy cockpit glass, a magenta route line and flight-strip threads.", dark: ["#14223A", "#0F1A2E", "#E83E8C", "#3FC8E4"], light: ["#FFFFFF", "#F3F6FA", "#C81F6E", "#0A7FA3"],
    approval: "Clearance requested", expires: (t) => `auto-deny ${t}`, today: "Spend today" },
  switch: { name: "Switchyard", desc: "Signal-box panel with pill controls, lamps and segmented tracks.", dark: ["#1A2027", "#12161B", "#7AA2FF", "#4CC27E"], light: ["#FFFFFF", "#EEF1F4", "#2457D6", "#2E9E5B"],
    approval: "Waiting at signal", expires: (t) => `auto-deny in ${t}`, today: "Spend today" },
  note: { name: "Banknote", desc: "Security-print green, Bodoni numerals and hairline ledgers.", dark: ["#122822", "#0D1F1A", "#D4B062", "#E7EEE6"], light: ["#F1F4EE", "#E6EBE3", "#B8202E", "#123F33"],
    approval: "Authorisation required", expires: (t) => `void after ${t}`, today: "Spent today" },
};
const ACCENTS = [
  ["skin", "Skin default"], ["magenta", "Magenta", "#E83E8C", "#C81F6E"], ["cyan", "Cyan", "#3FC8E4", "#0A7FA3"], ["blue", "Blue", "#7AA2FF", "#2457D6"],
  ["green", "Green", "#4CC27E", "#1F7A45"], ["amber", "Amber", "#F5B700", "#8A6500"], ["red", "Red", "#F0524F", "#C42B28"], ["violet", "Violet", "#A98BFF", "#6A4BD6"], ["mono", "Ink"],
];
const CURRENCIES = [["USD", 1], ["AED", 3.6725], ["EUR", 0.92], ["GBP", 0.79], ["INR", 84], ["SAR", 3.75], ["JPY", 150], ["CAD", 1.37], ["AUD", 1.52], ["SGD", 1.34]];
const DEFAULT_PREFS = {
  skin: "flight", theme: "system", accent: "skin", accentCustom: "#E83E8C",
  corners: "skin", uiFont: "skin", font: "m", codeSize: "m", density: "comfortable", width: "normal",
  msgStyle: "document", contrast: "normal", motion: "system",
  sidebar: true, sideWidth: "normal", meter: true, meterSide: "right",
  grouping: "recent", threadCost: true, threadSub: true,
  sendKey: "enter", estimate: true,
  currency: { code: "USD", rate: 1 }, numbers: "compact",
  sound: false,
  widgets: Object.keys(WIDGETS).map((id) => ({ id, on: id !== "agents" })),
  topbar: { mode: true, agent: true, auto: true, diff: true },
  transcript: { tools: "collapsed", turnStats: true, timestamps: false, infoNotices: true },
  browserModel: { model: "", autoload: false },
  sync: true,
  updatedAt: 0,
};
// Kept on each device even when preferences sync to the account.
const LOCAL_ONLY = ["browserModel", "sync"];
function mergePrefs(p) {
  p = p && typeof p === "object" ? p : {};
  const merged = { ...structuredClone(DEFAULT_PREFS), ...p,
    topbar: { ...DEFAULT_PREFS.topbar, ...(p.topbar || {}) },
    transcript: { ...DEFAULT_PREFS.transcript, ...(p.transcript || {}) },
    browserModel: { ...DEFAULT_PREFS.browserModel, ...(p.browserModel || {}) },
    currency: { ...DEFAULT_PREFS.currency, ...(p.currency || {}) } };
  if (!SKINS[merged.skin]) merged.skin = "flight";
  // Older builds stored accent names that no longer exist.
  if (!ACCENTS.some(([id]) => id === merged.accent) && merged.accent !== "custom") merged.accent = "skin";
  const known = (Array.isArray(p.widgets) ? p.widgets : []).filter((w) => WIDGETS[w.id]);
  for (const id of Object.keys(WIDGETS)) if (!known.some((w) => w.id === id)) known.push({ id, on: DEFAULT_PREFS.widgets.find((w) => w.id === id).on });
  merged.widgets = known;
  return merged;
}
function loadPrefs() {
  try { return mergePrefs(JSON.parse(localStorage.getItem("vesyra.prefs") || "{}")); } catch { return mergePrefs({}); }
}
let P = loadPrefs();
let prefsSyncTimer = null;
function savePrefs({ sync = true } = {}) {
  P.updatedAt = Date.now();
  try { localStorage.setItem("vesyra.prefs", JSON.stringify(P)); } catch { /* private mode */ }
  applyPrefs();
  if (sync && P.sync && S.user) {
    clearTimeout(prefsSyncTimer);
    prefsSyncTimer = setTimeout(() => { req("account.prefs", { prefs: syncablePrefs() }).catch(() => {}); }, 900);
  }
}
function syncablePrefs() {
  const out = structuredClone(P);
  for (const k of LOCAL_ONLY) delete out[k];
  return out;
}
/** Take the account's copy when it is newer than this device's. */
function adoptRemotePrefs(remote) {
  if (!remote || !P.sync || !(Number(remote.updatedAt) > Number(P.updatedAt || 0))) return false;
  const keep = Object.fromEntries(LOCAL_ONLY.map((k) => [k, P[k]]));
  P = mergePrefs({ ...remote, ...keep });
  try { localStorage.setItem("vesyra.prefs", JSON.stringify(P)); } catch { /* private mode */ }
  applyPrefs();
  return true;
}

const darkQuery = window.matchMedia("(prefers-color-scheme: dark)");
const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
const resolvedMode = () => (P.theme === "system" ? (darkQuery.matches ? "dark" : "light") : P.theme);
function inkOn(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex || "");
  if (!m) return "#ffffff";
  const n = parseInt(m[1], 16);
  const lin = (c) => { c /= 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
  const L = 0.2126 * lin((n >> 16) & 255) + 0.7152 * lin((n >> 8) & 255) + 0.0722 * lin(n & 255);
  return L > 0.36 ? "#0B1220" : "#FFFFFF";
}
function applyPrefs() {
  const r = document.documentElement;
  const mode = resolvedMode();
  Object.assign(r.dataset, {
    skin: P.skin, mode, corners: P.corners, uifont: P.uiFont, font: P.font, code: P.codeSize,
    density: P.density, width: P.width, msg: P.msgStyle, side: P.sideWidth, contrast: P.contrast,
    motion: P.motion === "system" ? (motionQuery.matches ? "reduce" : "full") : P.motion,
  });
  r.style.removeProperty("--signal");
  r.style.removeProperty("--signal-ink");
  const preset = ACCENTS.find(([id]) => id === P.accent);
  if (P.accent === "custom" && /^#[0-9a-f]{6}$/i.test(P.accentCustom)) {
    r.style.setProperty("--signal", P.accentCustom);
    r.style.setProperty("--signal-ink", inkOn(P.accentCustom));
  } else if (P.accent === "mono") {
    r.style.setProperty("--signal", "var(--ink)");
    r.style.setProperty("--signal-ink", "var(--bg)");
  } else if (preset && preset[2]) {
    const hex = mode === "dark" ? preset[2] : preset[3];
    r.style.setProperty("--signal", hex);
    r.style.setProperty("--signal-ink", inkOn(hex));
  }
  const bg = getComputedStyle(r).getPropertyValue("--bg").trim();
  document.querySelectorAll('meta[name="theme-color"]').forEach((m) => { m.setAttribute("content", bg || "#0F1A2E"); m.removeAttribute("media"); });
  const shell = document.querySelector(".shell");
  if (shell) {
    shell.classList.toggle("no-side", !P.sidebar);
    shell.classList.toggle("no-meter", !P.meter);
    shell.classList.toggle("meter-left", P.meterSide === "left");
  }
}
darkQuery.addEventListener?.("change", () => { if (P.theme === "system") applyPrefs(); });
motionQuery.addEventListener?.("change", () => { if (P.motion === "system") applyPrefs(); });
applyPrefs();
const skin = () => SKINS[P.skin] || SKINS.flight;

/** A short two-note chime for approvals. Off unless turned on in Customize. */
let audioCtx = null;
function chime() {
  if (!P.sound) return;
  try {
    audioCtx ??= new (window.AudioContext || window.webkitAudioContext)();
    const t0 = audioCtx.currentTime;
    [[880, 0], [660, 0.14]].forEach(([f, d]) => {
      const o = audioCtx.createOscillator();
      const g = audioCtx.createGain();
      o.type = "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + d);
      g.gain.exponentialRampToValueAtTime(0.09, t0 + d + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + d + 0.16);
      o.connect(g).connect(audioCtx.destination);
      o.start(t0 + d);
      o.stop(t0 + d + 0.18);
    });
  } catch { /* audio blocked */ }
}

const full = () => S.device?.scope === "full";
const isManager = () => !!S.manager;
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
      S.user = m.user || null;
      S.manager = !!m.manager;
      adoptRemotePrefs(m.prefs);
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
      if (canApprove()) chime();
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

// ------------------------------------------------------------------ sign in, create account, pair

const AUTH = { tab: null, codes: {}, status: null };

function showPair(message) {
  showAuth(S.pairCode ? "pair" : null, message);
}

/** Rough strength: length dominates, variety helps, repeats and common words hurt. 0 to 4. */
function pwScore(pw, min) {
  if (!pw) return 0;
  let s = pw.length >= min ? 2 : pw.length >= 8 ? 1 : 0;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((r) => r.test(pw)).length;
  if (pw.length >= min + 4) s++;
  if (kinds >= 3 || /\s/.test(pw.trim())) s++;
  if (/^(.)\1+$/.test(pw) || /password|qwerty|12345|letmein/i.test(pw)) s = Math.min(s, 1);
  return Math.max(pw.length ? 1 : 0, Math.min(4, s));
}

function passwordField(label, { autocomplete = "current-password", min = 0, meter = false } = {}) {
  const input = h("input", { type: "password", autocomplete, maxlength: 256, required: true, "aria-label": label });
  const toggle = h("button", { type: "button", class: "btn ghost sm", "aria-label": "Show password", onclick: () => {
    const show = input.type === "password";
    input.type = show ? "text" : "password";
    toggle.textContent = show ? "Hide" : "Show";
    toggle.setAttribute("aria-label", show ? "Hide password" : "Show password");
  } }, "Show");
  const bar = meter ? h("div", { class: "meter-pw", "data-score": "0", "aria-hidden": "true" }, h("i"), h("i"), h("i"), h("i")) : null;
  const hint = meter ? h("small", { text: `At least ${min} characters. A short sentence you can remember works well.` }) : null;
  if (meter) input.addEventListener("input", () => {
    const sc = pwScore(input.value, min);
    bar.dataset.score = String(sc);
    hint.textContent = input.value.length && input.value.length < min ? `${min - input.value.length} more characters` : sc >= 3 ? "Strong" : input.value ? "Longer is stronger" : `At least ${min} characters. A short sentence you can remember works well.`;
  });
  return { input, el: h("label", { class: "field" }, h("span", { text: label }), h("div", { class: "pw-wrap" }, input, toggle), bar, hint) };
}

async function authPost(path, body) {
  const r = await fetch(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(j.error || "Request failed"); e.data = j; throw e; }
  return j;
}

function enterApp() {
  for (const k of Object.keys(AUTH.codes)) delete AUTH.codes[k];
  S.pairCode = null;
  const app = $("#app");
  app.replaceChildren(h("div", { class: "boot-mark" }));
  app.className = "boot";
  connect();
}

async function showAuth(tab, message) {
  ws = null;
  const app = $("#app");
  app.className = "";
  if (!AUTH.status) {
    try { AUTH.status = await (await fetch("/api/auth/status", { cache: "no-store" })).json(); } catch { AUTH.status = { hasOwner: true, minLength: 12 }; }
  }
  const st = AUTH.status;
  AUTH.tab = tab || AUTH.tab || (S.pairCode ? "pair" : AUTH.codes.reset ? "reset" : AUTH.codes.invite || !st.hasOwner ? "signup" : "signin");
  const err = h("div", { class: "err", role: "alert" }, message || "");
  const cardBody = h("div", { class: "auth-form" });
  const tabs = [["signin", "Sign in"], ["signup", "Create account"], ["pair", "Pair device"]];
  const tabBar = h("div", { class: "auth-tabs", role: "tablist" });
  const heading = h("h1");
  const lead = h("p");

  const busy = (btn, on, label) => { btn.disabled = on; if (label) btn.textContent = label; };

  function render() {
    err.textContent = err.dataset.keep ? err.textContent : "";
    delete err.dataset.keep;
    tabBar.replaceChildren(...tabs.map(([id, label]) => h("button", { type: "button", role: "tab", "aria-selected": AUTH.tab === id || (AUTH.tab === "reset" && id === "signin") ? "true" : "false", onclick: () => { AUTH.tab = id; render(); } }, label)));
    if (AUTH.tab === "signin") renderSignin();
    else if (AUTH.tab === "signup") renderSignup();
    else if (AUTH.tab === "reset") renderReset();
    else renderPairForm();
  }

  function renderSignin(needTotp = false, keep = {}) {
    heading.textContent = "Sign in";
    lead.textContent = st.hasOwner ? "Use your VESYRA account on this computer." : "No accounts exist yet. Create the owner account first, or pair with a code.";
    const user = h("input", { autocomplete: "username", autocapitalize: "none", spellcheck: "false", maxlength: 32, required: true, value: keep.username || "", "aria-label": "Username" });
    const pw = passwordField("Password");
    if (keep.password) pw.input.value = keep.password;
    const totp = h("input", { class: "code-input", inputmode: "numeric", autocomplete: "one-time-code", maxlength: 12, placeholder: "123456", "aria-label": "Authenticator code" });
    const btn = h("button", { class: "btn accent block", type: "submit" }, needTotp ? "Verify and sign in" : "Sign in");
    const form = h("form", { class: "auth-form", onsubmit: async (e) => {
      e.preventDefault();
      busy(btn, true, "Checking...");
      err.textContent = "";
      try {
        await authPost("/api/auth/login", { username: user.value, password: pw.input.value, totp: needTotp ? totp.value : undefined });
        enterApp();
      } catch (e2) {
        if (e2.data?.needTotp && !needTotp) { renderSignin(true, { username: user.value, password: pw.input.value }); return; }
        err.textContent = e2.message;
        busy(btn, false, needTotp ? "Verify and sign in" : "Sign in");
      }
    } },
      h("label", { class: "field" }, h("span", { text: "Username" }), user),
      pw.el,
      needTotp ? h("label", { class: "field" }, h("span", { text: "Code from your authenticator app" }), totp, h("small", { text: "Lost your phone? Enter one of your recovery codes instead." })) : null,
      err, btn,
      h("button", { type: "button", class: "linkish", onclick: () => { AUTH.tab = "reset"; render(); } }, "Forgot your password?"));
    cardBody.replaceChildren(form);
    (needTotp ? totp : keep.username ? pw.input : user).focus();
  }

  function renderSignup() {
    const owner = !st.hasOwner;
    heading.textContent = owner ? "Create the owner account" : "Create your account";
    lead.textContent = owner
      ? "The owner manages people, devices and settings. Paste the setup code printed in the terminal where VESYRA is running."
      : "You need an invite code from the owner or an admin of this VESYRA.";
    const code = h("input", { class: "code-input", maxlength: 16, autocomplete: "off", autocapitalize: "characters", spellcheck: "false", required: true, value: AUTH.codes.invite || AUTH.codes.setup || "", placeholder: "XXXXXXXXXXXX", "aria-label": owner ? "Setup code" : "Invite code" });
    const name = h("input", { autocomplete: "name", maxlength: 48, placeholder: "Athul", "aria-label": "Display name" });
    const user = h("input", { autocomplete: "username", autocapitalize: "none", spellcheck: "false", maxlength: 32, required: true, pattern: "[a-z0-9][a-z0-9._\\-]{2,31}", placeholder: "lowercase, 3 to 32", "aria-label": "Username" });
    user.addEventListener("input", () => { const v = user.value.toLowerCase().replace(/[^a-z0-9._-]/g, ""); if (v !== user.value) user.value = v; });
    const pw = passwordField("Password", { autocomplete: "new-password", min: st.minLength || 12, meter: true });
    const pw2 = passwordField("Confirm password", { autocomplete: "new-password" });
    const btn = h("button", { class: "btn accent block", type: "submit" }, owner ? "Create owner account" : "Create account");
    const form = h("form", { class: "auth-form", onsubmit: async (e) => {
      e.preventDefault();
      err.textContent = "";
      if (pw.input.value !== pw2.input.value) { err.textContent = "The passwords don't match."; pw2.input.focus(); return; }
      busy(btn, true, "Creating...");
      try {
        await authPost("/api/auth/signup", { code: code.value, displayName: name.value, username: user.value, password: pw.input.value });
        enterApp();
      } catch (e2) {
        err.textContent = e2.message;
        busy(btn, false, owner ? "Create owner account" : "Create account");
      }
    } },
      h("label", { class: "field" }, h("span", { text: owner ? "Setup code" : "Invite code" }), code),
      h("div", { class: "grid2" },
        h("label", { class: "field" }, h("span", { text: "Your name" }), name),
        h("label", { class: "field" }, h("span", { text: "Username" }), user)),
      pw.el, pw2.el, err, btn,
      h("p", { class: "caption", text: owner ? "Lost the code? Run `vesyra setup-code` on that computer." : "Already have an account? Use Sign in." }));
    cardBody.replaceChildren(form);
    (code.value ? name : code).focus();
  }

  function renderReset() {
    heading.textContent = "Reset your password";
    lead.textContent = "On the computer running VESYRA, run `vesyra reset-password <username>` and paste the code here. A reset also turns off two-step sign-in.";
    const user = h("input", { autocomplete: "username", autocapitalize: "none", spellcheck: "false", maxlength: 32, required: true, "aria-label": "Username" });
    const code = h("input", { class: "code-input", maxlength: 16, required: true, value: AUTH.codes.reset || "", placeholder: "XXXXXXXXXXXX", "aria-label": "Reset code" });
    const pw = passwordField("New password", { autocomplete: "new-password", min: st.minLength || 12, meter: true });
    const btn = h("button", { class: "btn accent block", type: "submit" }, "Set password and sign in");
    const form = h("form", { class: "auth-form", onsubmit: async (e) => {
      e.preventDefault();
      busy(btn, true, "Saving...");
      err.textContent = "";
      try {
        await authPost("/api/auth/reset", { username: user.value, code: code.value, password: pw.input.value });
        enterApp();
      } catch (e2) { err.textContent = e2.message; busy(btn, false, "Set password and sign in"); }
    } },
      h("label", { class: "field" }, h("span", { text: "Username" }), user),
      h("label", { class: "field" }, h("span", { text: "Reset code" }), code),
      pw.el, err, btn,
      h("button", { type: "button", class: "linkish", onclick: () => { AUTH.tab = "signin"; render(); } }, "Back to sign in"));
    cardBody.replaceChildren(form);
    user.focus();
  }

  function renderPairForm() {
    heading.textContent = "Pair this device";
    lead.textContent = "No account needed. Enter the code printed by `vesyra` in the terminal, or scan its QR code. Codes work once and expire in minutes.";
    const code = h("input", { class: "code-input", maxlength: 14, autocomplete: "one-time-code", inputmode: "text", "aria-label": "Pairing code", value: S.pairCode || "", placeholder: "XXXXXXXXXX" });
    const name = h("input", { value: deviceName(), maxlength: 48, "aria-label": "Device name" });
    const btn = h("button", { class: "btn accent block", type: "submit" }, "Pair this device");
    const form = h("form", { class: "auth-form", onsubmit: async (e) => {
      e.preventDefault();
      busy(btn, true, "Pairing...");
      err.textContent = "";
      try {
        await authPost("/api/pair", { code: code.value, name: name.value });
        enterApp();
      } catch (e2) { err.textContent = e2.message; busy(btn, false, "Pair this device"); }
    } },
      h("label", { class: "field" }, h("span", { text: "Pairing code" }), code),
      h("label", { class: "field" }, h("span", { text: "Name this device" }), name),
      err, btn,
      h("p", { class: "caption", text: "Lost the code? Run `vesyra pair` on the computer running VESYRA." }));
    cardBody.replaceChildren(form);
    if (S.pairCode) form.requestSubmit(); else code.focus();
  }

  const secure = location.protocol === "https:" || ["localhost", "127.0.0.1", "[::1]"].includes(location.hostname);
  const pf = (state, title, detail) => h("div", { class: "pf-row" }, h("span", { class: `pf-mark ${state}`, "aria-label": state === "ok" ? "Done" : state === "warn" ? "Check" : "To do" }), h("b", { text: title }), h("small", { text: detail }));
  const side = h("aside", { class: "auth-side on-photo", "aria-label": "Status" },
    h("div", { class: "brand-block" },
      wordmarkEl("xl"),
      h("p", { class: "lede", text: "Virtual Execution, Security & Yield Routing Assistant. Every coding agent on this computer, metered and approved from one place." })),
    h("div", { class: "preflight" },
      h("h2", { text: "Pre-flight" }),
      pf("ok", "VESYRA is answering", st.version ? `Version ${st.version} on ${location.host}` : location.host),
      secure
        ? pf("ok", location.protocol === "https:" ? "Encrypted connection" : "Local connection", location.protocol === "https:" ? "HTTPS. Your session cookie never travels in clear text." : "This page is served from this computer only.")
        : pf("warn", "Unencrypted network link", "Restart with `vesyra --lan --tls`, or use Tailscale, before signing in from another device."),
      st.hasOwner
        ? pf("ok", "Owner account exists", "New people join with an invite code from the owner or an admin.")
        : pf("", "Owner account not created", "Use the setup code printed in the terminal, under Create account."),
      pf("ok", "Locked-down sessions", "Passwords are hashed with scrypt. Repeated failures lock sign-in for 15 minutes. Two-step codes are supported.")),
    h("div", {},
      h("p", { class: "fine", text: "Nothing on this page leaves your computer. VESYRA has no cloud account." }),
      h("p", { class: "photo-credit", text: { flight: "Photo: Quentin Krattiger, Pexels", switch: "Photo: Pixabay, Pexels", note: "Photo: Pixabay, Pexels" }[P.skin] || "" })));
  const card = h("div", { class: "auth-card" },
    h("div", { class: "brand mobile-only" }, wordmarkEl("lg")),
    tabBar, h("div", { class: "stack" }, heading, lead), cardBody);
  app.replaceChildren(h("div", { class: "auth" }, side, h("main", { class: "auth-main" }, card)));
  if (message) err.dataset.keep = "1";
  render();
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

function threadGroups(threads, waitingIn) {
  const statusOf = (t) => (waitingIn.has(t.id) ? "waiting" : t.status);
  if (P.grouping === "project") {
    const by = new Map();
    for (const t of threads) {
      const key = t.projectRoot || t.baseCwd || t.cwd;
      if (!by.has(key)) by.set(key, []);
      by.get(key).push(t);
    }
    return [...by.entries()].map(([root, list]) => ({ label: root.split(/[\\/]/).filter(Boolean).pop() || root, title: root, list }));
  }
  if (P.grouping === "status") {
    const order = [["waiting", "Needs you"], ["running", "Working"], ["error", "Failed"], ["idle", "Idle"]];
    return order.map(([st, label]) => ({ label, list: threads.filter((t) => (st === "idle" ? !["waiting", "running", "error"].includes(statusOf(t)) : statusOf(t) === st)) })).filter((g) => g.list.length);
  }
  return [{ label: null, list: threads }];
}

function renderSide() {
  if (!els.side) return;
  const threads = [...S.threads.values()].filter((t) => !t.archived).sort((a, b) => b.updatedAt - a.updatedAt);
  const waitingIn = new Set([...S.approvals.values()].map((a) => a.threadId));
  const item = (t) => {
    const status = waitingIn.has(t.id) ? "waiting" : t.status;
    const tok = t.totals.input + t.totals.output + t.totals.cacheRead;
    return h("button", {
      class: "thread-item", "data-status": status, "aria-current": t.id === S.current ? "true" : "false",
      onclick: () => { openThread(t.id); closeDrawers(); },
    },
      h("span", { class: `dot ${status}`, title: status }),
      h("span", { class: "t-title", text: t.title }),
      P.threadCost ? h("span", { class: "t-cost", text: t.totals.costUsd ? fmt.usd(t.totals.costUsd) : tok ? fmt.n(tok) : "" }) : h("span"),
      P.threadSub || status === "waiting" ? h("span", { class: "t-sub", text: status === "waiting" ? `Needs you · ${providerName(t.provider)}` : `${providerName(t.provider)} · ${modeLabel(t.mode)}${status === "running" ? " · working" : ""}` }) : null,
    );
  };
  const groups = threadGroups(threads, waitingIn);
  const initials = (S.user?.displayName || S.device?.name || "?").split(/\s+/).map((w) => w[0]).join("").slice(0, 2).toUpperCase();
  els.side.replaceChildren(
    h("div", { class: "side-head" },
      h("div", { class: "brand" }, wordmarkEl()),
      h("button", { class: "btn ghost sm mobile-only", onclick: closeDrawers, "aria-label": "Close" }, "Close"),
    ),
    h("div", { class: "side-actions" },
      full() ? h("button", { class: "btn primary", onclick: newThreadDialog }, "New thread") : h("div", { class: "chip amber", text: S.device?.scope === "approve" ? "Approvals only" : "View only" }),
    ),
    h("nav", { class: "thread-list", "aria-label": "Threads" },
      threads.length
        ? groups.map((g) => [g.label ? h("div", { class: "t-group", title: g.title || g.label }, h("span", { text: g.label }), h("span", { text: String(g.list.length) })) : null, g.list.map(item)])
        : h("p", { class: "caption", style: { padding: "8px" }, text: full() ? "No threads yet. Start one in any folder." : "No threads yet." }),
    ),
    h("div", { class: "side-foot" },
      h("button", { class: "btn ghost sm who-chip", title: S.user ? `Signed in as ${S.user.username} (${S.user.role})` : `Paired device: ${S.device?.name}`, onclick: () => settingsDialog(S.user ? "Account" : "Devices") },
        h("b", { text: initials }), h("span", { text: S.user ? S.user.displayName : S.device?.name || "" })),
      h("span", { class: "row" },
        h("span", { class: "num", title: "Spend today", text: S.today ? fmt.usd(S.today.costUsd) : "" }),
        h("button", { class: "btn ghost sm", onclick: settingsDialog }, "Settings")),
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
    h("div", { class: "hero-photo on-photo", "aria-hidden": "true" }, wordmarkEl("xl")),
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
    ...list.map((a) => h("section", { class: "approval", "aria-label": skin().approval },
      h("div", { class: "approval-head" }, h("span", { class: "approval-kicker", text: skin().approval }), h("span", { class: "num", "data-exp": a.expiresAt })),
      h("div", { class: "act", text: a.kind === "bash" ? `${a.tool} wants to run` : a.kind === "write" ? `${a.tool} wants to change` : a.kind === "read" ? `${a.tool} wants to read` : `${a.tool} needs approval` }),
      h("code", { text: a.summary }),
      h("div", { class: "why", text: a.reason }),
      canApprove() ? h("div", { class: "approval-actions" },
        h("button", { class: "btn danger", onclick: () => act("approval.resolve", { id: a.id, decision: "deny" }) }, "Deny"),
        h("button", { class: "btn go", onclick: () => act("approval.resolve", { id: a.id, decision: "allow" }) }, "Allow once"),
        h("button", { class: "btn", onclick: () => act("approval.resolve", { id: a.id, decision: "allow-thread" }), title: a.kind === "write" ? "Allow all edits inside this workspace for this thread" : "Allow this exact command again in this thread" }, a.kind === "write" ? "Allow edits in thread" : "Always in thread"),
      ) : h("div", { class: "caption", text: "This device can only view." }),
      h("span", { class: "serial", "aria-hidden": "true", text: `No. VSR ${String(parseInt(String(a.id).replace(/[^0-9a-f]/gi, "").slice(0, 6) || "0", 16) % 1000000).padStart(6, "0")}` }),
    )),
    others.length ? h("button", { class: "approval others", onclick: () => openThread(others[0].threadId) }, `${others.length} approval${others.length > 1 ? "s" : ""} waiting in other threads: ${others[0].threadTitle}`) : null,
  );
  clearInterval(approvalTick);
  if (S.approvals.size) {
    const tick = () => document.querySelectorAll("[data-exp]").forEach((el) => {
      const s = Math.max(0, Math.round((Number(el.dataset.exp) - Date.now()) / 1000));
      el.textContent = skin().expires(`${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`);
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
  const ta = h("textarea", { rows: 1, placeholder: window.matchMedia("(max-width: 520px)").matches ? "Message the agent" : `Message the agent. ${P.sendKey === "mod" ? "Ctrl+Enter to send. " : ""}/help for commands`, "aria-label": "Message" });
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
    if (!text.trim() || !P.estimate) { est.textContent = ""; est.className = ""; return; }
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
    if (e.key !== "Enter" || e.isComposing) return;
    const mod = e.ctrlKey || e.metaKey;
    const send = P.sendKey === "mod" ? mod : !e.shiftKey && !mod && window.matchMedia("(pointer: fine)").matches;
    if (send) {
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
    if (P.skin === "flight" && budget) {
      // Flight Deck reads spend off a dial: a 240 degree arc with quarter ticks.
      const NS = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(NS, "svg");
      svg.setAttribute("viewBox", "0 0 200 145");
      svg.setAttribute("aria-hidden", "true");
      const R = 80, cx = 100, cy = 95, a0 = 150, sweep = 240;
      const pt = (deg, r = R) => [cx + r * Math.cos((deg * Math.PI) / 180), cy + r * Math.sin((deg * Math.PI) / 180)];
      const arc = (from, to) => { const [x1, y1] = pt(from); const [x2, y2] = pt(to); return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${R} ${R} 0 ${to - from > 180 ? 1 : 0} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`; };
      const path = (d, cls, w) => { const e = document.createElementNS(NS, "path"); e.setAttribute("d", d); e.setAttribute("class", cls); e.setAttribute("fill", "none"); e.setAttribute("stroke-width", String(w)); e.setAttribute("stroke-linecap", "butt"); return e; };
      svg.append(path(arc(a0, a0 + sweep), "g-track", 12));
      if (bud > 0) svg.append(path(arc(a0, a0 + Math.max(1.5, sweep * bud)), `g-fill ${bud > 0.95 ? "red" : bud > 0.8 ? "amber" : ""}`, 12));
      for (let i = 0; i <= 4; i++) {
        const deg = a0 + (sweep * i) / 4;
        const [x1, y1] = pt(deg, R + 9);
        const [x2, y2] = pt(deg, R + 15);
        svg.append(path(`M ${x1.toFixed(2)} ${y1.toFixed(2)} L ${x2.toFixed(2)} ${y2.toFixed(2)}`, "g-tick", 2));
      }
      return h("div", { class: "stack" },
        h("h3", { text: skin().today }),
        h("div", { class: "gauge", role: "img", "aria-label": `${fmt.usd(today.costUsd)} of ${fmt.usd(budget)} daily budget` }, svg,
          h("div", { class: "g-read" }, h("div", { class: "big", text: fmt.usd(today.costUsd) }), h("div", { class: "caption", text: `of ${fmt.usd(budget)} · ${fmt.pct(bud)}` }))),
        h("div", { class: "caption" }, `${today.turns} turns · ${fmt.n(today.input + today.cacheRead + today.cacheWrite)} in · ${fmt.n(today.output)} out`));
    }
    return h("div", { class: "stack" },
      h("h3", { text: skin().today }),
      h("div", { class: "big" }, fmt.usd(today.costUsd), h("small", { text: budget ? ` of ${fmt.usd(budget)}` : "" })),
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

function customizePane() {
  const wrap = h("div", { class: "stack" });
  const rerender = (feed) => { savePrefs(); renderTop(); renderMeter(); renderSide(); if (feed && S.current) openThread(S.current); paint(); };
  const segOf = (value, opts, set, feed) => h("div", { class: "seg" }, opts.map(([v, l, tip]) => h("button", { type: "button", title: tip, "aria-pressed": value === v ? "true" : "false", onclick: () => { set(v); rerender(feed); } }, l)));
  const check = (label, value, set, feed) => h("label", { class: "check" }, h("input", { type: "checkbox", checked: value, onchange: (e) => { set(e.target.checked); rerender(feed); } }), label);
  const field = (title, ...kids) => h("div", { class: "field" }, h("span", { text: title }), ...kids);
  const group = (title, ...kids) => h("section", { class: "stack" }, h("h3", { class: "section-title", text: title }), ...kids);
  const mode = resolvedMode();

  function paint() {
    const accentButtons = ACCENTS.map(([id, label, dark, light]) => h("button", {
      type: "button", class: `swatch ${id === "skin" ? "skin-default" : ""}`, title: label, "aria-label": `${label} accent`,
      "aria-pressed": P.accent === id ? "true" : "false",
      style: id === "skin" ? undefined : { background: id === "mono" ? "var(--ink)" : mode === "dark" ? dark : light },
      onclick: () => { P.accent = id; rerender(); },
    }));
    const picker = h("input", { type: "color", value: P.accentCustom, "aria-label": "Custom accent colour", title: "Custom colour",
      oninput: (e) => { P.accentCustom = e.target.value; P.accent = "custom"; savePrefs(); },
      onchange: () => rerender() });
    const curSel = h("select", { "aria-label": "Currency", onchange: (e) => { const c = CURRENCIES.find(([k]) => k === e.target.value); P.currency = { code: c[0], rate: c[1] }; rerender(); } },
      CURRENCIES.map(([code]) => h("option", { value: code, selected: P.currency.code === code }, code)));
    const rate = h("input", { type: "number", min: "0.0001", step: "0.0001", value: P.currency.rate, "aria-label": "Rate per US dollar", disabled: P.currency.code === "USD",
      onchange: (e) => { const v = Number(e.target.value); if (v > 0) { P.currency.rate = v; rerender(); } } });

    wrap.replaceChildren(
      group("Skin",
        h("div", { class: "skins" }, Object.entries(SKINS).map(([id, k]) => {
          const c = mode === "dark" ? k.dark : k.light;
          return h("button", { type: "button", class: "skin-opt", "aria-pressed": P.skin === id ? "true" : "false", onclick: () => { P.skin = id; rerender(); } },
            h("span", { class: "skin-swatch", "data-skin": id, "aria-hidden": "true" },
              [c[1], c[0], c[2], c[3]].map((col) => h("i", { style: { background: col } }))),
            h("strong", { text: k.name }), h("small", { text: k.desc }));
        }))),
      group("Colour",
        h("div", { class: "grid2" },
          field("Mode", segOf(P.theme, [["system", "System"], ["dark", "Dark"], ["light", "Light"]], (v) => { P.theme = v; })),
          field("Contrast", segOf(P.contrast, [["normal", "Normal"], ["high", "High"]], (v) => { P.contrast = v; })),
          field("Accent", h("div", { class: "swatches" }, accentButtons, h("label", { class: "row", title: "Pick any colour" }, picker, h("span", { class: "caption", text: P.accent === "custom" ? P.accentCustom.toUpperCase() : "Custom" })))),
          field("Corners", segOf(P.corners, [["skin", "Skin"], ["sharp", "Sharp"], ["soft", "Soft"], ["round", "Round"]], (v) => { P.corners = v; })),
        )),
      group("Type",
        h("div", { class: "grid2" },
          field("Interface font", segOf(P.uiFont, [["skin", "Skin font", "B612, Overpass or Public Sans, per skin"], ["system", "System"], ["hyperlegible", "Hyperlegible", "Atkinson Hyperlegible, designed for low vision"]], (v) => { P.uiFont = v; })),
          field("Text size", segOf(P.font, [["s", "S"], ["m", "M"], ["l", "L"], ["xl", "XL"]], (v) => { P.font = v; })),
          field("Code size", segOf(P.codeSize, [["s", "S"], ["m", "M"], ["l", "L"]], (v) => { P.codeSize = v; })),
          field("Numbers", segOf(P.numbers, [["compact", "Compact (12.4k)"], ["full", "Full (12,400)"]], (v) => { P.numbers = v; }, true)),
        )),
      group("Layout",
        h("div", { class: "grid2" },
          field("Density", segOf(P.density, [["compact", "Compact"], ["comfortable", "Comfortable"], ["spacious", "Spacious"]], (v) => { P.density = v; })),
          field("Conversation width", segOf(P.width, [["narrow", "Narrow"], ["normal", "Normal"], ["wide", "Wide"], ["full", "Full"]], (v) => { P.width = v; })),
          field("Messages", segOf(P.msgStyle, [["document", "Document"], ["bubbles", "Bubbles"]], (v) => { P.msgStyle = v; })),
          field("Thread list width", segOf(P.sideWidth, [["narrow", "Narrow"], ["normal", "Normal"], ["wide", "Wide"]], (v) => { P.sideWidth = v; })),
          field("Panels (desktop)",
            check("Show thread list", P.sidebar, (v) => { P.sidebar = v; }),
            check("Show meter panel", P.meter, (v) => { P.meter = v; }),
            check("Meter panel on the left", P.meterSide === "left", (v) => { P.meterSide = v ? "left" : "right"; })),
          field("Header controls",
            check("Mode switch (Plan, Ask, Auto-edit)", P.topbar.mode, (v) => { P.topbar.mode = v; }),
            check("Agent picker", P.topbar.agent, (v) => { P.topbar.agent = v; }),
            check("Auto-switch chip", P.topbar.auto, (v) => { P.topbar.auto = v; }),
            check("Diff button", P.topbar.diff, (v) => { P.topbar.diff = v; })),
        )),
      group("Threads and conversation",
        h("div", { class: "grid2" },
          field("Group threads by", segOf(P.grouping, [["recent", "Recent"], ["project", "Project"], ["status", "Status"]], (v) => { P.grouping = v; })),
          field("Tool calls", segOf(P.transcript.tools, [["collapsed", "Collapsed"], ["expanded", "Expanded"], ["hidden", "Hidden"]], (v) => { P.transcript.tools = v; }, true)),
          field("Thread list",
            check("Cost next to each thread", P.threadCost, (v) => { P.threadCost = v; }),
            check("Agent and mode under each title", P.threadSub, (v) => { P.threadSub = v; })),
          field("Conversation",
            check("Token stats after each turn", P.transcript.turnStats, (v) => { P.transcript.turnStats = v; }, true),
            check("Timestamps", P.transcript.timestamps, (v) => { P.transcript.timestamps = v; }, true),
            check("Info notes (switches, handoffs, memory)", P.transcript.infoNotices, (v) => { P.transcript.infoNotices = v; }, true)),
          field("Send with", segOf(P.sendKey, [["enter", "Enter", "Shift+Enter for a new line"], ["mod", "Ctrl/Cmd+Enter", "Enter adds a new line"]], (v) => { P.sendKey = v; })),
          field("Composer", check("Live token estimate while typing", P.estimate, (v) => { P.estimate = v; })),
        )),
      group("Money",
        h("div", { class: "grid2" },
          field("Show costs in", curSel),
          field(P.currency.code === "USD" ? "Rate" : `${P.currency.code} per US dollar`, rate,
            h("small", { text: P.currency.code === "USD" ? "Agents bill in US dollars." : "Budgets stay in US dollars. Edit the rate to match today's." })),
        )),
      group("Alerts and motion",
        h("div", { class: "grid2" },
          field("Approvals",
            h("div", { class: "row" }, check("Play a chime", P.sound, (v) => { P.sound = v; if (v) chime(); }), P.sound ? h("button", { type: "button", class: "btn ghost sm", onclick: chime }, "Test") : null),
            "Notification" in window
              ? Notification.permission === "granted"
                ? h("small", { text: "Desktop notifications are on for this browser." })
                : h("button", { type: "button", class: "btn sm", onclick: async () => { const p = await Notification.requestPermission(); toast(p === "granted" ? "Notifications on" : "Notifications blocked by the browser"); paint(); } }, "Turn on desktop notifications")
              : null),
          field("Motion", segOf(P.motion, [["system", "System"], ["reduce", "Reduce"], ["full", "Full"]], (v) => { P.motion = v; })),
        )),
      group("Meter widgets",
        h("p", { class: "caption", text: "Shown in this order." }),
        h("div", { class: "list" }, P.widgets.map((w, i) => h("div", { class: "widget-row" },
          h("input", { type: "checkbox", checked: w.on, "aria-label": `Show ${WIDGETS[w.id]}`, onchange: (e) => { w.on = e.target.checked; rerender(); } }),
          h("span", { text: WIDGETS[w.id] }),
          h("span", { class: "row" },
            h("button", { class: "btn ghost sm", disabled: i === 0, "aria-label": "Move up", onclick: () => { [P.widgets[i - 1], P.widgets[i]] = [P.widgets[i], P.widgets[i - 1]]; rerender(); } }, "↑"),
            h("button", { class: "btn ghost sm", disabled: i === P.widgets.length - 1, "aria-label": "Move down", onclick: () => { [P.widgets[i + 1], P.widgets[i]] = [P.widgets[i], P.widgets[i + 1]]; rerender(); } }, "↓")))))),
      h("div", { class: "panel" },
        S.user
          ? check(`Sync these settings to ${S.user.displayName}'s account`, P.sync, (v) => { P.sync = v; })
          : h("p", { class: "caption", text: "Saved on this device. Sign in with an account to carry them to your other devices." }),
        h("div", { class: "row" },
          h("button", { class: "btn sm", type: "button", onclick: exportPrefs }, "Export"),
          h("button", { class: "btn sm", type: "button", onclick: () => importPrefs(() => rerender(true)) }, "Import"),
          h("button", { class: "btn ghost sm", type: "button", style: { marginLeft: "auto" }, onclick: () => { const keep = Object.fromEntries(LOCAL_ONLY.map((k) => [k, P[k]])); P = mergePrefs(keep); rerender(true); } }, "Reset to defaults"))),
    );
  }
  paint();
  return wrap;
}

function exportPrefs() {
  const blob = new Blob([JSON.stringify(syncablePrefs(), null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: "vesyra-preferences.json" });
  document.body.append(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}
function importPrefs(done) {
  const input = h("input", { type: "file", accept: "application/json,.json", hidden: true });
  input.addEventListener("change", async () => {
    try {
      const file = input.files?.[0];
      if (!file || file.size > 64_000) throw new Error("Pick a VESYRA preferences file under 64 KB.");
      const data = JSON.parse(await file.text());
      if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("That file isn't a preferences export.");
      const keep = Object.fromEntries(LOCAL_ONLY.map((k) => [k, P[k]]));
      P = mergePrefs({ ...data, ...keep });
      done();
      toast("Preferences imported");
    } catch (e) { toast(e.message || "Import failed"); }
    input.remove();
  });
  document.body.append(input);
  input.click();
}

function settingsDialog(initial) {
  closeDrawers();
  const tabs = [
    ["Customize", true], ["Account", !!S.user], ["People", isManager()], ["Savings", full()], ["Auto-switch", full()],
    ["Local model", true], ["Devices", full()], ["Usage", true], ["Audit", isManager()],
  ].filter(([, on]) => on).map(([x]) => x);
  let active = tabs.includes(initial) ? initial : tabs[0];
  const body = h("div", { class: "stack" });
  const tabBar = h("div", { class: "tabs", role: "tablist" });
  const renderTabs = () => tabBar.replaceChildren(...tabs.map((x) => h("button", { role: "tab", "aria-selected": x === active ? "true" : "false", onclick: () => { active = x; renderTabs(); show(); } }, x)));
  const show = async () => {
    body.replaceChildren(h("p", { class: "caption", text: "Loading..." }));
    try {
      if (active === "Customize") body.replaceChildren(customizePane());
      if (active === "Account") body.replaceChildren(await accountPane());
      if (active === "People") body.replaceChildren(await peoplePane());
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
    h("span", { class: "caption", style: { marginRight: "auto" }, text: S.user ? `VESYRA ${S.version} · ${S.user.username} (${S.user.role}) on ${S.device?.name}` : `VESYRA ${S.version} · ${S.device?.name} (${S.device?.scope})` }),
    h("button", { class: "btn ghost", onclick: async () => { await fetch("/api/logout", { method: "POST" }); location.reload(); } }, S.user ? "Sign out" : "Unpair this device"),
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

const ROLE_INFO = {
  owner: "Everything, including people and devices. There is one owner.",
  admin: "Everything, including inviting and removing people.",
  member: "Runs agents and changes settings. Can't manage people.",
  approver: "Answers approvals only. Good for a phone.",
  viewer: "Watches threads and spend. Can't act.",
};

async function accountPane() {
  const a = await req("account.get");
  const u = a.user;
  const wrap = h("div", { class: "stack" });
  const name = h("input", { value: u.displayName, maxlength: 48, "aria-label": "Display name" });
  const cur = passwordField("Current password");
  const next = passwordField("New password", { autocomplete: "new-password", min: a.minLength, meter: true });
  const pwMsg = h("div", { class: "err", role: "alert" });
  const tfa = h("div", { class: "stack" });

  const paintTfa = (state = u.twoFactor ? "on" : "off", extra) => {
    if (state === "on") {
      const pw = passwordField("Password to turn it off");
      tfa.replaceChildren(
        h("p", { class: "notice ok", text: "Two-step sign-in is on. You'll enter a code from your authenticator app after your password." }),
        h("div", { class: "row" }, h("div", { class: "grow" }, pw.el), h("button", { class: "btn danger", style: { alignSelf: "end" }, onclick: async () => {
          try { await req("account.totp.disable", { password: pw.input.value }); u.twoFactor = false; toast("Two-step sign-in is off"); paintTfa("off"); } catch (e) { toast(e.message); }
        } }, "Turn off")));
    } else if (state === "setup") {
      const code = h("input", { class: "code-input", inputmode: "numeric", maxlength: 6, placeholder: "123456", "aria-label": "Code from the app" });
      tfa.replaceChildren(
        h("p", { text: "Scan this with an authenticator app (1Password, Google Authenticator, Aegis, Microsoft Authenticator), then enter the code it shows." }),
        h("div", { class: "row", style: { alignItems: "flex-start", gap: "18px" } },
          h("img", { class: "qr", src: extra.qr, alt: "Authenticator QR code" }),
          h("div", { class: "stack grow" },
            h("div", { class: "field" }, h("span", { text: "Or type this key" }), h("code", { class: "mono", style: { wordBreak: "break-all" }, text: extra.secret.replace(/(.{4})/g, "$1 ").trim() })),
            h("label", { class: "field" }, h("span", { text: "Code from the app" }), code),
            h("div", { class: "row" },
              h("button", { class: "btn accent", onclick: async () => {
                try {
                  const r = await req("account.totp.enable", { code: code.value });
                  u.twoFactor = true;
                  paintTfa("codes", r);
                } catch (e) { toast(e.message); }
              } }, "Turn on"),
              h("button", { class: "btn ghost", onclick: () => paintTfa("off") }, "Cancel")))));
      code.focus();
    } else if (state === "codes") {
      tfa.replaceChildren(
        h("p", { class: "notice ok", text: "Two-step sign-in is on." }),
        h("p", { text: "Save these recovery codes somewhere safe. Each works once if you lose your phone. They won't be shown again." }),
        h("div", { class: "recovery" }, extra.recovery.map((c) => h("span", { text: c }))),
        h("div", { class: "row" },
          h("button", { class: "btn", onclick: async () => { try { await navigator.clipboard.writeText(extra.recovery.join("\n")); toast("Copied"); } catch { toast("Copy blocked. Select and copy them instead."); } } }, "Copy codes"),
          h("button", { class: "btn ghost", onclick: () => paintTfa("on") }, "I've saved them")));
    } else {
      tfa.replaceChildren(
        h("p", { class: "caption", text: "Add a code from your phone to every sign-in, so a leaked password alone isn't enough." }),
        h("div", { class: "row" }, h("button", { class: "btn", onclick: async () => { try { paintTfa("setup", await req("account.totp.begin")); } catch (e) { toast(e.message); } } }, "Set up two-step sign-in")));
    }
  };
  paintTfa();

  wrap.append(
    h("section", { class: "stack" },
      h("h3", { class: "section-title", text: "Profile" }),
      h("div", { class: "grid2" },
        h("div", { class: "field" }, h("span", { text: "Username" }), h("input", { value: u.username, disabled: true })),
        h("label", { class: "field" }, h("span", { text: "Display name" }), h("div", { class: "row" }, h("div", { class: "grow" }, name), h("button", { class: "btn", onclick: async () => {
          try { const r = await req("account.profile", { displayName: name.value }); S.user = { ...S.user, ...r }; renderSide(); toast("Saved"); } catch (e) { toast(e.message); }
        } }, "Save")))),
      h("p", { class: "caption", text: `Role: ${u.role}. ${ROLE_INFO[u.role] || ""} Member since ${new Date(u.createdAt).toLocaleDateString()}.` })),
    h("section", { class: "stack" },
      h("h3", { class: "section-title", text: "Password" }),
      h("div", { class: "grid2" }, cur.el, next.el),
      pwMsg,
      h("div", { class: "row" },
        h("button", { class: "btn", onclick: async () => {
          pwMsg.textContent = "";
          try {
            const r = await req("account.password", { current: cur.input.value, next: next.input.value });
            cur.input.value = ""; next.input.value = "";
            toast(r.signedOut ? `Password changed. Signed out ${r.signedOut} other session${r.signedOut === 1 ? "" : "s"}.` : "Password changed");
          } catch (e) { pwMsg.textContent = e.message; }
        } }, "Change password"),
        h("span", { class: "caption", text: "Changing it signs out your other sessions." }))),
    h("section", { class: "stack" }, h("h3", { class: "section-title", text: "Two-step sign-in" }), tfa),
  );
  return wrap;
}

async function peoplePane() {
  const wrap = h("div", { class: "stack" });
  const inviteOut = h("div", { class: "stack" });
  const roleHint = h("small", { text: ROLE_INFO.member });
  const roleSel = h("select", { "aria-label": "Role for the invite", onchange: () => { roleHint.textContent = ROLE_INFO[roleSel.value]; } },
    ["member", "approver", "viewer", ...(S.user?.role === "owner" || !S.user ? ["admin"] : [])].map((r) => h("option", { value: r }, `${r[0].toUpperCase()}${r.slice(1)}`)));
  const label = h("input", { maxlength: 48, placeholder: "Who is it for? (optional)", "aria-label": "Invite label" });
  const paint = async () => {
    const d = await req("people.list");
    const me = d.me;
    wrap.replaceChildren(
      h("section", { class: "stack" },
        h("h3", { class: "section-title", text: "Invite someone" }),
        h("p", { class: "caption", text: "Accounts need an invite. The code works once and expires in 7 days. Their devices get the access of the role you pick." }),
        h("div", { class: "grid2" }, h("label", { class: "field" }, h("span", { text: "Role" }), roleSel, roleHint), h("label", { class: "field" }, h("span", { text: "Label" }), label)),
        h("div", { class: "row" }, h("button", { class: "btn accent", onclick: async () => {
          try {
            const r = await req("people.invite", { role: roleSel.value, label: label.value });
            inviteOut.replaceChildren(h("div", { class: "panel" },
              h("div", { class: "row", style: { alignItems: "flex-start", gap: "18px" } },
                h("img", { class: "qr", src: r.qr, alt: "Invite QR code" }),
                h("div", { class: "stack grow" },
                  h("div", { class: "field" }, h("span", { text: "Invite code" }), h("div", { class: "code-input mono", style: { padding: "14px", border: "1px solid var(--line-2)", borderRadius: "var(--radius-sm)" }, text: r.code })),
                  h("div", { class: "field" }, h("span", { text: "Link" }), h("code", { class: "mono", style: { wordBreak: "break-all", fontSize: "12px" }, text: r.url })),
                  h("div", { class: "row" }, h("button", { class: "btn sm", onclick: async () => { try { await navigator.clipboard.writeText(r.url); toast("Link copied"); } catch { toast("Copy blocked"); } } }, "Copy link")),
                  h("p", { class: "caption", text: `${r.role} · expires ${new Date(r.expiresAt).toLocaleString()}. Shown once.` })))));
            label.value = "";
            void paintLists();
          } catch (e) { toast(e.message); }
        } }, "Create invite")),
        inviteOut),
      lists,
    );
    renderLists(d, me);
  };
  const lists = h("div", { class: "stack" });
  const paintLists = async () => { const d = await req("people.list"); renderLists(d, d.me); };
  const renderLists = (d, me) => {
    lists.replaceChildren(
      h("h3", { class: "section-title", text: `People (${d.users.length})` }),
      h("div", { class: "list" }, d.users.map((u) => h("div", { class: "list-item" },
        h("span", {}, `${u.displayName} `, h("small", { text: `@${u.username} · ${u.role}${u.twoFactor ? " · two-step on" : ""} · ${u.lastLoginAt ? "last sign-in " + fmt.ago(u.lastLoginAt) : "never signed in"}${u.id === me ? " · you" : ""}` })),
        u.role === "owner" || u.id === me ? h("span", { class: "chip", text: u.role }) : h("span", { class: "row" },
          h("select", { "aria-label": `Role for ${u.username}`, onchange: async (e) => { try { await req("people.role", { id: u.id, role: e.target.value }); toast("Role updated"); } catch (err) { toast(err.message); e.target.value = u.role; } } },
            ["admin", "member", "approver", "viewer"].map((r) => h("option", { value: r, selected: r === u.role }, r))),
          h("button", { class: "btn danger sm", onclick: async () => {
            if (!confirm(`Remove ${u.username}? Their devices are signed out immediately.`)) return;
            try { await req("people.remove", { id: u.id }); toast("Removed"); void paintLists(); } catch (e) { toast(e.message); }
          } }, "Remove"))))),
      d.invites.length ? h("h3", { class: "section-title", text: "Open invites" }) : null,
      d.invites.length ? h("div", { class: "list" }, d.invites.map((i) => h("div", { class: "list-item" },
        h("span", {}, i.label, h("small", { text: `${i.role} · by ${i.createdBy} · expires ${new Date(i.expiresAt).toLocaleDateString()}` })),
        h("button", { class: "btn ghost sm", onclick: async () => { await act("people.invite.revoke", { id: i.id }, "Invite cancelled"); void paintLists(); } }, "Cancel")))) : null,
    );
  };
  await paint();
  return wrap;
}

async function devicesPane() {
  const list = await req("devices.list");
  const pairBox = h("div", { class: "stack" });
  const opts = [["approve", "Approve only (recommended for phones)"], ["full", "Full access"], ["read", "View only"]].filter(([v]) => !S.user || v !== "full" || S.device.scope === "full");
  const scopeSel = h("select", { "aria-label": "Access for the new device" }, opts.map(([v, l]) => h("option", { value: v }, l)));
  const pair = h("button", { class: "btn primary", onclick: async () => {
    const r = await req("devices.pair", { scope: scopeSel.value, label: "phone" });
    pairBox.replaceChildren(
      h("img", { class: "qr", src: r.qr, alt: "Pairing QR code" }),
      h("div", { class: "mono", text: `Code ${r.code}` }),
      h("div", { class: "caption", text: r.url }),
      r.urls.length ? null : h("p", { class: "notice warn", text: "VESYRA is listening on this computer only, so a phone can't reach it. Restart with `vesyra --lan --tls`, or put it behind Tailscale." }),
      r.insecureLan ? h("p", { class: "notice warn", text: "This link is plain HTTP on your network. Prefer `--tls` or Tailscale so your session cookie is encrypted." }) : null,
      h("p", { class: "caption", text: S.user ? `Single use, expires in a few minutes. The device signs in as ${S.user.username}.` : "Single use. Expires in a few minutes." }),
    );
  } }, "Pair a new device");
  const rows = list.map((d) => h("div", { class: "list-item" },
    h("span", {}, d.name, h("small", { text: `${d.account ? "@" + d.account + " · " : "paired · "}${d.scope} · last seen ${fmt.ago(d.lastSeenAt)}${d.id === S.device.id ? " · this device" : ""}` })),
    h("span", { class: "row" },
      d.id !== S.device.id && isManager() && !d.account ? h("select", { "aria-label": "Access", onchange: (e) => act("devices.scope", { id: d.id, scope: e.target.value }, "Updated") },
        ["full", "approve", "read"].map((s) => h("option", { value: s, selected: s === d.scope }, s))) : null,
      d.id !== S.device.id ? h("button", { class: "btn danger sm", onclick: async (e) => { await act("devices.revoke", { id: d.id }, "Signed out"); e.target.closest(".list-item").remove(); } }, "Sign out") : null,
    )));
  return h("div", { class: "stack" },
    h("p", { class: "caption", text: isManager() ? "Every browser and phone with access. Paired devices have no account; account devices follow their owner's role." : "Your signed-in browsers and phones." }),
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
  // Links from the terminal or an invite carry a one-time code in the fragment, never in the query string.
  for (const key of ["pair", "invite", "setup", "reset"]) {
    const m = location.hash.match(new RegExp(`${key}=([0-9A-Za-z-]+)`));
    if (!m) continue;
    if (key === "pair") S.pairCode = m[1]; else AUTH.codes[key] = m[1];
  }
  if (location.hash) history.replaceState(null, "", location.pathname);
  if ("serviceWorker" in navigator && window.isSecureContext) navigator.serviceWorker.register("sw.js").catch(() => {});
  const me = await fetch("/api/me", { cache: "no-store" }).catch(() => null);
  if (me && me.ok && !AUTH.codes.invite && !AUTH.codes.reset) { S.pairCode = null; connect(); }
  else showAuth();
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") closeDrawers(); });
}

boot();
