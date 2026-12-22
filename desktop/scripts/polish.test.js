"use strict";

/**
 * Desktop polish tests: the file-viewer read guard (project-root confinement)
 * and the read-time bindHost fallback. Plain Node, no Electron. Run directly
 * with `node desktop/scripts/polish.test.js`; `npm run smoke` runs it too.
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  OUTSIDE_ERROR,
  resolveReadableLocalFile,
  projectRootsFromConfig,
} = require("../src/local-file-guard");
const { publicHostConfig } = require("../src/host-config-io");

let passed = 0;
function check(name, fn) {
  fn();
  passed++;
  console.log(`[polish] ok: ${name}`);
}

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "clanker-polish-")));
const projA = path.join(home, "code", "alpha");
const projB = path.join(home, "code", "beta-extra");
const outside = path.join(home, "Documents");
const configDir = path.join(home, ".grok-dispatch");
for (const d of [projA, path.join(projA, "src"), projB, outside, configDir]) {
  fs.mkdirSync(d, { recursive: true });
}
fs.writeFileSync(path.join(projA, "README.md"), "# alpha\n");
fs.writeFileSync(path.join(projA, "src", "index.js"), "console.log(1)\n");
fs.writeFileSync(path.join(projB, "notes.txt"), "beta\n");
fs.writeFileSync(path.join(outside, "diary.txt"), "private\n");
fs.writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ hostToken: "fixture" }));
fs.writeFileSync(path.join(home, "loose.txt"), "home file\n");
// Symlink inside the project pointing at the host token file, and one pointing
// at an arbitrary file outside the project.
fs.symlinkSync(path.join(configDir, "config.json"), path.join(projA, "leak-config.json"));
fs.symlinkSync(path.join(outside, "diary.txt"), path.join(projA, "leak-diary.txt"));
// Symlink inside the project that stays inside the project is fine.
fs.symlinkSync(path.join(projA, "README.md"), path.join(projA, "readme-link.md"));
// A project whose root is itself a symlink to a real folder.
const projCReal = path.join(home, "code", "gamma-real");
fs.mkdirSync(projCReal);
fs.writeFileSync(path.join(projCReal, "g.txt"), "gamma\n");
fs.symlinkSync(projCReal, path.join(home, "code", "gamma"));

const configPath = path.join(configDir, "config.json");
const config = {
  dataDir: configDir,
  projects: [
    { id: "alpha", name: "Alpha", path: "~/code/alpha" },
    { id: "multi", name: "Multi", path: projB, paths: [projB] },
    { id: "gamma", name: "Gamma", paths: ["~/code/gamma"] },
  ],
};
const opts = { config, configPath, home };

try {
  check("project roots include path and paths fields, home-expanded", () => {
    const roots = projectRootsFromConfig(config, home);
    assert.deepEqual(roots.sort(), [projA, projB, path.join(home, "code", "gamma")].sort());
  });

  check("allows a real file inside a configured project root (legacy path)", () => {
    const r = resolveReadableLocalFile(path.join(projA, "README.md"), opts);
    assert.equal(r.ok, true);
    assert.equal(r.path, path.join(projA, "README.md"));
  });

  check("allows a nested file via ~/ path", () => {
    const r = resolveReadableLocalFile("~/code/alpha/src/index.js", opts);
    assert.equal(r.ok, true);
  });

  check("allows a file inside a paths[] root", () => {
    assert.equal(resolveReadableLocalFile(path.join(projB, "notes.txt"), opts).ok, true);
  });

  check("allows a file under a symlinked project root", () => {
    assert.equal(resolveReadableLocalFile("~/code/gamma/g.txt", opts).ok, true);
  });

  check("allows a symlink inside the project that resolves inside it", () => {
    assert.equal(resolveReadableLocalFile(path.join(projA, "readme-link.md"), opts).ok, true);
  });

  check("rejects an arbitrary ~ file", () => {
    const r = resolveReadableLocalFile("~/loose.txt", opts);
    assert.deepEqual(r, { ok: false, error: OUTSIDE_ERROR });
    assert.equal(resolveReadableLocalFile(path.join(outside, "diary.txt"), opts).ok, false);
  });

  check("rejects ~/.grok-dispatch/config.json", () => {
    assert.equal(resolveReadableLocalFile("~/.grok-dispatch/config.json", opts).ok, false);
    assert.equal(resolveReadableLocalFile(configPath, opts).ok, false);
  });

  check("rejects ../ traversal out of a project root", () => {
    const r = resolveReadableLocalFile(path.join(projA, "..", "..", ".grok-dispatch", "config.json"), opts);
    assert.equal(r.ok, false);
    assert.equal(resolveReadableLocalFile("~/code/alpha/../../Documents/diary.txt", opts).ok, false);
    assert.equal(resolveReadableLocalFile("~/code/alpha/../beta-extra/../../loose.txt", opts).ok, false);
  });

  check("rejects a symlink inside a project root pointing outside", () => {
    assert.equal(resolveReadableLocalFile(path.join(projA, "leak-diary.txt"), opts).ok, false);
  });

  check("rejects a symlink inside a project root pointing at the host config", () => {
    assert.equal(resolveReadableLocalFile(path.join(projA, "leak-config.json"), opts).ok, false);
  });

  check("rejects the host config even when a project root contains it", () => {
    const wide = { projects: [{ id: "home", name: "Home", path: home }] };
    assert.equal(resolveReadableLocalFile(path.join(outside, "diary.txt"), { ...opts, config: wide }).ok, true);
    assert.equal(resolveReadableLocalFile(configPath, { ...opts, config: wide }).ok, false);
    assert.equal(resolveReadableLocalFile(path.join(projA, "leak-config.json"), { ...opts, config: wide }).ok, false);
  });

  check("rejects a sibling folder that only shares a name prefix", () => {
    const sib = path.join(home, "code", "alpha-secrets");
    fs.mkdirSync(sib, { recursive: true });
    fs.writeFileSync(path.join(sib, "s.txt"), "x");
    assert.equal(resolveReadableLocalFile(path.join(sib, "s.txt"), opts).ok, false);
  });

  check("rejects everything when no projects are configured", () => {
    assert.equal(resolveReadableLocalFile(path.join(projA, "README.md"), { ...opts, config: { projects: [] } }).ok, false);
    assert.equal(resolveReadableLocalFile(path.join(projA, "README.md"), { ...opts, config: null }).ok, false);
  });

  check("rejects empty or non-string targets and missing files", () => {
    assert.equal(resolveReadableLocalFile("", opts).ok, false);
    assert.equal(resolveReadableLocalFile(undefined, opts).ok, false);
    assert.equal(resolveReadableLocalFile(path.join(projA, "missing.txt"), opts).ok, false);
  });

  check("publicHostConfig: missing bindHost falls back to auto", () => {
    assert.equal(publicHostConfig({ hostToken: "x" }).bindHost, "auto");
    assert.equal(publicHostConfig({ hostToken: "x", bindHost: "" }).bindHost, "auto");
  });

  check("publicHostConfig: explicit 0.0.0.0 is preserved", () => {
    assert.equal(publicHostConfig({ bindHost: "0.0.0.0" }).bindHost, "0.0.0.0");
    assert.equal(publicHostConfig({ bindHost: "auto" }).bindHost, "auto");
    assert.equal(publicHostConfig({ bindHost: "127.0.0.1" }).bindHost, "127.0.0.1");
  });

  console.log(`[polish] ${passed} checks passed`);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
