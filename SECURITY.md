# Security

VESYRA lets a phone tell coding agents what to do on your computer. That is a lot of power, so the design assumes every layer can fail and puts a check behind each one.

## Threat model

| Threat | Mitigation |
|---|---|
| Someone on your network opens the app | Loopback-only by default. LAN is opt-in. Every request needs a paired device token. |
| Account password guessed | scrypt (N=2^15) hashes; 10 failures per IP and 8 per username in 15 minutes lock sign-in; unknown usernames cost the same time as real ones; one generic error. Optional TOTP two-step with replay protection and single-use recovery codes. |
| Strangers create accounts | There is no open signup. The owner needs the one-time setup code from the terminal; everyone else needs a single-use invite from the owner or an admin. |
| A member grants themselves more access | Devices paired from an account belong to it and never exceed its role. Only owners and admins manage people, devices and the audit log; only the owner makes admins. Removing someone or changing a password signs their other sessions out at once. |
| Pairing code guessed | ~50-bit single-use codes, 10-minute expiry, per-IP and global lockout after repeated failures. |
| Token stolen from the browser | HttpOnly, SameSite=Strict cookie; never in URLs, localStorage or JS. Strict CSP blocks injected scripts. |
| Token sniffed on the network | `--tls` (self-signed) or Tailscale. `vesyra doctor` warns about plain-HTTP LAN mode. |
| Malicious website talks to VESYRA (CSRF, DNS rebinding) | Host header allowlist, Origin checks on every write and WebSocket upgrade, cookie name scoped to the port. |
| Lost phone | Revoke from any device or `vesyra revoke <id>`; open sockets close immediately. Phones can be paired approve-only. |
| Agent tries something destructive | Policy engine hard-blocks destructive and exfiltration patterns before any human sees them, in every mode. |
| Agent reads secrets | Secrets files always need approval; VESYRA's own device and account stores are always blocked; output is redacted before display and storage. |
| Prompt injection in a repo convinces the agent to act | Same policy engine; risky actions still need your approval; approvals time out to deny. |
| Command injection through VESYRA itself | Prompts travel over stdin, never argv; git uses argv arrays; Windows `.cmd` shims get a strict argument allowlist. |
| Logs tampered with after the fact | Hash-chained audit log; `vesyra audit verify` pinpoints the broken entry. |
| A browser flips dangerous settings | Full-access mode, redaction and API keys can only be set in the config file on the computer. |

## Browser model

When `providers.browser.enabled` is true (default), the CSP adds `'wasm-unsafe-eval'` and lets the page fetch from huggingface.co and raw.githubusercontent.com so WebLLM can compile and download models. Nothing else is allowed. Only the browser that accepted a job can answer it, and a host that disconnects fails the turn cleanly. Set it to false for the strictest policy.

## Limits

- Agents' own allowlists still apply. If your Claude Code settings auto-allow a command, Claude may run it without asking vesyra. Keep those lists tight.
- Codex in non-interactive mode cannot pause for approvals. VESYRA relies on Codex's OS sandbox for it and flags any command its policy would have blocked.
- The policy engine is pattern-based. It stops common destructive commands, not a determined adversary with arbitrary code execution. Use Plan or Ask mode on code you don't trust, and isolated worktrees for anything risky.
- Self-signed TLS protects against passive sniffing; your phone will warn on first visit. Tailscale gives you a real certificate.

## Reporting

Please report vulnerabilities privately through GitHub's security advisories on this repository rather than in a public issue.
