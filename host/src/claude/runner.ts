import { spawn, type ChildProcess } from "node:child_process";
import { explicitChildEnv, SANDBOX_APPROVAL_SOCK, sandboxNodeFiles, spawnSandboxed } from "../sandbox.js";
import { hostApprovalHandlers, startApprovalBroker, type ApprovalBroker } from "../approval-broker.js";
import { createInterface } from "node:readline";
import { existsSync, mkdirSync, writeFileSync, chmodSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { EventEmitter } from "node:events";
import { findClaudeBinary } from "../sessions/reader.js";
import { agentPathEnv, killProcessTree } from "../platform.js";
import { isClaudeModelSentinel } from "../profiles.js";
import { claudeMcpConfigArgs } from "../mcp.js";
import { hostSecretDirs } from "../acp/session-helpers.js";
import { mergeScrubbedChildEnv, scrubHostEnv } from "../env-scrub.js";
export { scrubHostEnv } from "../env-scrub.js";

export interface ClaudeRunnerOptions {
  cwd: string;
  /** Existing Claude session to resume; omit to start fresh. */
  resumeSessionId?: string;
  prompt: string;
  /** Dispatch session id — used by the approval hook. */
  dispatchSessionId: string;
  hostBaseUrl: string;
  hostToken: string;
  dataDir: string;
  /** When true, Edit/Write/Bash wait for phone via PreToolUse hook. */
  requirePhoneApproval: boolean;
  /** Profile-specific env (ANTHROPIC_API_KEY, CLAUDE_CONFIG_DIR, …) for multi-account. */
  profileEnv?: NodeJS.ProcessEnv;
  /**
   * Claude model slug (e.g. "claude-sonnet-4-6", "claude-opus-4-7"). Sentinels
   * "claude" / "default" / "" skip `--model` and let the CLI choose its own
   * default — avoids pinning stale slugs from old profile configs.
   */
  model?: string;
  /**
   * Persona / project-context text passed via `--append-system-prompt`. Applied
   * on every turn, so it must be static across the session (per-profile config,
   * not per-message).
   */
  appendSystemPrompt?: string;
  /**
   * Extra directories Claude may Read (session/project attachment stores).
   * Passed as `--add-dir` and `permissions.additionalDirectories`.
   */
  extraDirs?: string[];
  /**
   * Pre-flight tool names (`--tools`). Empty/omit leaves the CLI default set.
   * Claude's `--allowedTools` is a permission allow, not availability — we
   * use `--tools` so a list of `Read,Grep` cannot fire `Write`.
   */
  toolAllowlist?: string[];
  /** Per-profile MCP JSON path (`--mcp-config`). */
  mcpConfigPath?: string;
  /** RFC-070. Only boolean true jails this turn. */
  sandbox?: boolean;
}

export interface ClaudeUsageDelta {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
}

export interface ClaudeRunnerEvents {
  text: (chunk: string) => void;
  /** Extended-thinking output — Claude's reasoning traces, separate from the reply. */
  thought: (chunk: string) => void;
  tool: (info: { name: string; id?: string; input?: unknown; status: string }) => void;
  system: (text: string) => void;
  /** Cumulative token usage for this turn (emitted at end of turn). */
  usage: (delta: ClaudeUsageDelta) => void;
  done: (info: { text: string; sessionId?: string; error?: string }) => void;
}

/**
 * Runs one Claude Code headless turn with stream-json + optional phone approval hooks.
 */
export class ClaudeRunner extends EventEmitter {
  private proc: ChildProcess | null = null;
  /** Phone-approval socket for a sandboxed turn. Closed when the child exits. */
  private approvalBroker: ApprovalBroker | null = null;
  private fullText = "";
  /** Last stderr output and Claude's own error result — for a useful failure message (RFC-053). */
  private stderrTail = "";
  private resultError = "";
  private claudeSessionId: string | undefined;
  private turnUsage: ClaudeUsageDelta = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
  };

  constructor(private readonly opts: ClaudeRunnerOptions) {
    super();
    this.claudeSessionId = opts.resumeSessionId;
  }

  async run(): Promise<{ text: string; sessionId?: string }> {
    const claudeBin = findClaudeBinary();
    const sandboxed = this.opts.sandbox === true;
    this.closeApprovalBroker();
    let settingsDir = join(this.opts.dataDir, "claude-hooks");
    let channel: { approvalSock?: string; nodeBin?: string; protectedDirs?: string[] } | undefined;
    let approvalSocket: string | undefined;
    let readOnlyFiles: string[] | undefined;
    try {
      if (this.opts.requirePhoneApproval) {
        const node = sandboxNodeFiles();
        const broker = await startApprovalBroker({
          sessionId: this.opts.dispatchSessionId,
          ...hostApprovalHandlers({
            sessionId: this.opts.dispatchSessionId,
            hostBaseUrl: this.opts.hostBaseUrl,
            hostToken: this.opts.hostToken,
          }),
        });
        this.approvalBroker = broker;
        settingsDir = broker.directory;
        // Inside the Linux jail the host socket is bind-mounted at a fixed
        // path. An unsandboxed hook (and macOS sandbox-exec, which shares the
        // host filesystem) connects to the host socket path directly.
        const sockForHook =
          sandboxed && process.platform === "linux" ? SANDBOX_APPROVAL_SOCK : broker.socketPath;
        channel = {
          approvalSock: sockForHook,
          nodeBin: node.nodeBin,
          protectedDirs: hostSecretDirs(this.opts.dataDir),
        };
        approvalSocket = broker.socketPath;
        if (sandboxed) {
          readOnlyFiles = [join(settingsDir, "pretool-approval.mjs"), ...node.readOnlyFiles];
        }
      }
      const settingsPath = this.writeSettings(settingsDir, channel);
      if (readOnlyFiles) readOnlyFiles.push(settingsPath);

      const args = [
        "-p",
        this.opts.prompt,
        "--output-format",
        "stream-json",
        "--include-partial-messages",
        "--verbose",
      ];

      if (this.opts.resumeSessionId) {
        args.push("--resume", this.opts.resumeSessionId);
      }

      // Pin the model when the profile/request specifies one. Sentinels
      // ("claude" / "default") skip this so the CLI's own default applies —
      // otherwise old profile configs would pin stale slugs forever.
      const model = this.opts.model?.trim();
      if (model && !isClaudeModelSentinel(model)) {
        args.push("--model", model);
      }

      // Persona / project context injected once per turn.
      const persona = this.opts.appendSystemPrompt?.trim();
      if (persona) {
        args.push("--append-system-prompt", persona);
      }

      args.push(...claudeToolRestrictArgs(this.opts.toolAllowlist));
      args.push(...claudeMcpConfigArgs(this.opts.mcpConfigPath));

      if (this.opts.requirePhoneApproval) {
        // default mode + hook gate for write/execute tools
        args.push("--permission-mode", "default");
        args.push("--settings", settingsPath);
      } else {
        args.push("--permission-mode", "acceptEdits");
      }

      for (const dir of extraDirsForClaude(this.opts.extraDirs)) {
        args.push("--add-dir", dir);
      }

      const childEnv = claudeChildEnv({
        sandbox: sandboxed,
        dispatchSessionId: this.opts.dispatchSessionId,
        hostBaseUrl: this.opts.hostBaseUrl,
        hostToken: this.opts.hostToken,
        profileEnv: this.opts.profileEnv,
      });

      if (sandboxed) {
        // The host token stays in this process. A phone hook inside the jail
        // talks to the approval socket, which can only create and poll.
        this.proc = spawnSandboxed({
          bin: claudeBin,
          args,
          cwd: this.opts.cwd,
          extraDirs: this.opts.extraDirs,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
          approvalSocket,
          readOnlyFiles,
        });
      } else {
        this.proc = spawn(claudeBin, args, {
          cwd: this.opts.cwd,
          env: childEnv,
          stdio: ["ignore", "pipe", "pipe"],
        });
      }
      const release = () => this.closeApprovalBroker();
      this.proc.on("exit", release);
      this.proc.on("error", release);
    } catch (err) {
      this.closeApprovalBroker();
      throw err;
    }

    const proc = this.proc;
    proc.stderr?.on("data", (buf: Buffer) => {
      const t = buf.toString("utf8").trim();
      if (t) {
        this.stderrTail = (this.stderrTail + "\n" + t).slice(-800);
        this.emit("system", t.slice(0, 500));
      }
    });

    if (!proc.stdout) throw new Error("Claude process has no stdout");
    const rl = createInterface({ input: proc.stdout });
    for await (const line of rl) {
      this.handleLine(line);
    }

    const code: number | null = await new Promise((resolve) => {
      proc.on("exit", (c) => resolve(c));
      if (proc.exitCode != null) resolve(proc.exitCode);
    });

    if (code && code !== 0 && !this.fullText.trim()) {
      // RFC-053: say why — Claude's error result, else the tail of stderr.
      const why = (this.resultError || this.stderrTail).trim().split("\n").slice(-3).join(" ").slice(0, 400);
      const err = why ? `Claude exited with code ${code}: ${why}` : `Claude exited with code ${code}`;
      this.emit("done", { text: "", sessionId: this.claudeSessionId, error: err });
      throw new Error(err);
    }

    // Emit final usage before `done` so listeners can persist it in the same
    // event loop cycle they mark the session idle.
    if (
      this.turnUsage.inputTokens > 0 ||
      this.turnUsage.outputTokens > 0 ||
      this.turnUsage.cacheReadTokens > 0 ||
      this.turnUsage.cacheCreationTokens > 0
    ) {
      this.emit("usage", { ...this.turnUsage });
    }

    const result = { text: this.fullText.trim(), sessionId: this.claudeSessionId };
    this.emit("done", result);
    return result;
  }

  stop(): void {
    if (this.proc) {
      void killProcessTree(this.proc).catch(() => {
        /* ignore */
      });
    }
    this.closeApprovalBroker();
  }

  private closeApprovalBroker(): void {
    const broker = this.approvalBroker;
    this.approvalBroker = null;
    broker?.close();
  }

  private writeSettings(
    dir: string,
    channel?: { approvalSock?: string; nodeBin?: string; protectedDirs?: string[] },
  ): string {
    mkdirSync(dir, { recursive: true });
    const hookPath = join(dir, "pretool-approval.mjs");
    writeFileSync(hookPath, APPROVAL_HOOK_SOURCE, "utf8");
    chmodSync(hookPath, 0o755);
    const settingsPath = join(dir, `settings-${this.opts.dispatchSessionId}.json`);
    const settings = buildClaudeHookSettings(hookPath, extraDirsForClaude(this.opts.extraDirs), channel);
    writeFileSync(settingsPath, JSON.stringify(settings, null, 2), "utf8");
    return settingsPath;
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      // plain text fallback
      this.fullText += trimmed + "\n";
      this.emit("text", trimmed + "\n");
      return;
    }

    const type = String(msg.type ?? "");

    // Capture session id when present
    const sid =
      (msg.session_id as string | undefined) ||
      (msg.sessionId as string | undefined) ||
      ((msg.message as { session_id?: string } | undefined)?.session_id);
    if (sid) this.claudeSessionId = sid;

    // Token accounting rides on assistant / result frames.
    this.accumulateUsage(msg);

    if (type === "assistant" || type === "stream_event") {
      const text = extractAssistantText(msg);
      if (text) {
        this.fullText += text;
        this.emit("text", text);
      }
      const thought = extractThinkingText(msg);
      if (thought) this.emit("thought", thought);
      for (const tool of extractToolUses(msg)) this.emit("tool", { ...tool, status: "pending" });
      return;
    }

    // Tool results come back as `user` frames (RFC-056). Without this every
    // Claude tool row stayed "pending" with no output.
    if (type === "user") {
      for (const r of extractToolResults(msg)) this.emit("tool", r);
      return;
    }

    if (type === "content_block_delta" || type === "content_block_start") {
      // `content_block_delta` carries a `delta.type` discriminator — thinking
      // deltas MUST NOT be folded into the assistant reply text or the phone
      // will show the model's reasoning as the answer.
      const delta = msg.delta as { text?: string; type?: string; thinking?: string } | undefined;
      const deltaType = delta?.type ?? "";
      if (deltaType === "thinking_delta") {
        const thinking = delta?.thinking ?? delta?.text ?? "";
        if (thinking) this.emit("thought", thinking);
        return;
      }
      // `content_block_start` for a thinking block sometimes carries seed text.
      if (type === "content_block_start") {
        const block = msg.content_block as { type?: string; thinking?: string } | undefined;
        if (block?.type === "thinking" && block.thinking) {
          this.emit("thought", block.thinking);
          return;
        }
      }
      const text = extractDeltaText(msg);
      if (text) {
        this.fullText += text;
        this.emit("text", text);
      }
      return;
    }

    if (type === "tool_use" || type === "tool_call") {
      this.emit("tool", {
        name: String(msg.name ?? msg.toolName ?? "tool"),
        id: msg.id as string | undefined,
        input: msg.input ?? msg.toolInput,
        status: "pending",
      });
      return;
    }

    if (type === "tool_result" || type === "tool_call_result") {
      this.emit("tool", {
        ...(msg.name ? { name: String(msg.name) } : {}),
        id: (msg.tool_use_id as string) ?? (msg.id as string),
        status: msg.is_error === true ? "failed" : "completed",
      });
      return;
    }

    if (type === "result") {
      if (msg.is_error === true) {
        this.resultError = String(msg.result ?? msg.subtype ?? "error").slice(0, 400);
      }
      const resultText =
        typeof msg.result === "string"
          ? msg.result
          : extractAssistantText(msg) || this.fullText;
      if (resultText && !this.fullText.includes(resultText.slice(0, 40))) {
        this.fullText = resultText;
      }
      if (msg.session_id) this.claudeSessionId = String(msg.session_id);
      return;
    }

    // message wrapper
    if (msg.message && typeof msg.message === "object") {
      const text = extractAssistantText(msg);
      if (text) {
        this.fullText += text;
        this.emit("text", text);
      }
      const thought = extractThinkingText(msg);
      if (thought) this.emit("thought", thought);
    }
  }

  /** Pull an Anthropic-shape `usage` block off the message and add to the running turn total. */
  private accumulateUsage(msg: Record<string, unknown>): void {
    const usage = extractUsage(msg);
    if (!usage) return;
    // The stream re-sends the same usage numbers as it grows — accept the
    // maximum seen for each field so we don't double-count partial frames.
    this.turnUsage.inputTokens = Math.max(this.turnUsage.inputTokens, usage.inputTokens);
    this.turnUsage.outputTokens = Math.max(this.turnUsage.outputTokens, usage.outputTokens);
    this.turnUsage.cacheReadTokens = Math.max(
      this.turnUsage.cacheReadTokens,
      usage.cacheReadTokens,
    );
    this.turnUsage.cacheCreationTokens = Math.max(
      this.turnUsage.cacheCreationTokens,
      usage.cacheCreationTokens,
    );
  }

  /** Total tokens observed on this turn — read by run() before the `done` emit. */
  get usage(): ClaudeUsageDelta {
    return { ...this.turnUsage };
  }
}

