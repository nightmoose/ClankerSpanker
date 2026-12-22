import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { callApprovalBroker, startApprovalBroker } from "./approval-broker.js";
import {
  isGrokReadOrSearchAutoApprovable,
  isSafeBashCommand,
  pathTouchesOrContainsProtected,
} from "./acp/session-helpers.js";
import { handleGrokAgentMessage } from "./acp/runners/grok-events.js";
import { fakeContext, fakeSession } from "./acp/runners/fake-context.test.js";
import type { LiveSession } from "./acp/session-helpers.js";
import { assertOutboxPath, resolveUnderCwd } from "./bot/tools/paths.js";
import { APPROVAL_HOOK_SOURCE } from "./claude/runner.js";
import {
  ANTIGRAVITY_PROVIDER_ENV,
  GROK_PROVIDER_ENV,
  mergeScrubbedChildEnv,
  scrubHostEnv,
} from "./env-scrub.js";
import { AntigravityRunner } from "./antigravity/runner.js";
import { AcpClient } from "./acp/client.js";
import type { DispatchSession } from "./types.js";

// Pass 4 hardening tests: >64 KB approvals, hook Read passthrough,
// parent-dir containment, case-insensitive macOS protected paths,
// tiny project-scoped Bash allowlist, bot resolveUnderCwd symlink escape,
// and Grok/Antigravity env scrub + path checks.

