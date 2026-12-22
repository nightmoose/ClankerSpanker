
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SessionManager } from "./acp/session-manager.js";
import { bashReferencesHostSecrets, hostSecretDirs, isSafeBashCommand } from "./acp/session-helpers.js";
import { APPROVAL_HOOK_SOURCE, claudeChildEnv } from "./claude/runner.js";
import { profileProcessEnv } from "./profiles.js";
import { startServer } from "./server.js";
import type { DispatchSession, HostConfigFile } from "./types.js";

// Round 2 hardening: profile env re-injection, host config reads, bash
// auto-approve bypasses, and server-only code in the setup page script.

describe("claudeChildEnv with a realistic profileProcessEnv()", () => {
  const keys = [
    "GITHUB_TOKEN",
    "DATABASE_URL",
    "GROK_DISPATCH_TOKEN",
    "CLAUDE_DISPATCH_TOKEN",
    "DB_PASSWORD",
    "SSH_AUTH_SOCK",
    "GIT_AUTHOR_NAME",
    "GIT_COMMITTER_NAME",
    "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "GOOGLE_APPLICATION_CREDENTIALS",
    "CLOUD_ML_REGION",
    "ANTHROPIC_VERTEX_PROJECT_ID",
    "AWS_PROFILE",
  ];
  const saved = new Map(keys.map((k) => [k, process.env[k]]));
  afterAll(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it("scrubs host secrets that profileProcessEnv() copies from process.env", () => {
    Object.assign(process.env, {
      GITHUB_TOKEN: "ghp-secret",
      DATABASE_URL: "postgres://u:dbpw@localhost/db",
      GROK_DISPATCH_TOKEN: "host-token-secret",
      CLAUDE_DISPATCH_TOKEN: "host-token-secret",
      DB_PASSWORD: "dbpw2",
      SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
      GIT_AUTHOR_NAME: "Author",
      GIT_COMMITTER_NAME: "Committer",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000",
      CLAUDE_CODE_USE_BEDROCK: "1",
      CLAUDE_CODE_USE_VERTEX: "1",
      GOOGLE_APPLICATION_CREDENTIALS: "/home/u/gcp.json",
      CLOUD_ML_REGION: "us-east5",
      ANTHROPIC_VERTEX_PROJECT_ID: "proj",
      AWS_PROFILE: "bedrock",
    });
    const profileEnv = profileProcessEnv({ id: "p", name: "P", backend: "claude" } as never);
    expect(profileEnv.GITHUB_TOKEN).toBe("ghp-secret");
    const env = claudeChildEnv({
      dispatchSessionId: "s",
      hostBaseUrl: "http://127.0.0.1:6996",
      hostToken: "host-token-secret",
      profileEnv,
    });
    for (const k of ["GITHUB_TOKEN", "DATABASE_URL", "GROK_DISPATCH_TOKEN", "CLAUDE_DISPATCH_TOKEN", "DB_PASSWORD"]) {
      expect(env[k], k).toBeUndefined();
    }
    const dump = JSON.stringify(env);
    for (const v of ["ghp-secret", "dbpw", "host-token-secret"]) expect(dump).not.toContain(v);
    expect(env.SSH_AUTH_SOCK).toBe("/tmp/ssh-agent.sock");
    expect(env.GIT_AUTHOR_NAME).toBe("Author");
    expect(env.GIT_COMMITTER_NAME).toBe("Committer");
    expect(env.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
    expect(env.CLAUDE_CODE_USE_BEDROCK).toBe("1");
    expect(env.GOOGLE_APPLICATION_CREDENTIALS).toBe("/home/u/gcp.json");
    expect(env.ANTHROPIC_VERTEX_PROJECT_ID).toBe("proj");
    expect(env.AWS_PROFILE).toBe("bedrock");
  });

  it("keeps explicit per-profile overrides but never gateway variables", () => {
    const profileEnv = {
      ...profileProcessEnv({ id: "p", name: "P", backend: "claude" } as never),
      ANTHROPIC_API_KEY: "profile-only-key",
      GROK_DISPATCH_TOKEN: "profile-injected",
      CLAUDE_APPROVAL_SOCK: "/tmp/x.sock",
    };
    const env = claudeChildEnv({
      dispatchSessionId: "s",
      hostBaseUrl: "http://127.0.0.1:6996",
      hostToken: "t",
      profileEnv,
    });
    expect(env.ANTHROPIC_API_KEY).toBe("profile-only-key");
    expect(env.GROK_DISPATCH_TOKEN).toBeUndefined();
    expect(env.CLAUDE_APPROVAL_SOCK).toBeUndefined();
  });
});

describe("isSafeBashCommand round 2 bypasses", () => {
  for (const c of [
    "jobs -x touch PWNED",
    "git grep -Osh touch",
    "git --namespace log clean -fdx",
    "git --namespace log reset --hard",
    "git --namespace log bisect run sh",
    "git reflog expire",
    "git grep --open-files-in-pager=sh foo",
    "git reflog delete HEAD@{0}",
    "git reflog drop",
    "git -c log clean -fdx",
    "git --git-dir log status",
  ]) {
    it("does not auto-approve: " + c, () => {
      expect(isSafeBashCommand(c)).toBe(false);
    });
  }
  it("still auto-approves ordinary read-only git commands", () => {
    for (const c of ["git status", "git log --oneline", "git grep foo", "git reflog", "git reflog show"]) {
      expect(isSafeBashCommand(c), c).toBe(true);
    }
  });
});

describe("host config directory is not auto-readable", () => {
  let root = "";
  let dataDir = "";
  let cwd = "";
  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cs-r2-"));
    dataDir = join(root, "state-dir");
    cwd = join(root, "project");
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(dataDir, "config.json"), '{"hostToken":"secret"}');
    symlinkSync(join(dataDir, "config.json"), join(cwd, "link.json"));
    symlinkSync(dataDir, join(cwd, "linkdir"));
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  function runHook(payload: unknown, dirs: string[]): string {
    const hook = join(root, "hook.mjs");
    writeFileSync(hook, APPROVAL_HOOK_SOURCE);
    const r = spawnSync(process.execPath, [hook, "", ...dirs], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      cwd,
      env: { PATH: process.env.PATH ?? "" },
      timeout: 10000,
    });
    return r.stdout;
  }

  it("Bash: cat of the config dir is not auto-approved", () => {
    const dirs = () => hostSecretDirs(dataDir);
    const cmds = () => [
      "cat ~/.grok-dispatch/config.json",
      "cat " + join(homedir(), ".grok-dispatch", "config.json"),
      "cat " + join(dataDir, "config.json"),
      "cat ../state-dir/config.json",
      "cat link.json",
      "head linkdir/config.json",
      "ls " + dataDir,
    ];
    for (const c of cmds()) {
      expect(isSafeBashCommand(c), c).toBe(true); // would be auto-approved on its own
      expect(bashReferencesHostSecrets(c, cwd, dirs()), c).toBe(true);
    }
    expect(bashReferencesHostSecrets("cat README.md", cwd, dirs())).toBe(false);
    expect(bashReferencesHostSecrets("git status", cwd, dirs())).toBe(false);
  });

  it("Bash: the host approval path leaves config reads pending for the phone", () => {
    const config = {
      hostToken: "t".repeat(32),
      bindHost: "127.0.0.1",
      bindPort: 6996,
      grokBinary: "/bin/echo",
      projects: [],
      profiles: [],
      dataDir,
    } as unknown as HostConfigFile;
    const mgr = new SessionManager(config);
    const ts = new Date().toISOString();
    const session = {
      id: "sess-r2",
      backend: "claude",
      title: "t",
      prompt: "p",
      cwd,
      model: "claude",
      planMode: false,
      subagents: false,
      worktree: false,
      status: "running",
      createdAt: ts,
      updatedAt: ts,
      transcript: [],
      toolCalls: [],
      events: [],
    } as unknown as DispatchSession;
    mgr.store.save(session);
    const ask = (command: string) =>
      mgr.createClaudeApproval({ sessionId: session.id, toolName: "Bash", title: "Bash", toolInput: { command } });
    expect(ask("cat README.md").status).toBe("approved");
    for (const c of ["cat " + join(dataDir, "config.json"), "cat ../state-dir/config.json", "cat link.json", "cat ~/.grok-dispatch/config.json"]) {
      expect(ask(c).status, c).toBe("pending");
    }
  });

  it("Read: the hook auto-allows ordinary reads but not the config dir", () => {
    const dirs = [dataDir];
    const read = (file_path: string) => runHook({ tool_name: "Read", tool_input: { file_path }, cwd }, dirs);
    expect(read(join(cwd, "README.md"))).toContain('"permissionDecision":"allow"');
    for (const p of [
      join(homedir(), ".grok-dispatch", "config.json"),
      "~/.grok-dispatch/config.json",
      join(dataDir, "config.json"),
      "../state-dir/config.json",
      "link.json",
      "linkdir/config.json",
    ]) {
      expect(read(p), p).not.toContain('"permissionDecision":"allow"');
    }
    const grep = runHook({ tool_name: "Grep", tool_input: { pattern: "hostToken", path: dataDir }, cwd }, dirs);
    expect(grep).not.toContain('"permissionDecision":"allow"');
  });
});

