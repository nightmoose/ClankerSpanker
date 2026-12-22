import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SAFE_BASH_COMMANDS, isSafeBashCommand } from "./acp/session-helpers.js";
import {
  allTools,
  assertPublicHttpUrl,
  isPrivateOrReservedIp,
  parseNonStandardIpv4,
  type DnsLookupFn,
} from "./bot/tools/index.js";
import { buildWindowsToastInvocation } from "./notify/local.js";
import { defaultProfiles } from "./profiles.js";
import { SandboxUnavailableError, assertSandboxTool } from "./sandbox.js";
import { SessionManager } from "./acp/session-manager.js";
import { startServer } from "./server.js";
import type { HostConfigFile } from "./types.js";

describe("Item 1: git is completely removed from Bash auto-approval", () => {
  let root = "";
  let cwd = "";

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), "cs-pr48-bash-"));
    cwd = join(root, "repo");
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(cwd, "README.md"), "# hi\n");
  });

  afterAll(() => rmSync(root, { recursive: true, force: true }));

  it("excludes git from SAFE_BASH_COMMANDS and leaves only pwd, ls, cat", () => {
    expect([...SAFE_BASH_COMMANDS].sort()).toEqual(["cat", "ls", "pwd"]);
  });

  it("returns false for git status/diff/log even inside project cwd", () => {
    const opts = { cwd, protectedDirs: [] };
    for (const cmd of [
      "git status",
      "git diff",
      "git diff --stat",
      "git log",
      "git log --oneline -n 5",
      "git status -s",
    ]) {
      expect(isSafeBashCommand(cmd, opts), cmd).toBe(false);
    }
    expect(isSafeBashCommand("pwd", opts)).toBe(true);
    expect(isSafeBashCommand("ls -la", opts)).toBe(true);
    expect(isSafeBashCommand("cat README.md", opts)).toBe(true);
  });
});

describe("Item 2: fresh-install default profiles are generic", () => {
  it("contains only generic defaults (Personal, Work, Grok) with no client/org names", () => {
    const profiles = defaultProfiles();
    const ids = profiles.map((p) => p.id);
    const names = profiles.map((p) => p.name);
    expect(ids).toEqual(["personal", "work", "grok"]);
    expect(names).toEqual(["Personal", "Work", "Grok"]);
    expect(JSON.stringify(profiles).toLowerCase()).not.toMatch(/fullscore|nightmoose|contractgate/);
  });
});

describe("Item 3: Bot SSRF protection (DNS + IPv4/IPv6/non-standard encodings + redirects)", () => {
  const publicDns: DnsLookupFn = async () => [{ address: "93.184.216.34", family: 4 }];

  it("parses non-standard IPv4 encodings to dotted quad", () => {
    expect(parseNonStandardIpv4("2130706433")).toBe("127.0.0.1");
    expect(parseNonStandardIpv4("0177.0.0.1")).toBe("127.0.0.1");
    expect(parseNonStandardIpv4("0x7f000001")).toBe("127.0.0.1");
    expect(parseNonStandardIpv4("127.1")).toBe("127.0.0.1");
    expect(parseNonStandardIpv4("2852039166")).toBe("169.254.169.254");
    expect(parseNonStandardIpv4("example.com")).toBeNull();
  });

  it("classifies private, loopback, metadata, CGNAT, ULA, link-local, multicast, and IPv4-mapped IPv6 as private", () => {
    for (const ip of [
      "0.0.0.0",
      "0.1.2.3",
      [10, 0, 0, 1].join("."),
      "100.64.0.1",
      "127.0.0.1",
      "127.255.255.254",
      "169.254.169.254",
      [172, 16, 0, 1].join("."),
      [172, 31, 255, 254].join("."),
      "192.0.0.1",
      [192, 168, 1, 1].join("."),
      "198.18.0.1",
      "224.0.0.1",
      "240.0.0.1",
      "255.255.255.255",
      "::",
      "::1",
      "fc00::1",
      "fd12:3456:789a::1",
      "fe80::1",
      "ff02::1",
      "::ffff:127.0.0.1",
      "::ffff:169.254.169.254",
      "::ffff:" + [10, 0, 0, 1].join("."),
      "::ffff:7f00:1",
      "64:ff9b::127.0.0.1",
      "2002:7f00:0001::",
    ]) {
      expect(isPrivateOrReservedIp(ip), ip).toBe(true);
    }

    for (const pub of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "2606:2800:220:1:248:1893:25c8:1946"]) {
      expect(isPrivateOrReservedIp(pub), pub).toBe(false);
    }
  });

  it("blocks literal private/metadata/non-standard IP URLs", async () => {
    for (const url of [
      "http://127.0.0.1:6996/health",
      "http://169.254.169.254/latest/meta-data/",
      "http://2130706433/",
      "http://0177.0.0.1/",
      "http://0x7f000001/",
      "http://127.1/",
      "http://[::1]:6996/",
      "http://[fc00::1]/",
      "http://[fe80::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:169.254.169.254]/",
      "http://localhost./",
      "http://foo.localhost/",
      "http://metadata.google.internal/",
    ]) {
      await expect(assertPublicHttpUrl(url, publicDns), url).rejects.toThrow(/Refusing private/);
    }
  });

  it("blocks hostnames whose DNS resolves to any private IP (including mixed records)", async () => {
    const privateDns: DnsLookupFn = async () => [{ address: "169.254.169.254", family: 4 }];
    await expect(assertPublicHttpUrl("https://evil.example/", privateDns)).rejects.toThrow(/Refusing private/);

    const mixedDns: DnsLookupFn = async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ];
    await expect(assertPublicHttpUrl("https://dual.example/", mixedDns)).rejects.toThrow(/Refusing private/);
  });

  it("allows public hostnames resolving to public IPs and blocks redirects to private IPs", async () => {
    const ok = await assertPublicHttpUrl("https://example.com/docs", publicDns);
    expect(ok.hostname).toBe("example.com");

    const webFetch = allTools().find((t) => t.spec.name === "web_fetch")!;
    await expect(
      webFetch.execute(
        { url: "https://example.com/start" },
        {
          cwd: tmpdir(),
          sessionId: "s1",
          dnsLookup: publicDns,
          fetchImpl: async () =>
            new Response("", {
              status: 302,
              headers: { location: "http://169.254.169.254/latest/meta-data/" },
            }),
        },
      ),
    ).rejects.toThrow(/Refusing private/);
  });
});

