// Extracted from session-manager.ts (RFC-051 phase A). Behavior unchanged.
import { basename, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import type { DispatchSession, PendingApproval, PendingQuestion, TranscriptEntry } from "../types.js";
import { extraDirsAgentNote } from "../sessions/files.js";
import { wrapWithProfileSystemPrompt } from "../profiles.js";
import { AcpClient } from "./client.js";

export function now(): string {
  return new Date().toISOString();
}

/** Default TTL for a pending approval / question before the sweeper auto-fails it. */
export const DEFAULT_APPROVAL_TTL_MS = 24 * 60 * 60_000;
/** How often the sweeper walks live sessions looking for expired items. */
export const APPROVAL_SWEEP_INTERVAL_MS = 60_000;

export function expiresInIso(ms: number): string {
  return new Date(Date.now() + ms).toISOString();
}

/**
 * Tiny allowlist of read-only Bash commands eligible for phone-less
 * auto-approval. Everything outside this set goes to phone approval.
 * Commands that read files (cat, ls <path>) are additionally
 * restricted to paths that resolve via realpath strictly inside the
 * project cwd and never touch .env, /proc, ~, or host config directories.
 * `grep` and `rg` are deliberately excluded: their flag parsers had repeated
 * bypasses, and Claude's own Grep tool is path-checked instead.
 */
export const SAFE_BASH_COMMANDS: ReadonlySet<string> = new Set([
  "pwd",
  "ls",
  "git",
  "cat",
]);

/**
 * Only the three core read-only git subcommands are auto-approved.
 * The subcommand must appear directly after `git` (no pre-subcommand flags).
 */
export const SAFE_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "status",
  "diff",
  "log",
]);

const UNSAFE_ARG_PATTERNS: ReadonlyArray<RegExp> = [
  /^-o/,
  /^--output/,
  /^--pre/,
  /^--hostname-bin/,
  /^--ext-diff/,
  /^--textconv/,
  /^--config-env/,
  /^--exec-path/,
  /^--paginate$/,
  /^--open-files-in-pager/,
  /^--upload-pack/,
  /^--receive-pack/,
  /^--no-index$/,
];

const SAFE_CAT_LONG_FLAGS = new Set([
  "--number",
  "--number-nonblank",
  "--squeeze-blank",
  "--show-ends",
  "--show-tabs",
  "--show-nonprinting",
  "--show-all",
]);

/** A plain command word: no path, no quoting. */
const COMMAND_WORD = /^[A-Za-z0-9_.+-]+$/;

export interface SafeBashOptions {
  /** Project boundary: resolved targets must stay inside this directory. */
  cwd?: string;
  /**
   * The shell's actual working directory (PreToolUse `cwd`) after an approved
   * `cd`. Relative paths resolve against it; the project boundary stays `cwd`.
   */
  shellCwd?: string;
  protectedDirs?: string[];
  platform?: NodeJS.Platform;
}

export function isCaseInsensitivePlatform(platform: NodeJS.Platform = process.platform): boolean {
  return platform === "darwin" || platform === "win32";
}

function normForCompare(p: string, platform: NodeJS.Platform = process.platform): string {
  return isCaseInsensitivePlatform(platform) ? p.toLowerCase() : p;
}

/**
 * Resolve a path the way the filesystem would, following symlinks on the
 * deepest existing part, so a symlink that points outside cwd or into the
 * host config directory is seen for what it is.
 */
export function canonicalPath(p: string, depth = 0): string {
  if (depth > 32) return resolve(p);
  let cur = resolve(p);
  const tail: string[] = [];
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
      } catch {
        // missing component
      }
      const parent = dirname(cur);
      if (parent === cur) return resolve(p);
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
  return resolve(p);
}

/** Host directories that hold the gateway token (config.json) and state. */
export function hostSecretDirs(dataDir?: string, configPath?: string): string[] {
  const dirs = new Set<string>([join(homedir(), ".grok-dispatch")]);
  if (dataDir?.trim()) dirs.add(resolve(dataDir));
  const cfg = configPath ?? process.env.GROK_DISPATCH_CONFIG;
  if (cfg?.trim()) dirs.add(dirname(resolve(cfg)));
  return [...dirs];
}