describe("setup page client script", () => {
  let srv: Server;
  let started: ReturnType<typeof startServer>;
  let port = 0;
  let dir = "";
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), "cs-r2-setup-"));
    const config = {
      hostId: "h",
      hostToken: "k".repeat(40),
      bindHost: "127.0.0.1",
      bindPort: 0,
      grokBinary: "/bin/echo",
      projects: [{ id: "proj", name: "Proj", path: dir, paths: [dir] }],
      profiles: [],
      notifyDesktop: false,
      dataDir: dir,
    } as unknown as HostConfigFile;
    started = startServer(config, new SessionManager(config));
    srv = started.listeners.get("127.0.0.1")!;
    if (!srv.listening) await new Promise<void>((r) => srv.once("listening", () => r()));
    port = (srv.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await started.shutdown();
    rmSync(dir, { recursive: true, force: true });
  });

  function get(path: string): Promise<{ status: number; type: string; text: string }> {
    return new Promise((resolve, reject) => {
      const r = request({ hostname: "127.0.0.1", port, path }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, type: String(res.headers["content-type"] ?? ""), text }));
      });
      r.on("error", reject);
      r.end();
    });
  }

  it("renders /setup without server-only BodyTooLargeError in the browser script", async () => {
    const r = await get("/setup");
    expect(r.status).toBe(200);
    expect(r.text).toContain("Checking the checkout");
    expect(r.text).not.toContain("BodyTooLargeError");
  });

  it("no served HTML or client JS mentions BodyTooLargeError", async () => {
    for (const p of ["/setup", "/", "/index.html", "/app.js"]) {
      const r = await get(p);
      if (r.type.includes("html") || r.type.includes("javascript")) {
        expect(r.text, p).not.toContain("BodyTooLargeError");
      }
    }
  });
});