describe("approval-broker >64 KB Write payloads", () => {
  it("accepts a >64 KB Write approval through the broker without payload too large", async () => {
    const received: Array<{ toolName: string; bytes: number }> = [];
    const broker = await startApprovalBroker({
      sessionId: "sess-large-write",
      async create(body) {
        const content = String((body.toolInput as { content?: string })?.content ?? "");
        received.push({ toolName: body.toolName, bytes: Buffer.byteLength(content, "utf8") });
        return { approvalId: "ap-big-1" };
      },
      async poll() {
        return { status: "approved", comment: "ok" };
      },
    });
    try {
      const bigContent = "A".repeat(120 * 1024);
      const res = await callApprovalBroker(broker.socketPath, {
        op: "create",
        toolName: "Write",
        title: "Write: big.txt",
        toolInput: { file_path: "/tmp/big.txt", content: bigContent },
      });
      expect(res).toEqual({ ok: true, approvalId: "ap-big-1" });
      expect(received).toEqual([{ toolName: "Write", bytes: 120 * 1024 }]);
    } finally {
      broker.close();
    }
  });

  it("compacts >512 KB Write toolInput in the hook with a SHA-256 preview and still succeeds", async () => {
    let seenContent = "";
    const broker = await startApprovalBroker({
      sessionId: "sess-huge-hook",
      async create(body) {
        seenContent = String((body.toolInput as { content?: string })?.content ?? "");
        return { approvalId: "ap-huge-1" };
      },
      async poll() {
        return { status: "approved", comment: "approved big write" };
      },
    });
    const root = mkdtempSync(join(tmpdir(), "cs-p4-hookbig-"));
    try {
      const hook = join(root, "hook.mjs");
      writeFileSync(hook, APPROVAL_HOOK_SOURCE);
      const huge = "B".repeat(700 * 1024);
      const r = await new Promise<{ status: number | null; stdout: string }>((resolve, reject) => {
        const child = spawn(process.execPath, [hook, broker.socketPath], {
          env: { PATH: process.env.PATH ?? "", CLAUDE_APPROVAL_POLL_MS: "5" },
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (c) => (stdout += c));
        child.on("error", reject);
        child.on("close", (status) => resolve({ status, stdout }));
        child.stdin.end(
          JSON.stringify({
            tool_name: "Write",
            tool_input: { file_path: join(root, "huge.txt"), content: huge },
            cwd: root,
          }),
        );
      });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('"permissionDecision":"allow"');
      expect(seenContent).toContain("[truncated ");
      expect(seenContent).toContain("sha256=");
    } finally {
      broker.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("hook Read/Grep/Glob/LS passthrough, parent-dir containment, and macOS case-insensitivity", () => {
  let root = "";
  let stateDir = "";
  let projectDir = "";
  let hookPath = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cs-p4-hook-"));
    stateDir = join(root, "MyStateDir");
    projectDir = join(root, "repo");
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(stateDir, "config.json"), '{"hostToken":"secret"}');
    writeFileSync(join(projectDir, "README.md"), "hello");
    hookPath = join(root, "hook.mjs");
    writeFileSync(hookPath, APPROVAL_HOOK_SOURCE);
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function runHook(payload: unknown, extraEnv: Record<string, string> = {}) {
    return spawnSync(process.execPath, [hookPath, "", stateDir], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      cwd: projectDir,
      env: { PATH: process.env.PATH ?? "", ...extraEnv },
      timeout: 10000,
    });
  }

  it("returns NO decision (passthrough) for ordinary Read including ~/.ssh/id_ed25519", () => {
    const ordinary = runHook({
      tool_name: "Read",
      tool_input: { file_path: join(projectDir, "README.md") },
      cwd: projectDir,
    });
    expect(ordinary.status).toBe(0);
    expect(ordinary.stdout.trim()).toBe("");

    const sshKey = runHook({
      tool_name: "Read",
      tool_input: { file_path: join(homedir(), ".ssh", "id_ed25519") },
      cwd: projectDir,
    });
    expect(sshKey.status).toBe(0);
    expect(sshKey.stdout.trim()).toBe("");
    expect(sshKey.stdout).not.toContain('"permissionDecision":"allow"');
  });

  it("escalates to phone approval when a search targets a parent dir containing a protected dir", () => {
    const grepHome = runHook({
      tool_name: "Grep",
      tool_input: { pattern: "hostToken", path: "~" },
      cwd: projectDir,
    });
    expect(grepHome.stdout).toContain('"permissionDecision":"deny"');

    const globParent = runHook({
      tool_name: "Glob",
      tool_input: { pattern: "*.json", path: root },
      cwd: projectDir,
    });
    expect(globParent.stdout).toContain('"permissionDecision":"deny"');

    const grepNoPath = runHook({
      tool_name: "Grep",
      tool_input: { pattern: "hostToken" },
      cwd: root,
    });
    expect(grepNoPath.stdout).toContain('"permissionDecision":"deny"');
  });

  it("catches case-insensitive protected paths on macOS (~/.GROK-DISPATCH and custom dir)", () => {
    expect(
      pathTouchesOrContainsProtected(
        "~/.GROK-DISPATCH/config.json",
        projectDir,
        [stateDir],
        "darwin",
      ),
    ).toBe(true);
    expect(
      pathTouchesOrContainsProtected(
        join(root, "mystatedir", "config.json"),
        projectDir,
        [stateDir],
        "darwin",
      ),
    ).toBe(true);

    const macHook = runHook(
      {
        tool_name: "Read",
        tool_input: { file_path: join(root, "mystatedir", "config.json") },
        cwd: projectDir,
      },
      { CS_HOOK_PLATFORM: "darwin" },
    );
    expect(macHook.stdout).toContain('"permissionDecision":"deny"');
    expect(macHook.stdout).not.toContain('"permissionDecision":"allow"');
  });
});

describe("tiny project-scoped Bash allowlist", () => {
  let root = "";
  let cwd = "";
  let outside = "";
  let secretDir = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cs-p4-bash-"));
    cwd = join(root, "proj");
    outside = join(root, "outside");
    secretDir = join(root, "state");
    mkdirSync(join(cwd, "src"), { recursive: true });
    mkdirSync(outside, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(cwd, "README.md"), "hi");
    writeFileSync(join(cwd, "src", "index.ts"), "export const x = 1;");
    writeFileSync(join(cwd, ".env"), "SECRET=1");
    writeFileSync(join(cwd, ".env.local"), "SECRET=2");
    writeFileSync(join(outside, "other.txt"), "nope");
    writeFileSync(join(secretDir, "config.json"), '{"hostToken":"t"}');
    symlinkSync(join(outside, "other.txt"), join(cwd, "escape-link.txt"));
    symlinkSync(join(secretDir, "config.json"), join(cwd, "secret-link.json"));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("allows pwd, project-scoped ls, git status/diff/log, and project-scoped cat/grep/rg", () => {
    const opts = { cwd, protectedDirs: [secretDir] };
    for (const cmd of [
      "pwd",
      "pwd -P",
      "ls",
      "ls -la",
      "ls src",
      "git status",
      "git diff",
      "git diff HEAD~1",
      "git log --oneline -n 5",
      "cat README.md",
      "cat -n src/index.ts",
      "grep -n export src/index.ts",
      "rg export src",
      "rg export",
    ]) {
      expect(isSafeBashCommand(cmd, opts), cmd).toBe(true);
    }
  });

  it("blocks .env, /proc, ~, ps, ag, ack, outside-cwd paths, symlink escapes, and git --no-index", () => {
    const opts = { cwd, protectedDirs: [secretDir] };
    for (const cmd of [
      "cat .env",
      "cat .env.local",
      "grep SECRET .env",
      "rg SECRET .env.local",
      "cat /proc/self/environ",
      "ls /proc",
      "ls ~",
      "cat ~/.grok-dispatch/config.json",
      "cat ~/.ssh/id_ed25519",
      "ps aux",
      "ag foo src",
      "ack foo src",
      "head README.md",
      "tail README.md",
      "wc -l README.md",
      "node --version",
      "cat ../outside/other.txt",
      "cat " + join(outside, "other.txt"),
      "cat escape-link.txt",
      "cat secret-link.json",
      "rg foo ../outside",
      "rg -L foo src",
      "grep -f README.md foo src/index.ts",
      "git diff --no-index /etc/passwd /dev/null",
      "git show HEAD",
      "git grep foo",
      "git reflog",
    ]) {
      expect(isSafeBashCommand(cmd, opts), cmd).toBe(false);
    }
    expect(isSafeBashCommand("rg hostToken", { cwd: root, protectedDirs: [secretDir] })).toBe(false);
    expect(isSafeBashCommand("ls", { cwd: root, protectedDirs: [secretDir] })).toBe(false);
  });
});

describe("bot resolveUnderCwd symlink confinement", () => {
  let root = "";
  let cwd = "";
  let secretFile = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cs-p4-botpath-"));
    cwd = join(root, "repo");
    const secretDir = join(root, ".grok-dispatch");
    mkdirSync(join(cwd, ".bot-outbox"), { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    secretFile = join(secretDir, "config.json");
    writeFileSync(secretFile, '{"hostToken":"secret"}');
    writeFileSync(join(cwd, "ok.md"), "ok");
    symlinkSync(secretFile, join(cwd, "notes.md"));
    symlinkSync(secretDir, join(cwd, ".bot-outbox", "escape"));
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("rejects a repo symlink pointing outside cwd (notes.md -> config.json)", () => {
    expect(() => resolveUnderCwd(cwd, "notes.md")).toThrow(/escapes cwd/);
    expect(() => assertOutboxPath(cwd, ".bot-outbox/escape/pwn.txt")).toThrow();
    expect(resolveUnderCwd(cwd, "ok.md")).toContain("ok.md");
  });
});

describe("updated env scrub + Grok & Antigravity engines", () => {
  it("strips SUPABASE_DB_URL, POSTGRES_PRISMA_URL, POSTGRES_URL_NON_POOLING and keeps MAX_THINKING_TOKENS & GIT_AUTHOR_EMAIL", () => {
    const out = scrubHostEnv({
      PATH: "/usr/bin",
      SUPABASE_DB_URL: "postgres://sb:pw@host/db",
      POSTGRES_PRISMA_URL: "postgres://p:pw@host/db",
      POSTGRES_URL_NON_POOLING: "postgres://np:pw@host/db",
      DATABASE_URL: "postgres://d:pw@host/db",
      GITHUB_TOKEN: "ghp-123",
      MAX_THINKING_TOKENS: "16000",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
    });
    expect(out.SUPABASE_DB_URL).toBeUndefined();
    expect(out.POSTGRES_PRISMA_URL).toBeUndefined();
    expect(out.POSTGRES_URL_NON_POOLING).toBeUndefined();
    expect(out.DATABASE_URL).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.MAX_THINKING_TOKENS).toBe("16000");
    expect(out.GIT_AUTHOR_EMAIL).toBe("dev@example.com");
    expect(out.GIT_COMMITTER_EMAIL).toBe("dev@example.com");
    expect(out.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
  });

  it("preserves provider keys for Grok and Antigravity while scrubbing unrelated host secrets", () => {
    const saved = {
      GITHUB_TOKEN: process.env.GITHUB_TOKEN,
      SUPABASE_DB_URL: process.env.SUPABASE_DB_URL,
      XAI_API_KEY: process.env.XAI_API_KEY,
      GEMINI_API_KEY: process.env.GEMINI_API_KEY,
    };
    process.env.GITHUB_TOKEN = "ghp-leak";
    process.env.SUPABASE_DB_URL = "postgres://sb:pw@h/d";
    process.env.XAI_API_KEY = "xai-keep";
    process.env.GEMINI_API_KEY = "gem-keep";
    try {
      const grokEnv = mergeScrubbedChildEnv({ ...process.env }, GROK_PROVIDER_ENV);
      expect(grokEnv.XAI_API_KEY).toBe("xai-keep");
      expect(grokEnv.GITHUB_TOKEN).toBeUndefined();
      expect(grokEnv.SUPABASE_DB_URL).toBeUndefined();
      expect(grokEnv.GEMINI_API_KEY).toBeUndefined();

      const agEnv = mergeScrubbedChildEnv({ ...process.env }, ANTIGRAVITY_PROVIDER_ENV);
      expect(agEnv.GEMINI_API_KEY).toBe("gem-keep");
      expect(agEnv.GITHUB_TOKEN).toBeUndefined();
      expect(agEnv.SUPABASE_DB_URL).toBeUndefined();
      expect(agEnv.XAI_API_KEY).toBeUndefined();
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("AntigravityRunner scrubs host secrets from the spawned unsandboxed process", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-p4-ag-"));
    const fakeBin = join(root, "agy");
    const envOut = join(root, "env.txt");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'printf "GH=%s SB=%s GEM=%s" "${GITHUB_TOKEN:-unset}" "${SUPABASE_DB_URL:-unset}" "${GEMINI_API_KEY:-unset}" > ' + JSON.stringify(envOut),
        'printf "%s" "ok"',
        "",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);
    const prevGh = process.env.GITHUB_TOKEN;
    const prevSb = process.env.SUPABASE_DB_URL;
    const prevGem = process.env.GEMINI_API_KEY;
    process.env.GITHUB_TOKEN = "ghp-secret";
    process.env.SUPABASE_DB_URL = "postgres://secret";
    process.env.GEMINI_API_KEY = "gem-ok";
    try {
      const runner = new AntigravityRunner({
        binary: fakeBin,
        cwd: root,
        prompt: "hi",
        skipPermissions: false,
        profileEnv: { ...process.env },
      });
      await runner.run();
      expect(readFileSync(envOut, "utf8").trim()).toBe("GH=unset SB=unset GEM=gem-ok");
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevSb === undefined) delete process.env.SUPABASE_DB_URL;
      else process.env.SUPABASE_DB_URL = prevSb;
      if (prevGem === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = prevGem;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("AcpClient (Grok) scrubs host secrets from the spawned unsandboxed process", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-p4-grok-"));
    const fakeBin = join(root, "grok");
    const envOut = join(root, "env.txt");
    writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        'printf "GH=%s SB=%s XAI=%s" "${GITHUB_TOKEN:-unset}" "${SUPABASE_DB_URL:-unset}" "${XAI_API_KEY:-unset}" > ' + JSON.stringify(envOut),
        "read _line || true",
        "exit 1",
        "",
      ].join("\n"),
    );
    chmodSync(fakeBin, 0o755);
    const prevGh = process.env.GITHUB_TOKEN;
    const prevSb = process.env.SUPABASE_DB_URL;
    const prevXai = process.env.XAI_API_KEY;
    process.env.GITHUB_TOKEN = "ghp-secret";
    process.env.SUPABASE_DB_URL = "postgres://secret";
    process.env.XAI_API_KEY = "xai-ok";
    try {
      const client = new AcpClient(fakeBin, [], { ...process.env }, { cwd: root });
      await expect(client.start()).rejects.toThrow();
      expect(readFileSync(envOut, "utf8").trim()).toBe("GH=unset SB=unset XAI=xai-ok");
    } finally {
      if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
      else process.env.GITHUB_TOKEN = prevGh;
      if (prevSb === undefined) delete process.env.SUPABASE_DB_URL;
      else process.env.SUPABASE_DB_URL = prevSb;
      if (prevXai === undefined) delete process.env.XAI_API_KEY;
      else process.env.XAI_API_KEY = prevXai;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("Grok read/search auto-approve refuses protected dirs, .env, outside-cwd, and ancestor cwd", async () => {
    const root = mkdtempSync(join(tmpdir(), "cs-p4-grokperm-"));
    const repo = join(root, "repo");
    const secretDir = join(root, "state");
    mkdirSync(repo, { recursive: true });
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(join(repo, "README.md"), "ok");
    writeFileSync(join(repo, ".env"), "SECRET=1");
    writeFileSync(join(secretDir, "config.json"), '{"hostToken":"secret"}');

    try {
      expect(
        isGrokReadOrSearchAutoApprovable(
          { title: "Read README.md", rawInput: { file_path: "README.md" } },
          repo,
          [secretDir],
        ),
      ).toBe(true);
      expect(
        isGrokReadOrSearchAutoApprovable(
          { title: "Read config.json", rawInput: { file_path: join(secretDir, "config.json") } },
          repo,
          [secretDir],
        ),
      ).toBe(false);
      expect(
        isGrokReadOrSearchAutoApprovable(
          { title: "Read .env", rawInput: { file_path: ".env" } },
          repo,
          [secretDir],
        ),
      ).toBe(false);
      expect(
        isGrokReadOrSearchAutoApprovable(
          { title: "Search ~", rawInput: { path: "~" } },
          repo,
          [secretDir],
        ),
      ).toBe(false);

      const s = fakeSession({ cwd: repo } as Partial<DispatchSession>);
      const { ctx } = fakeContext(s);
      (ctx.config as { autoApproveKinds: string[]; dataDir: string }).autoApproveKinds = ["read", "search"];
      (ctx.config as { dataDir: string }).dataDir = secretDir;
      const responses: unknown[] = [];
      const live = {
        session: s,
        client: {
          respond: (_id: unknown, result: unknown) => responses.push(result),
          respondError: () => undefined,
        },
        pendingApprovals: new Map(),
        pendingQuestions: new Map(),
        assistantBuffer: "",
        thoughtBuffer: "",
      } as unknown as LiveSession;

      await handleGrokAgentMessage(ctx, live, {
        id: 42,
        method: "session/request_permission",
        params: {
          toolCall: {
            toolCallId: "t-secret",
            title: "Read ~/.grok-dispatch/config.json",
            kind: "read",
            locations: [{ path: join(secretDir, "config.json") }],
          },
        },
      });
      expect(responses).toEqual([]);
      expect(live.pendingApprovals.size).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
