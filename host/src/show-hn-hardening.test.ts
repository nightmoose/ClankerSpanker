import { request, type Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { SessionManager } from "./acp/session-manager.js";
import { startServer, parseRequestUrl, safeAttachmentFilename, MAX_JSON_BODY_BYTES } from "./server.js";
import { isAllowedRequestHost, HOSTED_PRODUCT_ORIGIN } from "./trusted-local.js";
import { isSafeBashCommand } from "./acp/session-helpers.js";
import { loadConfig } from "./config.js";
import type { HostConfigFile } from "./types.js";

// Show HN hardening: DNS-rebinding Host checks, setup token in a fragment,
// strict bash auto-approval, attachment filename containment, safe URL
// parsing, request body limit, and a config without bindHost.

const TOKEN = "k".repeat(40);
const AUTH = { Authorization: "Bearer " + TOKEN };

function testConfig(dataDir: string, extra: Partial<HostConfigFile> = {}): HostConfigFile {
  return {
    hostId: "host-test",
    hostToken: TOKEN,
    bindHost: "127.0.0.1",
    bindPort: 0,
    grokBinary: "/bin/echo",
    projects: [{ id: "proj", name: "Proj", path: dataDir, paths: [dataDir] }],
    allowCustomPaths: true,
    profiles: [],
    autoApproveKinds: ["read"],
    notifyDesktop: false,
    dataDir,
    ...extra,
  } as HostConfigFile;
}

function waitListening(srv: Server): Promise<void> {
  if (srv.listening) return Promise.resolve();
  return new Promise((resolve, reject) => {
    srv.once("listening", () => resolve());
    srv.once("error", reject);
  });
}

function call(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; text: string }> {
  return new Promise((resolve, reject) => {
    const r = request({ hostname: "127.0.0.1", port, method, path, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (text += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }));
    });
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

function raw(port: number, payload: string): Promise<string> {
  return new Promise((resolve) => {
    const s = connect(port, "127.0.0.1");
    let out = "";
    s.on("connect", () => s.write(payload));
    s.on("data", (d) => (out += d));
    s.on("close", () => resolve(out.split("\r\n")[0] ?? ""));
    s.on("error", () => resolve(out.split("\r\n")[0] ?? ""));
    setTimeout(() => s.destroy(), 3000);
  });
}

function wsOutcome(port: number, path: string, headers: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    const ws = new WebSocket("ws://127.0.0.1:" + port + path, { headers });
    ws.on("unexpected-response", (_q, res) => {
      resolve("http " + res.statusCode);
      ws.terminate();
    });
    ws.on("message", () => {
      resolve("open");
      ws.close();
    });
    ws.on("close", (code) => resolve("close " + code));
    ws.on("error", () => {});
  });
}

describe("isAllowedRequestHost", () => {
  const names = new Set(["localhost", "127.0.0.1", "::1", "my-mac", "my-mac.local", "100.64.0.10"]);
  it("accepts loopback, this machine's names, ts.net and configured hosts", () => {
    for (const h of ["localhost:6996", "127.0.0.1:6996", "127.0.0.2", "[::1]:6996", "LOCALHOST", "my-mac.local:6996", "100.64.0.10:6996", "my-mac.tail1234.ts.net"]) {
      expect(isAllowedRequestHost(h, [], names), h).toBe(true);
    }
    expect(isAllowedRequestHost("gw.example.com:6996", ["gw.example.com"], names)).toBe(true);
  });
  it("rejects rebinding names, lookalikes and malformed values", () => {
    for (const h of ["evil.example:6996", "localhost.evil.example", "127.0.0.1.evil.example", "ts.net", "evil.ts.net.example", "", "user@localhost", "localhost/x", "[::1"]) {
      expect(isAllowedRequestHost(h, [], names), h).toBe(false);
    }
    expect(isAllowedRequestHost(undefined, [], names)).toBe(false);
  });
});