function extractAssistantText(msg: Record<string, unknown>): string {
  const message = (msg.message ?? msg) as {
    role?: string;
    content?: unknown;
    delta?: { text?: string; type?: string; partial_json?: string };
  };
  // `text_delta` = reply chunk; `thinking_delta` = extended-thinking chunk.
  // Only fold text_delta into the reply — thinking is emitted separately.
  if (message.delta?.text && message.delta?.type !== "thinking_delta") {
    return message.delta.text;
  }
  return contentToText(message.content) ?? contentToText(msg.content) ?? "";
}

/** Pull extended-thinking text out of an assistant/message frame (non-streaming path). */
function extractThinkingText(msg: Record<string, unknown>): string {
  const message = (msg.message ?? msg) as { content?: unknown };
  return thinkingFromContent(message.content) ?? thinkingFromContent(msg.content) ?? "";
}

function thinkingFromContent(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const c of content) {
    if (c && typeof c === "object" && (c as { type?: string }).type === "thinking") {
      const t = c as { thinking?: string; text?: string };
      const body = t.thinking ?? t.text ?? "";
      if (body) parts.push(String(body));
    }
  }
  const joined = parts.join("");
  return joined || undefined;
}

function extractDeltaText(msg: Record<string, unknown>): string {
  const delta = msg.delta as { text?: string; type?: string } | undefined;
  if (delta?.type === "thinking_delta") return "";
  if (delta?.text) return delta.text;
  return "";
}