function expandHome(token: string): string | null {
  if (token === "~" || token.startsWith("~/")) return join(homedir(), token.slice(1));
  if (token.startsWith("~")) return null;
  return token;
}

/**
 * True when `candidate` is inside `dir` OR is an ancestor that contains `dir`
 * (e.g. searching `~` or `/` would reach `~/.grok-dispatch`).
 */
export function pathInsideOrContains(
  candidate: string,
  dir: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const c = normForCompare(canonicalPath(candidate), platform);
  const d = normForCompare(canonicalPath(dir), platform);
  const dSep = d.endsWith(sep) ? d : d + sep;
  const cSep = c.endsWith(sep) ? c : c + sep;
  return c === d || c.startsWith(dSep) || d.startsWith(cSep);
}

export function pathTouchesOrContainsProtected(
  value: string,
  cwd: string,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!value) return false;
  if (/\.grok-dispatch/i.test(value)) return true;
  const expanded = expandHome(value);
  if (expanded === null) return true;
  const abs = isAbsolute(expanded) ? expanded : resolve(cwd || process.cwd(), expanded);
  return dirs.some((d) => pathInsideOrContains(abs, d, platform));
}

function isDotEnvPath(p: string): boolean {
  return /^\.env(\..+)?$/i.test(basename(p));
}

function isProcPath(p: string): boolean {
  const norm = resolve(p);
  return norm === "/proc" || norm.startsWith("/proc/");
}

function isBlockedTarget(
  raw: string,
  cwd: string,
  dirs: string[],
  platform: NodeJS.Platform,
): boolean {
  if (raw.startsWith("~")) return true;
  if (/\.grok-dispatch/i.test(raw)) return true;
  if (isDotEnvPath(raw)) return true;
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
  if (isProcPath(abs)) return true;
  const real = canonicalPath(abs);
  if (isDotEnvPath(real) || isProcPath(real)) return true;
  return dirs.some((d) => pathInsideOrContains(real, d, platform));
}

export function resolvesInsideProjectCwd(
  rawPath: string,
  cwd: string | undefined,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
  resolveFrom?: string,
): boolean {
  if (!cwd?.trim()) return false;
  const from = resolveFrom?.trim() ? resolveFrom : cwd;
  if (isBlockedTarget(rawPath, from, dirs, platform)) return false;
  const base = canonicalPath(cwd);
  const relBase = canonicalPath(from);
  const abs = isAbsolute(rawPath) ? rawPath : resolve(relBase, rawPath);
  const target = canonicalPath(abs);
  if (isDotEnvPath(target) || isProcPath(target)) return false;
  if (dirs.some((d) => pathInsideOrContains(target, d, platform))) return false;
  const baseNorm = normForCompare(base, platform);
  const targetNorm = normForCompare(target, platform);
  const baseSep = baseNorm.endsWith(sep) ? baseNorm : baseNorm + sep;
  return targetNorm === baseNorm || targetNorm.startsWith(baseSep);
}