describe("Item 4: Windows PowerShell notification injection is prevented", () => {
  it("passes title and message only via env vars with a fixed -EncodedCommand script", () => {
    const payloads = [
      "$(calc.exe)",
      "`id`",
      '"\x27; Start-Process calc; \x27"',
      "$($env:USERNAME)",
    ];
    const base = buildWindowsToastInvocation("Normal", "Body", {});
    for (const payload of payloads) {
      const inv = buildWindowsToastInvocation(payload, payload, {});
      expect(inv.file).toBe("powershell.exe");
      expect(inv.args[0]).toBe("-NoProfile");
      expect(inv.args[1]).toBe("-NonInteractive");
      expect(inv.args[2]).toBe("-EncodedCommand");
      // The encoded command is strictly constant regardless of title/message!
      expect(inv.args[3]).toBe(base.args[3]);
      const decoded = Buffer.from(inv.args[3]!, "base64").toString("utf16le");
      expect(decoded).toContain("$env:CLANKER_NOTIFY_TITLE");
      expect(decoded).toContain("$env:CLANKER_NOTIFY_BODY");
      expect(decoded).not.toContain(payload);
      expect(inv.args.join(" ")).not.toContain(payload);
      expect(inv.env.CLANKER_NOTIFY_TITLE).toBe(payload);
      expect(inv.env.CLANKER_NOTIFY_BODY).toBe(payload);
    }
  });
});

describe("Item 5: HTTP 500 handlers return generic error without leaking paths or stack traces", () => {
  let dataDir = "";
  let shutdown: (() => Promise<void>) | null = null;
  let port = 0;
  const token = "t".repeat(32);

  beforeAll(async () => {
    dataDir = mkdtempSync(join(tmpdir(), "cs-pr48-500-"));
    const projDir = join(dataDir, "proj");
    mkdirSync(projDir, { recursive: true });
    // Create a project with an attachment record whose backing file does not exist on disk,
    // which causes fsReadFileSync(full) to throw ENOENT containing the absolute path.
    const config: HostConfigFile = {
      hostToken: token,
      bindHost: "127.0.0.1",
      bindPort: 0,
      grokBinary: "/bin/echo",
      projects: [
        {
          id: "p1",
          name: "P1",
          path: projDir,
          paths: [projDir],
          attachments: [
            {
              id: "a1",
              filename: "missing-secret-file.txt",
              mimeType: "text/plain",
              size: 10,
              createdAt: new Date().toISOString(),
            },
          ],
        },
      ],
      allowCustomPaths: true,
      profiles: defaultProfiles(),
      autoApproveKinds: ["read"],
      notifyDesktop: false,
      dataDir,
    };
    const manager = new SessionManager(config);
    const started = startServer(config, manager);
    shutdown = started.shutdown;
    const srv = [...started.listeners.values()][0]!;
    await new Promise<void>((resolve) => {
      if (srv.listening) resolve();
      else srv.once("listening", () => resolve());
    });
    port = (srv.address() as AddressInfo).port;
  });

  afterAll(async () => {
    if (shutdown) await shutdown();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it("returns generic Internal server error without leaking absolute paths", async () => {
    const res = await fetch(`http://127.0.0.1:${port}/projects/p1/attachments/a1`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error?: string };
    expect(body).toEqual({ error: "Internal server error" });
    expect(JSON.stringify(body)).not.toContain(dataDir);
    expect(JSON.stringify(body)).not.toContain("ENOENT");
    expect(JSON.stringify(body)).not.toContain("missing-secret-file.txt");
  });
});

describe("Item 6: macOS sandbox mode fails cleanly", () => {
  it("throws SandboxUnavailableError with Linux-only guidance on darwin", () => {
    expect(() => assertSandboxTool("darwin")).toThrow(SandboxUnavailableError);
    expect(() => assertSandboxTool("darwin")).toThrow(/Linux only/i);
  });
});
