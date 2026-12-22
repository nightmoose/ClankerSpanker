import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ClaudeRunner, claudeChildEnv, scrubHostEnv } from "./runner.js";

// Second-pass hardening: the unsandboxed Claude child and its PreToolUse hook
// never receive the host token. Approvals go over the RFC-071 approval socket.

describe("scrubHostEnv", () => {
  it("drops gateway and unrelated secrets but keeps Claude provider credentials", () => {
    const out = scrubHostEnv({
      PATH: "/usr/bin",
      HOME: "/home/u",
      CLAUDE_DISPATCH_TOKEN: "host-token",
      GROK_DISPATCH_TOKEN: "host-token",
      GROK_DISPATCH_MCP_TOKEN: "mcp-token",
      GITHUB_TOKEN: "ghp-x",
      GH_TOKEN: "ghp-y",
      XAI_API_KEY: "xai-x",
      OPENAI_API_KEY: "sk-x",
      DATABASE_PASSWORD: "pw",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      ANTHROPIC_API_KEY: "sk-ant-x",
      ANTHROPIC_AUTH_TOKEN: "oauth-x",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-y",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
    });
    expect(out).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/u",
      AWS_SECRET_ACCESS_KEY: "aws-secret",
      ANTHROPIC_API_KEY: "sk-ant-x",
      ANTHROPIC_AUTH_TOKEN: "oauth-x",
      CLAUDE_CODE_OAUTH_TOKEN: "oauth-y",
      CLAUDE_CONFIG_DIR: "/home/u/.claude",
    });
  });

  it("does not leak a host token that the parent process exported", () => {
    const prev = process.env.GROK_DISPATCH_TOKEN;
    process.env.GROK_DISPATCH_TOKEN = "exported-host-token";
    try {
      const env = claudeChildEnv({
        dispatchSessionId: "s",
        hostBaseUrl: "http://127.0.0.1:6996",
        hostToken: "exported-host-token",
      });
      expect(env.GROK_DISPATCH_TOKEN).toBeUndefined();
      expect(env.CLAUDE_DISPATCH_TOKEN).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain("exported-host-token");
    } finally {
      if (prev === undefined) delete process.env.GROK_DISPATCH_TOKEN;
      else process.env.GROK_DISPATCH_TOKEN = prev;
    }
  });

  it("drops dispatch variables from profile env too, and keeps profile credentials", () => {
    const env = claudeChildEnv({
      dispatchSessionId: "s",
      hostBaseUrl: "http://127.0.0.1:6996",
      hostToken: "t",
      profileEnv: { ANTHROPIC_API_KEY: "profile-key", CLAUDE_DISPATCH_TOKEN: "t" },
    });
    expect(env.ANTHROPIC_API_KEY).toBe("profile-key");
    expect(env.CLAUDE_DISPATCH_TOKEN).toBeUndefined();
  });
});

describe("unsandboxed PreToolUse approval over the socket", () => {
  const savedBinary = process.env.CLAUDE_BINARY;
  afterEach(() => {
    if (savedBinary === undefined) delete process.env.CLAUDE_BINARY;
    else process.env.CLAUDE_BINARY = savedBinary;
  });

  it("creates and polls a phone approval without the host token in the child", async () => {
    const hits: { authorization: string; url: string; body: string }[] = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c as Buffer));
      req.on("end", () => {
        hits.push({
          authorization: String(req.headers.authorization ?? ""),
          url: req.url ?? "",
          body: Buffer.concat(chunks).toString("utf8"),
        });
        if (req.method === "POST") {
          res.writeHead(201, { "content-type": "application/json" });
          res.end(JSON.stringify({ approvalId: "ap-open" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ status: "approved", comment: "from the phone" }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as AddressInfo).port;
    const dir = mkdtempSync(join(tmpdir(), "fake-claude-sock-"));
    const bin = join(dir, "claude");
    // Fake claude: run the PreToolUse hook named in --settings, like Claude Code does.
    writeFileSync(
      bin,
      [
        "#!/bin/sh",
        'prev=""; settings=""',
        'for a in "$@"; do if [ "$prev" = "--settings" ]; then settings=$a; fi; prev=$a; done',
        'cmd=$(node -e \'const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.stdout.write(s.hooks.PreToolUse[0].hooks[0].command)\' "$settings")',
        'printf "%s\\n" "ENVTOKEN:${CLAUDE_DISPATCH_TOKEN-unset}"',
        'echo \'{"tool_name":"Bash","tool_input":{"command":"touch x"}}\' | CLAUDE_APPROVAL_POLL_MS=10 sh -c "$cmd" > hook.out 2> hook.err',
        'printf "%s\\n" "HOOK:$(cat hook.out)"',
        'cat hook.err >&2',
        "",
      ].join("\n"),
    );
    chmodSync(bin, 0o755);
    process.env.CLAUDE_BINARY = bin;
    try {
      const runner = new ClaudeRunner({
        cwd: dir,
        prompt: "hi",
        dispatchSessionId: "sess-open-sock",
        hostBaseUrl: "http://127.0.0.1:" + port,
        hostToken: "host-token-value",
        dataDir: dir,
        requirePhoneApproval: true,
      });
      const result = await runner.run();
      expect(result.text).toContain("ENVTOKEN:unset");
      expect(result.text).toContain('"permissionDecision":"allow"');
      expect(result.text).toContain("from the phone");
      expect(hits.length).toBeGreaterThanOrEqual(2);
      expect(hits[0]?.authorization).toBe("Bearer host-token-value");
      expect(JSON.parse(hits[0]?.body ?? "{}").sessionId).toBe("sess-open-sock");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
