# RFC-073 — Keep the host token out of every Claude child

**Status:** Draft
**Date:** 2026-12-22
**Branch:** security/show-hn-hardening (folded into the open hardening PR, not a separate branch)
**Severity:** P0

`make rfc SLUG=claude-child-env-no-host-token` assigned 073 after `git fetch origin` on 2026-12-22.

---

## Problem

RFC-071 moved phone approval for sandboxed Claude turns onto a unix socket so the
jail never sees the host token. It explicitly left unsandboxed turns alone:
`claudeChildEnv()` spread all of `process.env` and added
`CLAUDE_DISPATCH_TOKEN: <host token>` so the PreToolUse hook could call
`/internal/claude-approval` over HTTP.

An unsandboxed Claude turn runs shell commands. Any command, or the model itself,
can read its own environment (`env`, `/proc/self/environ`) and get the host
token, which grants full gateway control, including `POST /exec`. The same
environment also carried every secret exported in the host shell or service
environment (GitHub tokens, cloud keys, database passwords).

## Non-goals

- Changing the approval socket protocol or the phone approval flow.
- Sandboxing unsandboxed turns, or turning off network access.
- Removing provider credentials Claude Code needs (Anthropic API key or OAuth
  token, Bedrock AWS credentials, `CLAUDE_CONFIG_DIR`).

## Fix

- Every Claude turn with phone approval, sandboxed or not, starts the RFC-071
  approval broker. The hook command receives the socket path. An unsandboxed hook
  (and macOS `sandbox-exec`, which shares the host filesystem) connects to the
  host socket path directly; the Linux jail keeps using the bind-mounted
  `/tmp/cs-approval.sock`.
- `claudeChildEnv()` no longer sets `CLAUDE_DISPATCH_TOKEN`,
  `CLAUDE_DISPATCH_HOST`, or `CLAUDE_DISPATCH_SESSION_ID` on any path.
- The unsandboxed child environment is the host environment merged with the
  profile environment, then passed through `scrubHostEnv()`. `profileProcessEnv()`
  returns a full copy of `process.env`, so scrubbing happens *after* the merge;
  scrubbing before it let host secrets back in. Only values the profile changed
  or added (different from `process.env`) count as explicit per-profile
  overrides and survive the scrub.
- `scrubHostEnv()` always drops `CLAUDE_DISPATCH_*`, `GROK_DISPATCH_*`, and
  `CLAUDE_APPROVAL_SOCK`, including from explicit overrides. It drops names that
  look like credentials (`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*PRIVATE_KEY*`,
  `*_KEY`, `*CREDENTIAL*`, `*AUTH*`) and connection strings such as
  `DATABASE_URL`, `SUPABASE_DB_URL`, `POSTGRES_PRISMA_URL`,
  `POSTGRES_URL_NON_POOLING`, `POSTGRES_URL`, `REDIS_URL`, and `*_DSN`.
- It keeps what a Claude turn may need: `ANTHROPIC_API_KEY`,
  `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN`,
  `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, `MAX_THINKING_TOKENS`, the Bedrock and Vertex settings
  (`CLAUDE_CODE_USE_BEDROCK`, `CLAUDE_CODE_USE_VERTEX`, `AWS_*`,
  `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT`,
  `ANTHROPIC_VERTEX_PROJECT_ID`, `CLOUD_ML_REGION`), `SSH_AUTH_SOCK`,
  `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME`, and
  `GIT_COMMITTER_EMAIL`. Grok (`acp/client.ts`) and Antigravity
  (`antigravity/runner.ts`) use the same scrub helper on their unsandboxed
  spawn paths (keeping `XAI_API_KEY` for Grok and Gemini/Google keys for
  Antigravity).
- The host config/state directory (default `~/.grok-dispatch`, the configured
  data dir, and the directory of `GROK_DISPATCH_CONFIG`) holds the gateway
  token. A Bash command that is otherwise auto-approved is sent to the phone
  when it names that directory, including through `~`, `../`, or a symlink.
  The PreToolUse matcher now also covers `Read`, `Grep`, `Glob`, `LS`, and
  `NotebookRead`; the hook returns no decision (passthrough) for ordinary reads
  outside that directory so Claude Code's own permission rules still apply, and
  escalates to the phone whenever a target is inside or contains a protected
  directory (case-insensitive on macOS).

- The hook keeps its old HTTP path only as a fallback for a hook started without a
  socket argument; with no token in the environment it denies, so it fails closed.

## Testing

- [x] `child-env-hardening.test.ts`: scrub list, exported host token absent,
      profile env dispatch variables dropped.
- [x] `child-env-hardening.test.ts`: an unsandboxed fake `claude` runs the hook
      from its `--settings` file; the hook creates and polls an approval through
      the socket, the host-side handler sends the bearer token, and the child env
      has no `CLAUDE_DISPATCH_TOKEN`.
- [x] `runner.test.ts` updated: unsandboxed child has no token and its settings
      point at the approval socket.
- [ ] Manual: a real Claude Code turn with phone approval on macOS and Linux.

## Rollout

1. Land with the hardening PR.
2. `make check`
3. Add the RFC to the index in `docs/rfcs/README.md`

## Follow-ups

- Done for Grok (`acp/client.ts`) and Antigravity (`antigravity/runner.ts`).