function checkGitArgs(
  rest: string[],
  cwd: string | undefined,
  dirs: string[],
  platform: NodeJS.Platform,
  from?: string,
): boolean {
  const sub = rest[0];
  if (!sub || sub.startsWith("-") || !SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
  const args = rest.slice(1);
  if (args.some((t) => (t.startsWith("-c") && !t.startsWith("--")) || t === "-p")) return false;
  let afterDashDash = false;
  for (const t of args) {
    if (t === "--") {
      afterDashDash = true;
      continue;
    }
    if (t.startsWith("~") || /\.grok-dispatch/i.test(t) || t.startsWith("/proc")) return false;
    if (isDotEnvPath(t)) return false;
    if (afterDashDash || (!t.startsWith("-") && (t.startsWith("/") || t.startsWith(".") || t.includes("/")))) {
      if (cwd?.trim()) {
        if (!resolvesInsideProjectCwd(t, cwd, dirs, platform, from)) return false;
      } else if (t.startsWith("/") || t.startsWith("..")) {
        return false;
      }
    }
  }
  return true;
}

function checkLsArgs(
  rest: string[],
  cwd: string | undefined,
  dirs: string[],
  platform: NodeJS.Platform,
  from?: string,
): boolean {
  const paths: string[] = [];
  let afterDashDash = false;
  for (const t of rest) {
    if (!afterDashDash && t === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && t.startsWith("-")) continue;
    paths.push(t);
  }
  if (paths.length === 0) {
    if (!cwd?.trim()) return !from?.trim() || (!isProcPath(canonicalPath(from)) && !dirs.some((d) => pathInsideOrContains(from, d, platform)));
    return resolvesInsideProjectCwd(".", cwd, dirs, platform, from);
  }
  return paths.every((p) => resolvesInsideProjectCwd(p, cwd, dirs, platform, from));
}

function checkCatArgs(
  rest: string[],
  cwd: string | undefined,
  dirs: string[],
  platform: NodeJS.Platform,
  from?: string,
): boolean {
  const paths: string[] = [];
  let afterDashDash = false;
  for (const t of rest) {
    if (!afterDashDash && t === "--") {
      afterDashDash = true;
      continue;
    }
    if (!afterDashDash && t.startsWith("-")) {
      if (/^-[nbseEtTvAu]+$/.test(t) || SAFE_CAT_LONG_FLAGS.has(t)) continue;
      return false;
    }
    paths.push(t);
  }
  if (paths.length === 0) return false;
  return paths.every((p) => resolvesInsideProjectCwd(p, cwd, dirs, platform, from));
}

/**
 * Directory relative Bash paths resolve against. Returns the project cwd when
 * no shell cwd was reported, the shell cwd when it is an absolute path (or
 * resolvable against the project), and null when the reported shell cwd is
 * unusable (e.g. `~user`), which fails closed.
 */
function shellResolveBase(shellCwd: string | undefined, cwd: string | undefined): string | null | undefined {
  if (typeof shellCwd !== "string" || !shellCwd.trim()) return cwd;
  const t = shellCwd.trim();
  const expanded = expandHome(t);
  if (expanded === null) return null;
  if (isAbsolute(expanded)) return expanded;
  if (cwd?.trim()) return resolve(cwd, expanded);
  return null;
}

/**
 * Return true if the given bash command string is safe to auto-approve.
 *
 * Strict by design: only the tiny allowlist (pwd, ls, git status/diff/log,
 * and project-scoped cat) is auto-approved. `grep`/`rg` always go to phone
 * approval. Anything else — shell
 * metacharacters, quoting, redirection, .env, /proc, ~, protected dirs, or
 * paths resolving outside cwd — goes to phone approval.
 */
export function isSafeBashCommand(command: string, opts?: SafeBashOptions): boolean {
  if (typeof command !== "string") return false;
  if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(command)) return false;
  const trimmed = command.trim();
  if (!trimmed) return false;
  if (/[;&|<>(){}\[\]$'"\\`!#*?]/.test(trimmed)) return false;

  const tokens = trimmed.split(/ +/).filter(Boolean);
  if (tokens.length === 0) return false;
  if (tokens.some((t) => t.includes("="))) return false;
  const head = tokens[0]!;
  if (!COMMAND_WORD.test(head)) return false;
  if (!SAFE_BASH_COMMANDS.has(head)) return false;

  const rest = tokens.slice(1);
  if (rest.some((t) => UNSAFE_ARG_PATTERNS.some((re) => re.test(t)))) return false;

  const cwd = opts?.cwd;
  const dirs = opts?.protectedDirs ?? hostSecretDirs();
  const platform = opts?.platform ?? process.platform;
  const from = shellResolveBase(opts?.shellCwd, cwd);
  if (from === null) return false;

  if (head === "pwd") {
    return rest.every((t) => t === "-L" || t === "-P");
  }
  if (head === "git") {
    // git reads the repository of the shell's cwd; that cwd must be inside the project.
    if (cwd?.trim() && from?.trim() && !resolvesInsideProjectCwd(".", cwd, dirs, platform, from)) return false;
    if (!cwd?.trim() && from?.trim() && opts?.shellCwd?.trim()) {
      // no project boundary known: still refuse a shell cwd in a protected dir
      if (isProcPath(canonicalPath(from)) || dirs.some((d) => pathInsideOrContains(from, d, platform))) return false;
    }
    return checkGitArgs(rest, cwd, dirs, platform, from);
  }
  if (head === "ls") {
    return checkLsArgs(rest, cwd, dirs, platform, from);
  }
  if (head === "cat") {
    return checkCatArgs(rest, cwd, dirs, platform, from);
  }
  return false;
}

/**
 * True when a Bash command names or resolves into/around the host config/state
 * directory (case-insensitive on macOS/Windows).
 */
export function bashReferencesHostSecrets(
  command: string,
  cwd: string,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (/\.grok-dispatch/i.test(command)) return true;
  for (const raw of command.trim().split(/ +/).filter(Boolean).slice(1)) {
    const tok = raw.includes("=") ? raw.slice(raw.indexOf("=") + 1) : raw;
    if (pathTouchesOrContainsProtected(tok, cwd, dirs, platform)) return true;
  }
  return false;
}

/**
 * Check whether a Grok ACP read/search permission request is safe to
 * auto-approve: every path it references must resolve inside the session cwd
 * and must not touch or contain a protected host directory, .env, /proc, or ~.
 */
export function isGrokReadOrSearchAutoApprovable(
  toolCall: { title?: string; rawInput?: unknown; locations?: Array<{ path?: string }> },
  cwd: string | undefined,
  dirs: string[],
  platform: NodeJS.Platform = process.platform,
): boolean {
  const paths: string[] = [];
  if (Array.isArray(toolCall.locations)) {
    for (const loc of toolCall.locations) {
      if (typeof loc?.path === "string" && loc.path.trim()) paths.push(loc.path.trim());
    }
  }
  const raw = toolCall.rawInput;
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    for (const key of [
      "file_path",
      "filePath",
      "target_file",
      "path",
      "directory",
      "notebook_path",
      "file",
      "target",
      "cwd",
    ]) {
      const v = rec[key];
      if (typeof v === "string" && v.trim()) paths.push(v.trim());
    }
    if (Array.isArray(rec.paths)) {
      for (const v of rec.paths) {
        if (typeof v === "string" && v.trim()) paths.push(v.trim());
      }
    }
    for (const key of ["pattern", "glob"]) {
      const v = rec[key];
      if (typeof v === "string" && /\.grok-dispatch/i.test(v)) return false;
    }
  }
  if (typeof toolCall.title === "string") {
    if (/\.grok-dispatch/i.test(toolCall.title)) return false;
    if (/(?:^|\s)~(?:\/|\s|$)/.test(toolCall.title)) return false;
    if (/(?:^|\s)\/proc(?:\/|\s|$)/.test(toolCall.title)) return false;
    if (/(?:^|[\s/])\.env(?:\.[A-Za-z0-9_-]+)?(?:\s|$)/.test(toolCall.title)) return false;
  }
  // Fail closed: with no recognized path (title-only requests such as
  // "Read /etc/passwd", or unknown input keys) the target cannot be checked,
  // so the request goes to phone approval.
  if (paths.length === 0) return false;
  return paths.every((p) => resolvesInsideProjectCwd(p, cwd, dirs, platform));
}

/**
 * Derive a stable signature for a Claude approval used by the
 * "Always this session" allowlist. Key format: `claude:<tool>:<primary-arg>`.
 * `Edit`, `Write` → file_path; `Bash` → the full command; others → tool name.
 */
export function claudeApprovalSignature(toolName: string, toolInput: unknown): string {
  const input = (toolInput ?? {}) as Record<string, unknown>;
  const t = toolName.toLowerCase();
  if (t === "bash") {
    const cmd = String(input.command ?? "").trim();
    return `claude:bash:${cmd}`;
  }
  if (t === "edit" || t === "write" || t === "multiedit" || t === "notebookedit") {
    const p = String(input.file_path ?? input.path ?? "").trim();
    return `claude:${t}:${p}`;
  }
  if (t === "delete") {
    const p = String(input.file_path ?? input.path ?? "").trim();
    return `claude:delete:${p}`;
  }
  return `claude:${t}`;
}

/**
 * Signature for a Grok ACP session/request_permission approval. Uses
 * `<kind>:<title>` — narrower than kind alone, so approving "Edit file X" won't
 * silently greenlight "Edit file Y".
 */
export function grokApprovalSignature(kind: string | undefined, title: string): string {
  return `grok:${(kind ?? "other").toLowerCase()}:${title.trim()}`;
}

/**
 * Continuation prompt used when the user resolves an approval after the agent
 * process is gone (host restart). Tapping Approve must resume work, not park
 * the session as "your turn" and wait for a manual follow-up.
 */
export function buildOrphanedApprovalResumePrompt(opts: {
  decision: "approve" | "reject";
  title: string;
  rawInput?: unknown;
  comment?: string;
}): string {
  let input = "";
  if (opts.rawInput !== undefined) {
    try {
      input = `\nTool input:\n${JSON.stringify(opts.rawInput, null, 2).slice(0, 2000)}`;
    } catch {
      input = `\nTool input: ${String(opts.rawInput).slice(0, 500)}`;
    }
  }
  const comment = opts.comment?.trim() ? `\nUser comment: ${opts.comment.trim()}` : "";
  if (opts.decision === "approve") {
    return (
      `[Host continuation] The previous turn was interrupted (host restarted) while waiting for permission to run:\n` +
      `${opts.title}${input}${comment}\n\n` +
      `The user APPROVED this action. Continue the original task from where you left off. ` +
      `Perform this approved action now — do not re-ask for permission for this specific action. ` +
      `Do not restart work that already completed.`
    );
  }
  return (
    `[Host continuation] The previous turn was interrupted while waiting for permission to run:\n` +
    `${opts.title}${input}${comment}\n\n` +
    `The user REJECTED this action. Do not perform it. Continue only if you can another way, otherwise explain what's blocked.`
  );
}

export function toolNameFromParkedApproval(approval: PendingApproval): string {
  const fromTitle = approval.title.split(":")[0]?.trim();
  if (fromTitle) return fromTitle;
  return approval.kind === "execute" ? "Bash" : "Write";
}

/**
 * Does the incoming approval signature satisfy any entry in a profile-scoped
 * allowlist? Rules:
 *   - Exact match: `"claude:bash:git status"` matches only that command.
 *   - Prefix match: `"claude:bash"` matches every bash invocation.
 *   - Trailing `/*` on an edit/write/multiedit/etc. entry matches a
 *     directory: `"claude:edit:/repo/tests/*"` covers any edit under tests/.
 */
export function matchesProfileAllowlist(sig: string, allowlist: readonly string[]): boolean {
  for (const raw of allowlist) {
    const entry = raw.trim();
    if (!entry) continue;
    if (entry === sig) return true;
    if (entry.endsWith("/*")) {
      const stem = entry.slice(0, -2);
      if (sig === stem || sig.startsWith(stem + "/")) return true;
      continue;
    }
    // Bare-tool prefix (`claude:bash`) matches every specific arg.
    const colonCount = (entry.match(/:/g) ?? []).length;
    if (colonCount === 1 && (sig === entry || sig.startsWith(entry + ":"))) return true;
  }
  return false;
}

export function botTaggedTitle(title: string): string {
  const t = title.trim();
  if (/^<bot>/i.test(t)) return t;
  return `<bot> ${t}`;
}

export function shortTitle(prompt: string, explicit?: string): string {
  if (explicit?.trim()) return explicit.trim().slice(0, 80);
  const line = prompt.trim().split(/\n/)[0] ?? "Untitled task";
  return line.length > 72 ? line.slice(0, 69) + "…" : line;
}

/** True when the opening-turn user bubble is already on the session (dispatch wrote it). */
export function lastUserTextIs(session: { transcript?: TranscriptEntry[] }, text: string): boolean {
  const last = session.transcript?.at(-1);
  return last?.role === "user" && last.text === text;
}

/**
 * After `session/prompt` returns for a Grok turn, decide whether the session
 * should flip to `idle`. Reads only the *persisted* session — the in-memory
 * LiveSession bookkeeping maps used to be the source of truth here, but they
 * drifted (see RFC-019) and stranded sessions on `running` forever when a
 * cleared `AskUserQuestion` left a phantom entry behind.
 *
 * Returns `false` for terminal states (`cancelled` / `failed`), for states
 * that are legitimately waiting on the user (`awaiting_approval` /
 * `awaiting_question`), and for any session that still carries a persisted
 * `pendingApproval` or `pendingQuestion`. Everything else flips.
 */
export function shouldFlipToIdleAfterTurn(
  session: Pick<DispatchSession, "status" | "pendingApproval" | "pendingQuestion">,
): boolean {
  const s = session.status;
  if (s === "cancelled" || s === "failed") return false;
  if (s === "awaiting_approval" || s === "awaiting_question") return false;
  if (session.pendingApproval != null) return false;
  if (session.pendingQuestion != null) return false;
  return true;
}

/**
 * Remove every entry in a `pendingQuestions` map that belongs to a given
 * `toolCallId`. Used when the underlying `AskUserQuestion` tool call
 * finishes so the LiveSession bookkeeping doesn't lie to
 * `shouldFlipToIdleAfterTurn` (RFC-019).
 *
 * Returns the count of drained entries so callers can log / assert.
 */
export function drainPendingQuestionsByToolCall(
  map: Map<string, PendingQuestion & { rpcId?: number | string }>,
  toolCallId: string | undefined,
): number {
  if (!toolCallId) return 0;
  let drained = 0;
  for (const [qid, q] of map) {
    if (q.toolCallId === toolCallId) {
      map.delete(qid);
      drained += 1;
    }
  }
  return drained;
}

/**
 * First-turn Grok ACP prompt. Profile instructions are injected here (ACP has
 * no systemPrompt field) and skipped on resume / follow-up.
 */
export function composeGrokOpeningPrompt(opts: {
  prompt: string;
  planMode?: boolean;
  extraDirs?: string[];
  systemPrompt?: string;
}): string {
  let promptText = opts.prompt;
  if (opts.planMode) {
    promptText =
      `[Plan mode] Explore the codebase and write a concrete implementation plan before making any file edits. ` +
      `Present the plan for approval before implementing.\n\n${opts.prompt}`;
  }
  promptText = extraDirsAgentNote(opts.extraDirs) + promptText;
  return wrapWithProfileSystemPrompt(promptText, opts.systemPrompt, { fresh: true });
}

export interface LiveSession {
  session: DispatchSession;
  client: AcpClient;
  pendingApprovals: Map<string, PendingApproval & { rpcId?: number | string; source?: "grok" | "claude" }>;
  pendingQuestions: Map<string, PendingQuestion & { rpcId?: number | string }>;
  assistantBuffer: string;
  thoughtBuffer: string;
}

export interface ClaudeHookApproval {
  id: string;
  sessionId: string;
  status: "pending" | "approved" | "rejected";
  title: string;
  toolName: string;
  toolInput?: unknown;
  comment?: string;
  createdAt: string;
}

export interface BotRunState {
  sessionId: string;
  cancelled: boolean;
  abort: AbortController;
  pending?: {
    approvalId: string;
    resolve: (d: { decision: "approve" | "reject"; comment?: string }) => void;
    reject: (err: Error) => void;
  };
}

/**
 * Manages dispatched sessions: Grok (ACP) + Claude Code (stream-json + phone hooks).
 */