describe("hardening on a running gateway", () => {
  let dataDir = "";
  let port = 0;
  let shutdown: () => Promise<void> = async () => {};

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "cs-hardening-"));
    const config = testConfig(dataDir);
    const manager = new SessionManager(config);
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const started = startServer(config, manager);
    const main = started.listeners.get("127.0.0.1");
    if (!main) throw new Error("gateway did not listen");
    await waitListening(main);
    log.mockRestore();
    port = (main.address() as AddressInfo).port;
    shutdown = async () => {
      manager.stopApprovalSweeper();
      await started.shutdown();
    };
  });

  afterAll(async () => {
    await shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("refuses HTTP requests whose Host is a rebinding name, even with a valid token", async () => {
    const r = await call(port, "GET", "/sessions", { ...AUTH, Host: "evil.example:" + port });
    expect(r.status).toBe(403);
    const ok = await call(port, "GET", "/sessions", { ...AUTH, Host: "127.0.0.1:" + port });
    expect(ok.status).toBe(200);
    const lh = await call(port, "GET", "/health", { Host: "localhost:" + port });
    expect(lh.status).toBe(200);
  });

  it("still lets the hosted site read token routes (CORS unchanged)", async () => {
    const pre = await call(port, "OPTIONS", "/sessions", { Origin: HOSTED_PRODUCT_ORIGIN, "Access-Control-Request-Method": "GET" });
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe(HOSTED_PRODUCT_ORIGIN);
    expect(pre.headers["vary"]).toBe("Origin");
    const r = await call(port, "GET", "/sessions", { ...AUTH, Origin: HOSTED_PRODUCT_ORIGIN });
    expect(r.status).toBe(200);
    expect(r.headers["access-control-allow-origin"]).toBe(HOSTED_PRODUCT_ORIGIN);
    const evil = await call(port, "GET", "/sessions", { ...AUTH, Origin: "https://evil.example" });
    expect(evil.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("keeps /setup loopback-only and links the browser UI with the token in the fragment", async () => {
    const r = await call(port, "GET", "/setup");
    expect(r.status).toBe(200);
    expect(r.text).toContain("/app/#token=" + TOKEN);
    expect(r.text).not.toContain("/app/?token=");
    const rebound = await call(port, "GET", "/setup", { Host: "evil.example:" + port });
    expect(rebound.status).toBe(403);
    expect(rebound.text).not.toContain(TOKEN);
  });

  it("points the Open browser UI button at the loopback address the browser used", async () => {
    const r = await call(port, "GET", "/setup", { Host: "localhost:" + port });
    expect(r.status).toBe(200);
    expect(r.text).toContain('href="http://localhost:' + port + '/app/#token=');
  });

  it("refuses WebSocket upgrades with a rebinding Host", async () => {
    const t = await call(port, "POST", "/ws/ticket", AUTH);
    const ticket = (JSON.parse(t.text) as { ticket: string }).ticket;
    expect(await wsOutcome(port, "/ws?ticket=" + ticket, { Host: "evil.example:" + port, Origin: "http://evil.example:" + port })).toBe("http 403");
    const t2 = await call(port, "POST", "/ws/ticket", AUTH);
    const ticket2 = (JSON.parse(t2.text) as { ticket: string }).ticket;
    expect(await wsOutcome(port, "/ws?ticket=" + ticket2, { Origin: HOSTED_PRODUCT_ORIGIN })).toBe("open");
  });

  it("answers 400 instead of throwing on a malformed request target", async () => {
    expect(await raw(port, "GET //[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")).toMatch(/ 400 /);
    expect(await raw(port, "GET http://[ HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")).toMatch(/ 400 /);
    expect(await raw(port, "GET /health HTTP/1.1\r\nHost: bad host\r\nConnection: close\r\n\r\n")).toMatch(/ 40[03] /);
    expect((await call(port, "GET", "/health")).status).toBe(200);
  });

  it("answers 413 when the JSON body is over the limit", async () => {
    const big = "x".repeat(1024);
    const r = await new Promise<number>((resolve, reject) => {
      const req = request(
        { hostname: "127.0.0.1", port, method: "POST", path: "/projects/proj/attachments", headers: { ...AUTH, "Content-Type": "application/json", "Content-Length": String(MAX_JSON_BODY_BYTES + 1) } },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end(big);
    });
    expect(r).toBe(413);
  });

  it("stores an attachment under a sanitized name and never outside the attachments dir", async () => {
    const outside = join(dataDir, "pwned.txt");
    const r = await call(
      port,
      "POST",
      "/projects/proj/attachments",
      { ...AUTH, "Content-Type": "application/json" },
      JSON.stringify({ data: Buffer.from("hello").toString("base64"), mimeType: "text/plain", filename: "../../pwned.txt" }),
    );
    expect(r.status).toBeLessThan(300);
    expect(existsSync(outside)).toBe(false);
    const att = (JSON.parse(r.text) as { attachment: { filename: string } }).attachment;
    expect(att.filename).not.toContain("..");
    expect(att.filename).not.toContain("/");
    const dir = join(dataDir, "projects", "proj", "attachments");
    expect(readdirSync(dir)).toContain(att.filename);

    const ok = await call(
      port,
      "POST",
      "/projects/proj/attachments",
      { ...AUTH, "Content-Type": "application/json" },
      JSON.stringify({ data: Buffer.from("pic").toString("base64"), mimeType: "image/png", filename: "photo-1.png" }),
    );
    expect((JSON.parse(ok.text) as { attachment: { filename: string } }).attachment.filename).toBe("photo-1.png");
  });
});

describe("parseRequestUrl", () => {
  it("returns null only when the target itself is malformed", () => {
    expect(parseRequestUrl("/health", "localhost:6996")?.pathname).toBe("/health");
    expect(parseRequestUrl("//[", "localhost")?? null).toBeNull();
    expect(parseRequestUrl("/x?y=1", "bad host")?.pathname).toBe("/x");
  });
});

describe("safeAttachmentFilename", () => {
  it("keeps plain names and replaces traversal or odd names", () => {
    expect(safeAttachmentFilename("photo-1.png", "gen")).toBe("photo-1.png");
    expect(safeAttachmentFilename("My Report.pdf", "gen")).toBe("My Report.pdf");
    for (const bad of ["../x", "..", ".", "/etc/passwd", "a/b", "a\\b", ".hidden", "x\u0000y", "a\nb", "", "  ", "%2e%2e/x y/z"]) {
      const got = safeAttachmentFilename(bad, "gen");
      if (bad === "%2e%2e/x y/z") expect(got).toBe("gen");
      else expect(got, JSON.stringify(bad)).toBe("gen");
    }
    expect(safeAttachmentFilename(undefined, "gen")).toBe("gen");
    expect(safeAttachmentFilename(42, "gen")).toBe("gen");
  });
});

describe("isSafeBashCommand hardening", () => {
  it("still auto-approves plain read-only commands", () => {
    for (const c of ["pwd", "ls -la", "git status", "git diff HEAD~1", "git log --oneline"]) {
      expect(isSafeBashCommand(c), c).toBe(true);
    }
    const repo = mkdtempSync(join(tmpdir(), "cs-safe-bash-"));
    try {
      for (const c of ["cat README.md"]) {
        expect(isSafeBashCommand(c, { cwd: repo }), c).toBe(true);
      }
      // grep/rg are no longer Bash auto-approved (Claude's Grep tool is path-checked).
      for (const c of ["grep -n foo src", "rg foo src"]) {
        expect(isSafeBashCommand(c, { cwd: repo }), c).toBe(false);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
  it("no longer auto-approves commands that can run programs or write files", () => {
    for (const c of [
      "find . -exec rm -rf {} +",
      "find . -delete",
      "env rm -rf /",
      "command rm x",
      "awk BEGIN{system(id)}",
      "sed -n 1p file",
      "tee /etc/cron.d/x",
      "git config core.pager sh",
      "git branch -D main",
      "git stash drop",
      "sort -o /tmp/x file",
      "less file",
      "fd -x rm",
      "rg --pre sh foo",
      "uniq in out",
      "git -c core.pager=sh log",
      "date -s 2020-01-01",
      "hostname newname",
    ]) {
      expect(isSafeBashCommand(c), c).toBe(false);
    }
  });
  it("rejects newlines, carriage returns, NUL and other shell syntax", () => {
    for (const c of [
      "ls\nrm -rf /",
      "ls\rrm -rf /",
      "ls\u0000rm",
      "ls\trm",
      "ls\u2028rm",
      "PATH=/tmp ls",
      "ls 'a'",
      'ls "a"',
      "ls a\\ b",
      "ls *.txt",
            "echo hi # x",
      "ls !!",
      "/bin/ls",
      "./ls",
    ]) {
      expect(isSafeBashCommand(c), JSON.stringify(c)).toBe(false);
    }
  });
});

describe("config bind default", () => {
  it("treats a config without bindHost as auto (loopback + Tailscale), not every interface", () => {
    const dir = mkdtempSync(join(tmpdir(), "cs-bind-"));
    const p = join(dir, "config.json");
    const { writeFileSync } = require("node:fs") as typeof import("node:fs");
    writeFileSync(p, JSON.stringify({ hostToken: "x".repeat(32), bindPort: 6996 }));
    expect(loadConfig(p).bindHost).toBe("auto");
    writeFileSync(p, JSON.stringify({ hostToken: "x".repeat(32), bindHost: "0.0.0.0" }));
    expect(loadConfig(p).bindHost).toBe("0.0.0.0");
    rmSync(dir, { recursive: true, force: true });
  });
});