/**
 * Pull an Anthropic usage envelope off an assistant/result frame.
 * Fields per SSE / result: input_tokens, output_tokens,
 * cache_read_input_tokens, cache_creation_input_tokens.
 */
function extractUsage(msg: Record<string, unknown>): ClaudeUsageDelta | null {
  const candidates: unknown[] = [
    (msg.message as { usage?: unknown } | undefined)?.usage,
    msg.usage,
    (msg.result as { usage?: unknown } | undefined)?.usage,
  ];
  for (const raw of candidates) {
    if (!raw || typeof raw !== "object") continue;
    const u = raw as Record<string, unknown>;
    const inputTokens = numberField(u, "input_tokens", "inputTokens");
    const outputTokens = numberField(u, "output_tokens", "outputTokens");
    const cacheReadTokens = numberField(u, "cache_read_input_tokens", "cacheReadInputTokens");
    const cacheCreationTokens = numberField(
      u,
      "cache_creation_input_tokens",
      "cacheCreationInputTokens",
    );
    if (
      inputTokens > 0 ||
      outputTokens > 0 ||
      cacheReadTokens > 0 ||
      cacheCreationTokens > 0
    ) {
      return { inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens };
    }
  }
  return null;
}

function numberField(obj: Record<string, unknown>, ...keys: string[]): number {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0) return v;
  }
  return 0;
}

