import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { hostConfigRoot, runCommandSandboxed, spawnSandboxed } from "./sandbox.js";

// Show HN hardening: a sandboxed job must not get the host config directory
// (host token, profile secrets) through a cwd or extra dir above it, and the
// Linux jail enters its new root before chroot.
describe("sandbox refuses mounts that contain the host config directory", () => {
  it("refuses cwd equal to or above the secrets directory", () => {
    const root = hostConfigRoot();
    for (const cwd of [root, dirname(root), tmpdir() === dirname(root) ? tmpdir() : "/tmp"]) {
      expect(() => spawnSandboxed({ bin: "/bin/true", args: [], cwd, stdio: "ignore" }), cwd).toThrow(
        /contains the host config directory|host config/,
      );
    }
  });

  it("refuses an extra dir above the secrets directory", () => {
    const cwd = mkdtempSync(join(tmpdir(), "cs-sbx-cwd-"));
    try {
      expect(() =>
        spawnSandboxed({ bin: "/bin/true", args: [], cwd, extraDirs: [dirname(hostConfigRoot())], stdio: "ignore" }),
      ).toThrow(/contains the host config directory/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("still runs a normal workspace on linux", async () => {
    if (process.platform !== "linux") return;
    const cwd = mkdtempSync(join(tmpdir(), "cs-sbx-ok-"));
    mkdirSync(join(cwd, "sub"));
    writeFileSync(join(cwd, "a.txt"), "ok\n");
    try {
      const r = await runCommandSandboxed({ command: "cat a.txt; cd sub && pwd", cwd });
      expect(r.stdout, r.stderr).toContain("ok");
      expect(r.exitCode, r.stderr).toBe(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("enters the new root before chroot on linux", () => {
    const src = readFileSync(new URL("./sandbox.ts", import.meta.url), "utf8");
    expect(src).toContain('cd "$root" || exit 1');
    expect(src).toContain("exec chroot . ");
    expect(src).not.toContain('exec chroot "$root"');
  });
});
