import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, spawnSync } from "node:child_process";
import {
  isGrokReadOrSearchAutoApprovable,
  isSafeBashCommand,
  SAFE_BASH_COMMANDS,
} from "./acp/session-helpers.js";
import { SessionManager } from "./acp/session-manager.js";
import { APPROVAL_HOOK_SOURCE } from "./claude/runner.js";
import {
  callApprovalBroker,
  hostApprovalHandlers,
  startApprovalBroker,
  type ApprovalCreateBody,
} from "./approval-broker.js";
import type { DispatchSession, HostConfigFile } from "./types.js";

let root = "";
let project = "";
let subdir = "";
let secretDir = "";

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "cs-r4-"));
  project = join(root, "project");
  subdir = join(project, "subdir");
  secretDir = join(root, "state");
  mkdirSync(subdir, { recursive: true });
  mkdirSync(secretDir, { recursive: true });
  writeFileSync(join(project, "README.md"), "hello");
  writeFileSync(join(project, "file.txt"), "top");
  writeFileSync(join(subdir, "file.txt"), "sub");
  writeFileSync(join(project, ".env"), "SECRET=1");
  writeFileSync(join(secretDir, "config.json"), '{"hostToken":"t"}');
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("round 4: grep/rg removed from Bash auto-approval", () => {
  it("no longer lists grep or rg as safe Bash commands", () => {
    expect(SAFE_BASH_COMMANDS.has("grep")).toBe(false);
    expect(SAFE_BASH_COMMANDS.has("rg")).toBe(false);
  });

  it("escalates grep and rg in normal and bypass forms", () => {
    const opts = { cwd: project, protectedDirs: [secretDir] };
    for (const cmd of [
      "grep hello README.md",
      "grep -n hello README.md",
      "rg hello src",
      "rg hello",
      "grep -e. README.md",
      "rg -e. README.md",
      "grep -T hello README.md",
      "rg -T txt hello",
      "grep -R hello .",
      "rg -R hello .",
      "grep -r hello .",
      "grep SECRET .env",
      "rg SECRET .env",
      "grep --regexp=. README.md",
    ]) {
      expect(isSafeBashCommand(cmd, opts), cmd).toBe(false);
    }
    // cat stays project-scoped.
    expect(isSafeBashCommand("cat README.md", opts)).toBe(true);
  });
});

describe("round 4: Grok read/search auto-approval fails closed", () => {
  const check = (tc: Parameters<typeof isGrokReadOrSearchAutoApprovable>[0]) =>
    isGrokReadOrSearchAutoApprovable(tc, project, [secretDir]);

  it("checks filePath and target_file", () => {
    expect(check({ title: "Read", rawInput: { filePath: "README.md" } })).toBe(true);
    expect(check({ title: "Read", rawInput: { filePath: "/etc/passwd" } })).toBe(false);
    expect(check({ title: "Read", rawInput: { filePath: join(secretDir, "config.json") } })).toBe(false);
    expect(check({ title: "Read", rawInput: { target_file: "subdir/file.txt" } })).toBe(true);
    expect(check({ title: "Read", rawInput: { target_file: "/etc/passwd" } })).toBe(false);
    expect(check({ title: "Read", rawInput: { target_file: ".env" } })).toBe(false);
    expect(check({ title: "Read", rawInput: { filePath: "README.md", target_file: "/etc/shadow" } })).toBe(false);
  });

  it("refuses title-only, empty, and unrecognized inputs", () => {
    expect(check({ title: "Read /etc/passwd" })).toBe(false);
    expect(check({ title: "Read README.md" })).toBe(false);
    expect(check({ title: "Read", rawInput: {} })).toBe(false);
    expect(check({ title: "Read", rawInput: { unknown_key: "README.md" } })).toBe(false);
    expect(check({ title: "Search", rawInput: { pattern: "hello" } })).toBe(false);
    expect(check({ title: "Read", rawInput: "README.md" })).toBe(false);
    expect(check({ title: "Read", locations: [] })).toBe(false);
    expect(check({ title: "Read", locations: [{ path: "README.md" }] })).toBe(true);
  });
});