function extractToolUses(msg: Record<string, unknown>): Array<{ name: string; id?: string; input?: unknown }> {
  const message = msg.message as { content?: unknown } | undefined;
  const content = message?.content ?? msg.content;
  if (!Array.isArray(content)) return [];
  const out: Array<{ name: string; id?: string; input?: unknown }> = [];
  for (const c of content) {
    if (c && typeof c === "object" && (c as { type?: string }).type === "tool_use") {
      const t = c as { name?: string; id?: string; input?: unknown };
      out.push({ name: t.name ?? "tool", id: t.id, input: t.input });
    }
  }
  return out;
}

export type ClaudeToolResult = { id: string; status: "completed" | "failed"; output?: string };

/** `tool_result` blocks from a stream-json `user` frame (RFC-056). */
export function extractToolResults(msg: Record<string, unknown>): ClaudeToolResult[] {
  const message = msg.message as { content?: unknown } | undefined;
  const content = message?.content ?? msg.content;
  if (!Array.isArray(content)) return [];
  const out: ClaudeToolResult[] = [];
  for (const c of content) {
    if (!c || typeof c !== "object") continue;
    const r = c as { type?: string; tool_use_id?: string; content?: unknown; is_error?: boolean };
    if (r.type !== "tool_result" || !r.tool_use_id) continue;
    const output = typeof r.content === "string" ? r.content : contentToText(r.content);
    out.push({ id: r.tool_use_id, status: r.is_error ? "failed" : "completed", ...(output ? { output } : {}) });
  }
  return out;
}

