<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/brand/vesyra-wordmark-dark.svg">
    <img src="assets/brand/vesyra-wordmark-light.svg" width="360" alt="VESYRA">
  </picture>
</p>

<p align="center"><b>Virtual Execution, Security &amp; Yield Routing Assistant</b><br>
The frugal, secure control plane for coding agents. Drive Claude Code, Codex, free local models and any ACP agent from your desktop or phone.<br>
Every token metered. Every prompt slimmed. Every risky action approved by you.</p>

<p align="center">
<a href="LICENSE"><img alt="MIT" src="https://img.shields.io/badge/license-MIT-E83E8C?style=flat-square&labelColor=0F1A2E"></a>
<img alt="Node 20+" src="https://img.shields.io/badge/node-20%2B-E83E8C?style=flat-square&labelColor=0F1A2E">
<img alt="Tests" src="https://img.shields.io/badge/tests-39%20passing-E83E8C?style=flat-square&labelColor=0F1A2E">
<img alt="No telemetry" src="https://img.shields.io/badge/telemetry-none-E83E8C?style=flat-square&labelColor=0F1A2E">
</p>

<p align="center"><img src="docs/screenshots/dashboard-flight-dark.webp" width="900" alt="VESYRA dashboard in the Flight Deck skin: a thread waiting for approval to run npm test, with the spend dial and token meter on the right"></p>

---

**V**irtual **E**xecution, **S**ecurity & **Y**ield **R**outing **A**ssistant. The split V in the logo is the idea: two routes, one decision. Every message goes to the agent that will do it well for the fewest tokens.

VESYRA runs the agents already signed in on your machine and puts them behind one fast web app you can open on your laptop or phone. Start a thread at your desk, approve the next step from the couch. What makes it different is that it is built to **spend fewer tokens** and to be **safe to expose to a phone**.

## A look inside

| Switchyard, light | Banknote, light |
|---|---|
| <img src="docs/screenshots/dashboard-switchyard-light.webp" alt="Switchyard skin with pill controls, status lamps and segmented bars"> | <img src="docs/screenshots/dashboard-banknote-light.webp" alt="Banknote skin with Bodoni numerals and a guilloche authorisation slip"> |
| **Sign in** | **Customize** |
| <img src="docs/screenshots/signin-flight-dark.webp" alt="Sign-in page with a pre-flight checklist over a cockpit photo"> | <img src="docs/screenshots/customize.webp" alt="Customize panel with skin, colour, type and layout options"> |
| **People and invites** | **On your phone** |
| <img src="docs/screenshots/people.webp" alt="People settings with invite codes, roles and open invites"> | <p align="center"><img src="docs/screenshots/phone.webp" width="300" alt="Phone view with an approval card at the top"></p> |

## Why VESYRA

| | VESYRA |
|---|---|
| **Live token meter** | Exact input, output, cache-read and cache-write tokens per turn, per thread and per day, straight from the agent's own usage reports. Cost per turn, prompt-cache reuse %, context-window fill and a 14-day report. |
| **Prompt slimmer** | Before anything is sent: strips terminal color codes, folds repeated lines, trims giant pasted logs to head + tail + every error line, and swaps a pasted copy of a repo file for a one-line path reference. Shows "≈ 4,210 → 1,380 tokens" as you type. |
| **Terse replies** | Output tokens cost 4-5x input. A one-time system addendum tells the agent to stop narrating, show only changed hunks and never echo tool output. |
| **Memory cache** | Plan-mode answers are cached against a fingerprint of the exact repo state (HEAD + diff + untracked files). Ask the same thing about the same code and it costs zero tokens. Any edit invalidates it. |
| **Project memory** | `/remember we use pnpm` pins facts once; they ride in the cached system prompt instead of being retyped. |
| **Warm sessions** | One long-lived Claude process per thread, so every turn reuses Claude's prompt cache (billed at about a tenth of fresh input). |
| **Compact handoff** | Switch agents mid-thread or `/fresh` a bloated context and the new session gets a 300-900 token summary instead of a full transcript replay. |
| **Auto-switch** | Optional router sends each message to the right agent, model and effort using rules you control (task type, keywords, size, mode, budget used, context fill). Falls back to the next agent when one hits a rate limit. Routing runs locally and costs zero tokens. |
| **Browser model** | Load an open model (Qwen3.5, Qwen2.5 Coder, Llama 3.2) straight into a paired browser with WebGPU. No install, $0 per token, great for quick questions. |
| **Free local agent** | A full tool-using coding agent on your own GPU via Ollama, LM Studio, llama.cpp or vLLM. Reads, searches, edits and runs commands through the same approvals. $0 per token, nothing leaves your machine. |
| **Budgets** | Daily USD cap and per-thread token cap. Warns at 80%, blocks at 100%. |
| **Your dashboard, your way** | Theme, accent, density, text size, conversation width, which header controls show, how tool calls appear, and a meter panel of reorderable widgets (spend, cache reuse, context, savings, 7-day trend, agents). Saved per device. |

