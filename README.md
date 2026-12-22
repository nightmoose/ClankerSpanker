# ClankerSpanker

[![CI](https://github.com/nightmoose/ClankerSpanker/actions/workflows/ci.yml/badge.svg)](https://github.com/nightmoose/ClankerSpanker/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![Node 22+](https://img.shields.io/badge/node-22%2B-339933)
![Platforms](https://img.shields.io/badge/clients-macOS%20%7C%20iOS%20%7C%20Linux%20%7C%20web-lightgrey)

**Local-first control plane for [Grok Build](https://x.ai) and [Claude Code](https://www.anthropic.com/claude-code).**
Run one gateway next to your code, then drive your coding agents from your phone, laptop or browser:
start tasks, approve edits and commands, and resume sessions, over loopback or your own Tailscale network.
Nothing leaves your machines except what the agents themselves send to their providers.

> **Not affiliated.** ClankerSpanker is an independent open-source project. It is not affiliated with,
> endorsed by, or sponsored by xAI, Anthropic, Google, Apple, or Tailscale. "Grok", "Claude" and other
> product names are trademarks of their respective owners and are used only to describe compatibility.

![ClankerSpanker controlling an AI coding session from a desktop/mobile client](docs/images/hero.png)

```
Mac native app  ──┐
Linux Electron  ──┼── REST + WebSocket ──►  Host gateway (:6996)
Browser /app/   ──┤                              ├── grok agent (ACP)
iOS (phone)     ──┘                              └── claude (+ approval hooks)
```

## Quickstart

The primary website is [https://clankerspanker.tech/](https://clankerspanker.tech/).
In Chrome, with the gateway already running on that computer, paste `http://127.0.0.1:6996` and the token from the host machine's setup page.
Firefox and Safari use the on-machine page instead: `http://127.0.0.1:6996/app/`. That address is one you open; the site does not redirect you there.

Requires Node 22+ and the agent CLI(s) you want to drive (`grok`, `claude`).

```bash
git clone https://github.com/nightmoose/ClankerSpanker.git
cd ClankerSpanker/host
npm install && npm run build && npm start
```

1. Open `http://localhost:6996/setup` **on the host machine** to see the QR code and token.
2. Open [https://clankerspanker.tech/](https://clankerspanker.tech/) in Chrome and sign in with the token, or open `http://localhost:6996/app/` on the host machine, or pair the iOS / desktop client.
3. Pick a project and send your first prompt.

Run it as a background service: `./scripts/install-service.sh` (macOS launchd / Linux `systemd --user`).

## Documentation

Start at the **[docs index](docs/README.md)**: [architecture](docs/ARCHITECTURE.md),
[clients](docs/CLIENTS.md), [standalone installs](docs/STANDALONE-INSTALLS.md), [MCP](docs/MCP.md),
[APNs push](docs/APNS.md), [host README](host/README.md), [design RFCs](docs/rfcs/README.md).

## Repo layout

```
ClankerSpanker/
├── host/                       # Node gateway: the only agent runner
│   ├── src/
│   ├── web/                    # Browser UI at /app/
│   └── scripts/                # launchd + systemd install
├── desktop/                    # Electron: Linux laptop command center
├── ios/ClankerSpanker/         # SwiftUI: iOS + native macOS app
├── docs/
└── shared/                     # OpenAPI contract
```

## Host details

| | |
|--|--|
| Browser UI | [https://clankerspanker.tech/](https://clankerspanker.tech/) in Chrome, or `http://<host-ip>:6996/app/` on the gateway |
| Pair a phone | `http://localhost:6996/setup` on the host (QR code; host-machine only) |
| Config | `~/.grok-dispatch/config.json` (legacy directory name from the project's earlier name; kept for compatibility) |

Port `6996` is the default; change it with `bindPort` in the config. See [`host/README.md`](host/README.md).

## 2. Laptop clients

### macOS — native app (authoritative Mac UX)

```bash
cd ios/ClankerSpanker
./run-mac.sh
# or Xcode: scheme ClankerSpanker → destination My Mac (not Designed for iPad)
```

Sessions, host install/LaunchAgent, menu bar service, multi-folder projects.  
Details: [`ios/ClankerSpanker/RUN-MAC.md`](ios/ClankerSpanker/RUN-MAC.md).

### Linux — Electron (`desktop/`)

```bash
cd host && npm run build          # once
cd ../desktop && npm install && npm start
```

**Host → Install / update host** copies the gateway to `~/.local/share/clankerspanker/host` and enables a systemd user service (parity with Mac).  
Config remains `~/.grok-dispatch`.  
**AppImage / deb:** run `npm run dist:linux` **on Linux** (or Linux CI). See `desktop/README.md`.  
Standalone host + agent CLIs: [docs/STANDALONE-INSTALLS.md](docs/STANDALONE-INSTALLS.md).

### Browser (any OS)

Chrome on the same computer as the gateway: [https://clankerspanker.tech/](https://clankerspanker.tech/).
Any browser on the host machine: `http://127.0.0.1:6996/app/` with the host token.
No local process management.

### iPhone

```bash
open ios/ClankerSpanker/ClankerSpanker.xcodeproj
# Scheme: ClankerSpankerPhone → your iPhone (unlocked + trusted) → Run
```

Do not use “My Mac (Designed for iPad)” for the phone scheme.

### Signing the iOS / Mac apps

The Apple team ID is not committed. Before building in Xcode:

```sh
cp ios/ClankerSpanker/Config/Local.xcconfig.sample ios/ClankerSpanker/Config/Local.xcconfig
# then set DEVELOPMENT_TEAM to your own team ID
```

`Local.xcconfig` is git-ignored and is pulled in by `Config/Signing.xcconfig`.

## Features

- Dispatch multi-turn tasks to Grok Build (ACP, plan mode, client approvals)
- Browse + resume **Grok** / **Claude Code** sessions from disk
- Soft-archive Active chats
- Optional desktop/OS notifications (host + laptop shells)
- Cross-platform host PATH / binary discovery (no hardcoded machine IPs)

## Remote MCP

The gateway is also an MCP server. A cloud client can start Claude Code and Grok Build tasks on the host, then poll output, send a follow-up, and read the diff. Edits and shell commands still wait for approval on the phone.

`POST /mcp` uses the host bearer token, or a separate `mcpGateway.token` that cannot call the rest of the API. To publish it, set `publicBindPort` and point Tailscale Funnel or a Cloudflare Tunnel at that loopback port only — not at 6996.

Setup, the token, and the connector fields: **[docs/MCP-GATEWAY.md](docs/MCP-GATEWAY.md)**.

## Security

- Listens on loopback + Tailscale by default (`bindHost: "auto"`); bearer host token
- The token is only shown on the host machine (`/setup`) and never goes in WebSocket URLs
- Grok: never yolo — file edits / dangerous tools wait for the client
- Claude: PreToolUse hook parks Edit/Bash until approved
- **Gemini / Antigravity: not approval-gated.** Headless `agy` can't ask, so it runs with
  `--dangerously-skip-permissions`. The composer shows a warning on these profiles. Set
  `ANTIGRAVITY_REQUIRE_PERMISSIONS=1` in the profile's env to require permissions (shell
  tools are then refused).
- `host/src/auth.ts` is the security boundary (constant-time compare; empty token authorizes nobody)
- **Threat model (unsandboxed vs. sandboxed):** By default, agent sessions run **unsandboxed as your OS user** — treat unsandboxed mode as trusted local execution (phone approvals are a human-in-the-loop guardrail, not an OS security boundary). Enable the opt-in per-job sandbox (RFC-070) when you want an OS isolation boundary restricting filesystem access away from `~/.grok-dispatch` and other user files.
- **Sandbox mode is Linux-only (needs user namespaces):** the opt-in per-job sandbox (RFC-070) is currently supported on **Linux only**, using unprivileged user namespaces (`unshare -Ur`). On distros that restrict them (for example `kernel.apparmor_restrict_unprivileged_userns=1`), and on macOS (where Apple's deprecated `sandbox-exec` is unstable on recent releases), sandboxed jobs fail cleanly with a clear error rather than silently falling back to an unsandboxed run.
- **Pairing a phone grants full shell access:** a paired phone (or any client holding the host token) can open a terminal as your OS user over `/ws/terminal`. Only pair devices you trust.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and the [Code of Conduct](CODE_OF_CONDUCT.md). Run `make check` before opening a PR.
Report security issues privately: [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE) © 2026 NightMoose, Inc. Tokens and session JSON live under `~/.grok-dispatch/` (not in git).