function contentToText(content: unknown): string | undefined {
  if (typeof content === "string" && content.trim()) return content;
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const c of content) {
    if (typeof c === "string") parts.push(c);
    else if (c && typeof c === "object" && (c as { type?: string }).type === "text") {
      parts.push(String((c as { text?: string }).text ?? ""));
    }
    // "thinking" blocks are intentionally skipped — they surface via extractThinkingText.
  }
  const t = parts.join("");
  return t || undefined;
}

/**
 * Claude Code PreToolUse decision payload (current format).
 *
 * Claude Code only reads `hookSpecificOutput.permissionDecision` for PreToolUse.
 * Flat `{ decision, reason }` is silently discarded — the tool then falls through
 * to the native permission system, which in headless `-p` + `default` mode yields
 * "haven't granted it yet" even after the phone taps Approve.
 *
 * See: https://code.claude.com/docs/en/hooks (PreToolUse decision control)
 * and anthropics/claude-code#48760.
 */
export function buildPreToolUseDecision(
  decision: "allow" | "deny" | "ask" | "defer",
  reason: string,
): {
  hookSpecificOutput: {
    hookEventName: "PreToolUse";
    permissionDecision: "allow" | "deny" | "ask" | "defer";
    permissionDecisionReason: string;
  };
} {
  return {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Node hook: blocks Edit/Bash until ClankerSpanker host + phone approve.
 * Must emit hookSpecificOutput.permissionDecision (not flat decision/reason).
 */
/** `--tools Read,Grep` so a pre-flight allowlist actually removes other tools. */
export function claudeToolRestrictArgs(allowlist?: string[]): string[] {
  const tools = (allowlist ?? []).map((s) => s.trim()).filter((s) => s.length > 0);
  if (!tools.length) return [];
  return ["--tools", tools.join(",")];
}

/** Directories that actually exist, for `--add-dir` / settings. */
export function extraDirsForClaude(dirs?: string[]): string[] {
  if (!dirs?.length) return [];
  const out: string[] = [];
  for (const dir of dirs) {
    if (dir && existsSync(dir) && !out.includes(dir)) out.push(dir);
  }
  return out;
}

/** PreToolUse matcher. MCP tools (`mcp_*` / `mcp__*`) used to miss this and
 *  hang on Claude's headless TTY prompt — never reaching the phone bar. */
export const CLAUDE_PRETOOL_MATCHER =
  "Edit|Write|MultiEdit|NotebookEdit|Bash|Delete|Read|Grep|Glob|LS|NotebookRead|mcp_.*|mcp__.*";

/** Settings.json body: PreToolUse hook + optional extra-dir Read grants. */
export function buildClaudeHookSettings(
  hookPath: string,
  extraDirs: string[] = [],
  channel?: { approvalSock?: string; nodeBin?: string; protectedDirs?: string[] },
): Record<string, unknown> {
  const node = channel?.nodeBin?.trim() || "node";
  const nodeCmd = node.includes("/") ? JSON.stringify(node) : node;
  const protectedArgs = (channel?.protectedDirs ?? []).map((d) => " " + JSON.stringify(d)).join("");
  const command = channel?.approvalSock
    ? `${nodeCmd} ${JSON.stringify(hookPath)} ${JSON.stringify(channel.approvalSock)}${protectedArgs}`
    : `${nodeCmd} ${JSON.stringify(hookPath)}${protectedArgs ? ` ""${protectedArgs}` : ""}`;
  const settings: Record<string, unknown> = {
    hooks: {
      PreToolUse: [
        {
          matcher: CLAUDE_PRETOOL_MATCHER,
          hooks: [
            {
              type: "command",
              command,
              timeout: 600,
            },
          ],
        },
      ],
    },
  };
  if (extraDirs.length) {
    settings.permissions = {
      additionalDirectories: extraDirs,
      allow: extraDirs.map((d) => `Read(${d}/**)`),
    };
  }
  return settings;
}

/**
 * Env for one model-CLI turn. A sandboxed turn keeps the allow-list only.
 * The unsandboxed turn inherits the host environment with gateway and other
 * unrelated secrets removed. Neither path receives the host token: the
 * PreToolUse approval hook talks to the host only through the approval
 * socket (RFC-071), which can create and poll approvals and nothing else.
 */
export function claudeChildEnv(opts: {
  sandbox?: boolean;
  dispatchSessionId: string;
  hostBaseUrl: string;
  hostToken: string;
  profileEnv?: NodeJS.ProcessEnv;
}): NodeJS.ProcessEnv {
  if (opts.sandbox === true) {
    return explicitChildEnv({ ...(opts.profileEnv ?? {}), CI: "1" });
  }
  return {
    ...mergeScrubbedChildEnv(opts.profileEnv),
    PATH: agentPathEnv(),
    CI: "1",
  };
}

export const APPROVAL_HOOK_SOURCE = `#!/usr/bin/env node
import { createHash } from "crypto";
import { lstatSync, readFileSync, readlinkSync, realpathSync } from "fs";
import { createConnection } from "net";
import { homedir } from "os";
import { basename, dirname, isAbsolute, join, resolve, sep } from "path";

const sessionId = process.env.CLAUDE_DISPATCH_SESSION_ID;
const host = (process.env.CLAUDE_DISPATCH_HOST || "http://127.0.0.1:6996").replace(/\\/$/, "");
const token = process.env.CLAUDE_DISPATCH_TOKEN || "";
const approvalSock = process.argv[2] || "";
const COMPACT_THRESHOLD_BYTES = 512 * 1024;
const PREVIEW_CHARS = 8 * 1024;

/**
 * PreToolUse only honors hookSpecificOutput.permissionDecision.
 * Flat {decision, reason} is ignored → "haven't granted it yet" in headless.
 */
function decide(decision, reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: decision,
      permissionDecisionReason: reason || "",
    },
  }));
}

function log(msg) {
  try { process.stderr.write("[clankerspanker-hook] " + msg + "\\n"); } catch { /* ignore */ }
}

function pollWaitMs() {
  const n = Number(process.env.CLAUDE_APPROVAL_POLL_MS);
  if (Number.isFinite(n) && n >= 0 && n <= 1500) return n;
  return 1500;
}

function compactToolInput(input) {
  let raw = "";
  try { raw = JSON.stringify(input); } catch { return input; }
  if (Buffer.byteLength(raw, "utf8") <= COMPACT_THRESHOLD_BYTES) return input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    const sha256 = createHash("sha256").update(raw).digest("hex");
    return { _truncated: true, bytes: Buffer.byteLength(raw, "utf8"), sha256, preview: raw.slice(0, PREVIEW_CHARS) };
  }
  const out = {};
  for (const [k, v] of Object.entries(input)) {
    if (typeof v === "string" && Buffer.byteLength(v, "utf8") > PREVIEW_CHARS) {
      const sha256 = createHash("sha256").update(v).digest("hex");
      out[k] = v.slice(0, PREVIEW_CHARS) + "\\n... [truncated " + Buffer.byteLength(v, "utf8") + " bytes, sha256=" + sha256 + "]";
    } else {
      out[k] = v;
    }
  }
  return out;
}

function brokerCall(sockPath, msg) {
  return new Promise((resolve, reject) => {
    const sock = createConnection(sockPath);
    let buf = "";
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error("approval socket timeout"));
    }, 20000);
    sock.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    sock.on("data", (d) => { buf += d; });
    sock.on("end", () => {
      clearTimeout(timer);
      try { resolve(JSON.parse(buf.trim())); }
      catch { reject(new Error("bad approval response")); }
    });
    sock.write(JSON.stringify(msg) + "\\n");
    sock.end();
  });
}

async function waitStatus(readStatus) {
  const deadline = Date.now() + 10 * 60 * 1000;
  const wait = pollWaitMs();
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, wait));
    const st = await readStatus();
    if (!st) continue;
    if (st.status === "approved") {
      log("approved");
      decide("allow", st.comment || "approved on phone");
      process.exit(0);
    }
    if (st.status === "rejected") {
      log("rejected");
      decide("deny", st.comment || "rejected on phone");
      process.exit(0);
    }
  }
  log("timed out waiting for approval");
  decide("deny", "approval timed out (10m)");
  process.exit(0);
}

// Host config/state directories hold the gateway token. Read-only tools that
// target or contain them go to phone approval; ordinary reads outside them
// pass through with no decision so Claude Code's own permission rules apply.
const effectivePlatform = process.env.CS_HOOK_PLATFORM || process.platform;
const caseInsensitive = effectivePlatform === "darwin" || effectivePlatform === "win32";

function normCompare(p) {
  return caseInsensitive ? p.toLowerCase() : p;
}

function canonicalPath(p, depth = 0) {
  if (depth > 32) return resolve(p);
  let cur = resolve(p);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      try {
        if (lstatSync(cur).isSymbolicLink()) {
          const target = resolve(dirname(cur), readlinkSync(cur));
          const resolvedTarget = canonicalPath(target, depth + 1);
          return tail.length ? join(resolvedTarget, ...tail) : resolvedTarget;
        }
      } catch {}
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
  return resolve(p);
}

function protectedDirs() {
  const dirs = [join(homedir(), ".grok-dispatch")];
  for (const a of process.argv.slice(3)) if (a) dirs.push(a);
  return dirs.map((d) => normCompare(canonicalPath(d)));
}

function pathTouchesProtected(value, cwd) {
  if (typeof value !== "string" || !value) return false;
  if (/\\.grok-dispatch/i.test(value)) return true;
  let t = value;
  if (t === "~" || t.startsWith("~/")) t = join(homedir(), t.slice(1));
  else if (t.startsWith("~")) return true;
  if (!isAbsolute(t)) t = resolve(cwd || process.cwd(), t);
  const c = normCompare(canonicalPath(t));
  const cSep = c.endsWith(sep) ? c : c + sep;
  return protectedDirs().some((d) => {
    const dSep = d.endsWith(sep) ? d : d + sep;
    return c === d || c.startsWith(dSep) || d.startsWith(cSep);
  });
}

function readTouchesProtected(toolName, toolInput, cwd) {
  if (!toolInput || typeof toolInput !== "object") {
    return pathTouchesProtected(cwd || process.cwd(), cwd);
  }
  let sawPath = false;
  for (const key of ["file_path", "path", "notebook_path", "directory"]) {
    if (typeof toolInput[key] === "string" && toolInput[key].trim()) {
      sawPath = true;
      if (pathTouchesProtected(toolInput[key], cwd)) return true;
    }
  }
  for (const key of ["pattern", "glob"]) {
    const v = toolInput[key];
    if (typeof v === "string" && /\\.grok-dispatch/i.test(v)) return true;
  }
  // Grep/Glob/LS with no explicit path search cwd — escalate if cwd is inside
  // or contains a protected directory (e.g. cwd is ~ or /).
  if (!sawPath) {
    return pathTouchesProtected(cwd || process.cwd(), cwd);
  }
  return false;
}

async function main() {
  let input = "";
  try {
    input = readFileSync(0, "utf8");
  } catch {
    input = "";
  }
  let payload = {};
  try { payload = JSON.parse(input || "{}"); } catch { payload = {}; }

  const toolName = payload.tool_name || payload.toolName || payload.tool || "Tool";
  const toolInput = payload.tool_input || payload.toolInput || payload.input || {};
  const title = typeof toolInput === "object" && toolInput.file_path
    ? toolName + ": " + toolInput.file_path
    : typeof toolInput === "object" && toolInput.command
      ? toolName + ": " + String(toolInput.command).slice(0, 80)
      : String(toolName);

  // Read-only tools outside protected paths pass through with NO decision so
  // Claude Code's own permission rules still apply (never auto-allow ~/.ssh, etc.).
  const safe = /^(Read|Grep|Glob|LS|NotebookRead)$/i.test(String(toolName));
  if (safe && !readTouchesProtected(toolName, toolInput, payload.cwd)) {
    process.exit(0);
  }

  const wireInput = compactToolInput(toolInput);
  // Forward the shell's actual working directory so Bash path checks resolve
  // relative paths against it (after an approved cd).
  const hookCwd = typeof payload.cwd === "string" && payload.cwd.trim() && payload.cwd.length <= 4096
    ? payload.cwd
    : undefined;

  try {
    if (approvalSock) {
      log("requesting approval for " + title);
      const created = await brokerCall(approvalSock, {
        op: "create",
        toolName,
        title,
        toolInput: wireInput,
        ...(hookCwd !== undefined ? { cwd: hookCwd } : {}),
      });
      if (!created || created.ok !== true || !created.approvalId) {
        log("create failed");
        decide("deny", "approval create failed");
        process.exit(0);
      }
      const approvalId = created.approvalId;
      await waitStatus(async () => {
        const st = await brokerCall(approvalSock, { op: "poll", approvalId });
        if (!st || st.ok !== true) throw new Error("approval poll failed");
        return st;
      });
      return;
    }

    if (!sessionId || !token) {
      log("missing CLAUDE_DISPATCH_SESSION_ID or CLAUDE_DISPATCH_TOKEN");
      decide("deny", "ClankerSpanker hook missing session/token env");
      process.exit(0);
    }

    log("requesting approval for " + title);
    const createRes = await fetch(host + "/internal/claude-approval", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + token,
      },
      body: JSON.stringify({
        sessionId,
        toolName,
        title,
        toolInput: wireInput,
        ...(hookCwd !== undefined ? { cwd: hookCwd } : {}),
      }),
    });
    if (!createRes.ok) {
      const t = await createRes.text();
      log("create failed: " + t.slice(0, 200));
      decide("deny", "approval create failed: " + t.slice(0, 200));
      process.exit(0);
    }
    const { approvalId } = await createRes.json();
    await waitStatus(async () => {
      const poll = await fetch(host + "/internal/claude-approval/" + approvalId, {
        headers: { Authorization: "Bearer " + token },
      });
      if (!poll.ok) return null;
      return poll.json();
    });
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    log("error: " + msg);
    decide("deny", "hook error: " + msg);
    process.exit(0);
  }
}

main();
`;