## Security model

VESYRA assumes your phone, your network and your agents can all misbehave.

- **Policy engine on every tool call.** Destructive and exfiltration patterns (`rm -rf /`, `curl | sh`, force-push to main, reverse shells, disk writes, reading VESYRA's own token store) are hard-blocked, never shown as an approval, and can't be overridden by user rules or "full access" mode. Pushes, installs, network calls, secrets files and writes outside the workspace always ask.
- **Local accounts, no cloud.** The first account (the owner) needs a one-time setup code printed in your terminal; everyone after that needs an invite. Passwords are hashed with scrypt, sign-in failures lock the IP and the username for 15 minutes, errors never say which part was wrong, and two-step sign-in (TOTP, with single-use recovery codes) is built in. Roles (owner, admin, member, approver, viewer) set what each person's devices can do.
- **Or pairing, with no account at all.** Single-use 10-character codes that expire in minutes, shown only in your terminal or as a QR. Brute force locks the caller out. Only `sha256(token)` is stored.
- **HttpOnly, SameSite=Strict cookies.** Tokens never appear in URLs or JavaScript-readable storage.
- **Scoped devices.** Pair a phone as *approve-only*: it can approve or deny but can't start work or change settings. Revoke any device instantly; its socket is closed.
- **Browser hardening.** Strict CSP (`script-src 'self'`, no inline code, no third-party anything), DNS-rebinding protection via a Host allowlist, Origin checks on every write and WebSocket upgrade, no framing.
- **Loopback by default.** `--lan` is opt-in, `--tls` gives you HTTPS with a self-signed cert, or put it behind Tailscale.
- **Secret redaction** of API keys, tokens, private keys and URL credentials in everything streamed to clients and written to disk.
- **Tamper-evident audit log.** Hash-chained, append-only. `vesyra audit verify` proves nothing was edited or removed.
- **No shell injection.** Prompts go to agents over stdin, never argv. Git runs with argv arrays. Windows `.cmd` shims get a strict argument allowlist.
- **Safety switches stay local.** Full-access mode, redaction and the local API key can only be changed in the config file, never from a browser.

See [SECURITY.md](SECURITY.md) for the threat model.

## Install

```bash
npm install -g vesyra
vesyra --open
```

Or run once without installing: `npx vesyra --open`.

You need at least one agent installed and signed in:

| Agent | Setup | Approvals |
|---|---|---|
| Claude Code | install, then `claude auth login` | live, per tool call |
| Codex | install, then `codex login` | OS sandbox (read-only in Plan/Ask, workspace-write in Auto-edit) |
| Local model | [Ollama](https://ollama.com), then `ollama pull qwen3-coder:30b` | live, per tool call |
| Browser model | Settings → Local model → In this browser → Load (Chrome, Edge or Safari 26+) | chat only, no tools |
| Any ACP agent | add it to `providers.acp` in config | live, per tool call |

Try everything offline first with the built-in demo agent: `vesyra --demo --open`.

### First run

`vesyra` prints a link that opens **Create account** with the one-time setup code already filled in. That account is the owner. Prefer no accounts? Use the pairing link printed under it instead.

Add people from **Settings → People → Invite someone** (or `vesyra invite --role member`). Each invite is single use, expires in 7 days and carries a role:

| Role | Can do |
|---|---|
| Owner | Everything, including people and devices. There is one owner. |
| Admin | Everything, including inviting and removing people. Only the owner can make admins. |
| Member | Runs agents and changes settings. Can't manage people. |
| Approver | Answers approvals only. Good for a phone. |
| Viewer | Watches threads and spend. |

Forgot a password? On the computer running VESYRA, `vesyra reset-password <username>` prints a 15-minute reset code for the sign-in page.

## Use it from your phone

```bash
vesyra --lan --tls
```

Scan the QR code printed in the terminal. For a phone outside your home network, run VESYRA behind [Tailscale](https://tailscale.com) (`tailscale serve 4317`) and add your machine's `*.ts.net` name to `allowedHosts`. Installed to your home screen, the app notifies you when an approval is waiting. For pushes even when the app is closed, set `notify.url` to an [ntfy](https://ntfy.sh) topic.

## Modes

| Mode | What the agent can do |
|---|---|
| **Plan** | Read only. Answers are cached against the exact repo state. |
| **Ask** | Risky actions pause for your approval. Default. |
| **Auto-edit** | Edits inside the workspace go through; commands still ask. |
| **Full** | No prompts except hard blocks. Disabled unless `security.allowFullAccess` is set on the computer. |

Each approval offers *Deny*, *Allow once*, or *Always in thread*. Unanswered approvals are denied after a timeout.

## Auto-switch

Off by default. Turn it on in **Settings → Auto-switch**. The first matching rule wins:

| Default rule | When | Uses |
|---|---|---|
| Budget nearly gone | 95% of daily budget spent | Local model |
| Budget saver | 80% of daily budget spent | Codex |
| Basic tasks | short questions | Local model |
| Quick questions | short questions, no local model | Claude, Haiku, low effort |
| Plans and reviews | planning or review | Claude, Sonnet |
| Heavy work | debugging, edits, long prompts | Claude, default model |

Every rule is editable: task types (questions, edits, debugging, reviews, planning, long prompts), keyword regex, min/max prompt tokens, modes, budget threshold, context threshold, and the target agent, model and effort. Reorder, disable, add or delete rules, and test a prompt against unsaved rules to see which one fires. Rules for agents you don't have installed are skipped.

**Stickiness** decides how often routing runs, because each switch costs a compact handoff and a cold prompt cache:

- *Per thread* (default): decide on the first message, then only budget and context signals switch.
- *Every message*: route each message individually.
- *Signals only*: never switch on task type.

**Limit fallback** retries a message on the next agent in your order when the current one reports a rate or usage limit. Pin any thread to its current agent with the **Auto** chip in its header.

## Local models

VESYRA has two free, private options. Use both: auto-switch sends basic questions to whichever is available.

### In this browser (no install)

Open **Settings → Local model**, pick a model and press **Load**. It runs on the device's GPU through WebGPU inside a Web Worker, downloads once and is cached by the browser. Any paired browser can host it, so your laptop's GPU can answer questions you type on your phone. It is chat only (no file tools), which makes it ideal for explanations, quick questions and drafts.

| Model | VRAM | Good for |
|---|---|---|
| Qwen3.5 9B | 6.4 GB | strongest, desktop GPUs |
| Qwen2.5 Coder 7B | 5.1 GB | code questions |
| Qwen3.5 4B | 3.9 GB | most laptops (default) |
| Qwen3.5 2B | 2.2 GB | phones and tablets |

WebGPU needs a secure context: localhost, `--tls`, or Tailscale. Turning the browser model on lets the page compile WebAssembly and fetch weights from huggingface.co and raw.githubusercontent.com only; set `providers.browser.enabled` to `false` for the strictest CSP.

### On this computer

A real coding agent, not a chat box. It explores with `list_dir` and `search`, reads files with line numbers, makes exact `edit_file` changes, writes files and runs tests, all through VESYRA's approvals. It trims old tool output to stay inside the context window and strips `<think>` blocks from reasoning models.

VESYRA auto-detects Ollama, LM Studio, llama.cpp and vLLM on this computer and picks the strongest coding model you have installed. Best results, strongest first:

```bash
ollama pull qwen3-coder:30b   # best all-round local coder (24GB VRAM or 32GB RAM)
ollama pull gpt-oss:20b       # fast, strong tool use (16GB)
ollama pull devstral          # agentic coding (24GB)
ollama pull qwen3:8b          # laptops (8GB)
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

Point it at any OpenAI-compatible server with `providers.local.baseUrl`.

## Customize the dashboard

**Settings → Customize** (or the Customize link under the meter):

- **Skins.** *Flight Deck* (default): navy cockpit glass, a magenta route line, flight-strip threads and a spend dial. *Switchyard*: signal-box panel, pill controls, lamps and segmented tracks. *Banknote*: security-print green, Bodoni numerals, hairline ledgers and a guilloche authorisation slip. Each has a dark and a light palette.
- **Colour.** System, dark or light; normal or high contrast; eight accent presets or any custom colour; skin, sharp, soft or round corners.
- **Type.** The skin's font, your system font, or Atkinson Hyperlegible; four text sizes; three code sizes; compact (12.4k) or full (12,400) numbers.
- **Layout.** Compact, comfortable or spacious density; four conversation widths; document or bubble messages; three thread-list widths; show or hide the thread list and meter, meter left or right; pick the header controls.
- **Threads.** Group by recent, project or status; costs and agent lines on or off; tool calls collapsed, expanded or hidden; token stats, timestamps and info notes on or off.
- **Composer.** Send with Enter or Ctrl/Cmd+Enter; live token estimate on or off.
- **Money.** Show costs in USD, AED, EUR, GBP, INR and more at a rate you set (budgets stay in USD).
- **Alerts and motion.** Approval chime, desktop notifications, and system, reduced or full motion.
- **Meter widgets.** Turn each on or off and reorder them.
- **Export, import and reset**, and if you're signed in, sync to your account so every device you sign in on looks the same.

The logo never changes with skin or accent: navy or white letters with the magenta route, so it stays recognisable everywhere.

## Commands

```text
vesyra [start] [--port 4317] [--lan] [--tls] [--open] [--demo]
vesyra pair [--scope full|approve|read]   new pairing code and QR
vesyra setup-code                         new code for creating the owner account
vesyra invite [--role member] [--days 7]  invite someone (admin|member|approver|viewer)
vesyra users                              accounts and open invites
vesyra reset-password <username>          one-time reset code (also clears two-step)
vesyra remove-user <username>             delete an account, sign out its devices
vesyra devices                            list paired devices
vesyra revoke <id> | --all                revoke access
vesyra usage [--days 7]                   token and cost report
vesyra doctor                             check setup and security
vesyra audit [verify|tail]                audit log
```

In a thread: `/remember <fact>`, `/memory`, `/forget <n>`, `/fresh`, `/cost`, `/help`.

## Configuration

`~/.vesyra/config.json` is created on first run (`VESYRA_HOME` overrides the folder). Common settings:

```jsonc
{
  "port": 4317,
  "allowedHosts": ["my-laptop.tail1234.ts.net"],
  "tokens": {
    "dailyBudgetUsd": 10,
    "threadTokenBudget": 400000,
    "slim": "safe",              // off | safe | aggressive
    "terse": "concise",          // off | concise | minimal
    "prices": { "opus": { "input": 15, "output": 75 } }  // optional, for agents that don't report cost
  },
  "cache": { "enabled": true, "ttlHours": 72 },
  "memory": { "enabled": true, "maxTokens": 600 },
  "routing": { "enabled": true, "stickiness": "thread", "fallbackOnLimits": true },
  "providers": {
    "local": { "baseUrl": null, "model": null, "contextTokens": 32768, "maxSteps": 30 },
    "browser": { "enabled": true },
    "acp": [{ "id": "gemini", "name": "Gemini CLI", "command": "gemini", "args": ["--experimental-acp"] }]
  },
  "policy": {
    "rules": [
      { "tool": "bash", "pattern": "^(npm|pnpm) (test|run lint)$", "decision": "allow" },
      { "tool": "web", "decision": "deny", "reason": "No web access in this project" }
    ]
  },
  "notify": { "url": "https://ntfy.sh/your-private-topic" },
  "security": { "allowFullAccess": false, "redactSecrets": true, "approvalTimeoutSeconds": 600,
                "passwordMinLength": 12, "maxFailedLoginsPerIp": 10, "maxFailedLoginsPerUser": 8, "inviteDays": 7 }
}
```

## How it works

```
 phone / laptop browser ── HTTPS + WebSocket (cookie auth, CSP, origin checks)
                │
         vesyra server ── policy engine ── approvals ── audit log
           │  slimmer · router · cache · memory · ledger
   ┌───────┼──────────┬─────────────┬──────────────┐
 Claude  Codex   Local model   Browser model   ACP agents   git worktrees
 stream-json  exec --json  OpenAI-compatible  WebGPU via WS  JSON-RPC
```

## Brand

Wordmark and icon live in [`assets/brand`](assets/brand): the split V (one stem ink, one magenta) as the icon and the first letter of a Red Hat Display wordmark. Dark, light and mono wordmarks, app icons, a maskable icon and a favicon. All are outlined vector paths with no font dependency.

| | Dark | Light |
|---|---|---|
| Letters | `#E8EEF7` | `#0F1A2E` |
| Route | `#E83E8C` | `#D0246F` |

Bundled fonts are under the SIL Open Font License ([web/fonts/LICENSE.md](web/fonts/LICENSE.md)). Skin photos are free Pexels stock, recoloured per skin ([web/img/CREDITS.md](web/img/CREDITS.md)).

## Development

```bash
git clone https://github.com/aijacob/vesyra && cd vesyra
npm install
npm test          # 39 tests: policy, redaction, slimmer, audit, router, local and browser models, accounts and TOTP, full server e2e
npm run dev -- --demo
```

No framework and no build step for the web client. The server is TypeScript with five runtime dependencies.

## License

MIT © Athul Iyju Jacob. The VESYRA name and logo are the author's; the MIT license covers the code. Not affiliated with Anthropic, OpenAI or T3 Tools.