describe("round 4: payload.cwd is honored for Bash path checks", () => {
  it("resolves relative paths against the shell cwd but keeps the project boundary", () => {
    const opts = { cwd: project, protectedDirs: [secretDir] };
    // After `cd /etc`, `cat passwd` is /etc/passwd: not auto-approved.
    expect(isSafeBashCommand("cat passwd", { ...opts, shellCwd: "/etc" })).toBe(false);
    expect(isSafeBashCommand("ls", { ...opts, shellCwd: "/etc" })).toBe(false);
    expect(isSafeBashCommand("ls -la", { ...opts, shellCwd: "/etc" })).toBe(false);
    expect(isSafeBashCommand("git status", { ...opts, shellCwd: "/etc" })).toBe(false);
    expect(isSafeBashCommand("git log", { ...opts, shellCwd: root })).toBe(false);
    // After `cd` into the host state dir, relative reads escalate.
    expect(isSafeBashCommand("cat config.json", { ...opts, shellCwd: secretDir })).toBe(false);
    expect(isSafeBashCommand("ls", { ...opts, shellCwd: secretDir })).toBe(false);
    // After `cd subdir` inside the project, relative reads stay inside.
    expect(isSafeBashCommand("cat file.txt", { ...opts, shellCwd: subdir })).toBe(true);
    expect(isSafeBashCommand("ls", { ...opts, shellCwd: subdir })).toBe(true);
    expect(isSafeBashCommand("git status", { ...opts, shellCwd: subdir })).toBe(false);
    expect(isSafeBashCommand("cat ../README.md", { ...opts, shellCwd: subdir })).toBe(true);
    expect(isSafeBashCommand("cat ../../outside.txt", { ...opts, shellCwd: subdir })).toBe(false);
    // Absolute paths inside the project are fine regardless of shell cwd.
    expect(isSafeBashCommand("cat " + join(project, "README.md"), { ...opts, shellCwd: "/etc" })).toBe(true);
    // Without shell cwd, behavior is unchanged (relative to project).
    expect(isSafeBashCommand("cat file.txt", opts)).toBe(true);
    // Unusable shell cwd fails closed.
    expect(isSafeBashCommand("cat file.txt", { ...opts, shellCwd: "~other/x" })).toBe(false);
  });

  function testConfig(dataDir: string): HostConfigFile {
    return {
      hostToken: "t".repeat(32),
      bindHost: "127.0.0.1",
      bindPort: 6996,
      grokBinary: "/bin/echo",
      projects: [],
      allowCustomPaths: true,
      profiles: [{ id: "p", name: "P", backend: "claude", color: "#F97316" }],
      autoApproveKinds: ["read", "search"],
      notifyDesktop: false,
      dataDir,
    } as HostConfigFile;
  }

  function claudeSession(cwd: string): DispatchSession {
    const ts = new Date().toISOString();
    return {
      id: "sess-r4",
      backend: "claude",
      title: "t",
      prompt: "p",
      cwd,
      model: "claude",
      profileId: "p",
      profileName: "P",
      planMode: false,
      subagents: false,
      worktree: false,
      status: "running",
      createdAt: ts,
      updatedAt: ts,
      transcript: [],
      toolCalls: [],
      events: [],
    } as DispatchSession;
  }

  it("createClaudeApproval uses the hook cwd and falls back to the session cwd", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "cs-r4-appr-"));
    const manager = new SessionManager(testConfig(dataDir));
    try {
      manager.store.save(claudeSession(project));
      const ask = (command: string, cwd?: string) =>
        manager.createClaudeApproval({
          sessionId: "sess-r4",
          toolName: "Bash",
          title: "Bash: " + command,
          toolInput: { command },
          ...(cwd !== undefined ? { cwd } : {}),
        }).status;
      expect(ask("cat passwd", "/etc")).toBe("pending");
      expect(ask("cat file.txt", subdir)).toBe("approved");
      expect(ask("cat file.txt")).toBe("approved");
      expect(ask("ls", "/etc")).toBe("pending");
      expect(ask("grep hello README.md", project)).toBe("pending");
    } finally {
      manager.stopApprovalSweeper();
      rmSync(dataDir, { recursive: true, force: true });
    }
  });

  it("the approval broker forwards cwd to the host handler", async () => {
    const seen: ApprovalCreateBody[] = [];
    const broker = await startApprovalBroker({
      sessionId: "s1",
      async create(body) {
        seen.push(body);
        return { approvalId: "a1" };
      },
      async poll() {
        return { status: "pending" };
      },
    });
    try {
      await callApprovalBroker(broker.socketPath, {
        op: "create",
        toolName: "Bash",
        title: "Bash: cat passwd",
        toolInput: { command: "cat passwd" },
        cwd: "/etc",
      });
      expect(seen[0]?.cwd).toBe("/etc");
    } finally {
      broker.close();
    }
  });

  it("hostApprovalHandlers posts cwd to /internal/claude-approval", async () => {
    let posted: Record<string, unknown> = {};
    const server: Server = createServer((req, res) => {
      let buf = "";
      req.on("data", (d) => (buf += d));
      req.on("end", () => {
        posted = JSON.parse(buf || "{}");
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ approvalId: "x1" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    const port = (server.address() as { port: number }).port;
    try {
      const h = hostApprovalHandlers({ sessionId: "s1", hostBaseUrl: `http://127.0.0.1:${port}`, hostToken: "t" });
      await h.create({ sessionId: "s1", toolName: "Bash", title: "b", toolInput: {}, cwd: "/etc" });
      expect(posted.cwd).toBe("/etc");
    } finally {
      server.close();
    }
  });

  it("the PreToolUse hook sends payload.cwd over the approval socket", async () => {
    const hookPath = join(root, "hook.mjs");
    writeFileSync(hookPath, APPROVAL_HOOK_SOURCE);
    const seen: ApprovalCreateBody[] = [];
    const broker = await startApprovalBroker({
      sessionId: "s1",
      async create(body) {
        seen.push(body);
        return { approvalId: "a1" };
      },
      async poll() {
        return { status: "approved" };
      },
    });
    try {
      const out = await new Promise<string>((resolveDone, reject) => {
        const child = spawn(process.execPath, [hookPath, broker.socketPath, secretDir], {
          cwd: project,
          env: { PATH: process.env.PATH ?? "", CLAUDE_APPROVAL_POLL_MS: "10" },
        });
        let stdout = "";
        child.stdout.on("data", (d) => (stdout += d));
        child.on("error", reject);
        child.on("close", () => resolveDone(stdout));
        child.stdin.end(
          JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat passwd" }, cwd: "/etc" }),
        );
      });
      expect(out).toContain('"permissionDecision":"allow"');
      expect(seen).toHaveLength(1);
      expect(seen[0]?.cwd).toBe("/etc");
    } finally {
      broker.close();
    }
  });

  it("the PreToolUse hook omits cwd when the payload has none", () => {
    const hookPath = join(root, "hook.mjs");
    writeFileSync(hookPath, APPROVAL_HOOK_SOURCE);
    // No socket and no token: the hook denies, but must not crash on missing cwd.
    const r = spawnSync(process.execPath, [hookPath, "", secretDir], {
      input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "cat x" } }),
      encoding: "utf8",
      cwd: project,
      env: { PATH: process.env.PATH ?? "" },
    });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('"permissionDecision":"deny"');
  });
});
