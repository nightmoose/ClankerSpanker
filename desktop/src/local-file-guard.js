"use strict";

/**
 * Confine the Electron `fs:read-file` IPC (file viewer) to configured project
 * roots. The renderer is a viewer, not a file manager: it may only read files
 * that resolve (via realpath, so symlinks and `..` are followed first) to a
 * location strictly inside one of the project folders listed in the host
 * config (`projects[].paths`, or the legacy `projects[].path`). The host
 * config directory (`~/.grok-dispatch`, or a configured `dataDir`) is always
 * refused, even if a project root happens to contain it.
 */

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const OUTSIDE_ERROR = "Outside configured project folders";

function expandHome(p, home = os.homedir()) {
  if (typeof p !== "string") return "";
  const s = p.trim();
  if (s === "~") return home;
  if (s.startsWith("~/")) return path.join(home, s.slice(2));
  return s;
}

/** All configured project roots (raw, home-expanded, absolute). */
function projectRootsFromConfig(config, home = os.homedir()) {
  const out = [];
  const projects = Array.isArray(config?.projects) ? config.projects : [];
  for (const p of projects) {
    if (!p || typeof p !== "object") continue;
    const listed = Array.isArray(p.paths) ? p.paths : [];
    const candidates = [...listed, p.path];
    for (const c of candidates) {
      if (typeof c !== "string" || !c.trim()) continue;
      const expanded = expandHome(c, home);
      if (!path.isAbsolute(expanded)) continue; // relative roots are ambiguous; skip
      out.push(path.resolve(expanded));
    }
  }
  return [...new Set(out)];
}

/** Host config directories that must never be readable through the viewer. */
function protectedDirsFromConfig(config, configPath, home = os.homedir()) {
  const dirs = [path.join(home, ".grok-dispatch")];
  if (typeof config?.dataDir === "string" && config.dataDir.trim()) {
    dirs.push(path.resolve(expandHome(config.dataDir, home)));
  }
  if (typeof configPath === "string" && configPath.trim()) {
    dirs.push(path.dirname(path.resolve(expandHome(configPath, home))));
  }
  return [...new Set(dirs)];
}

function realpathOrNull(p) {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return null;
  }
}

function isInside(child, root) {
  if (child === root) return true;
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  return child.startsWith(prefix);
}

/**
 * Resolve `target` and decide whether the viewer may read it.
 * Returns { ok: true, path } with the real path, or { ok: false, error }.
 */
function resolveReadableLocalFile(target, { config, configPath, home = os.homedir() } = {}) {
  if (typeof target !== "string" || !target.trim()) {
    return { ok: false, error: "No path" };
  }
  const expanded = expandHome(target, home);
  const resolved = path.resolve(expanded);
  const real = realpathOrNull(resolved);
  if (!real) {
    return { ok: false, error: "Not found or unreadable" };
  }

  for (const dir of protectedDirsFromConfig(config, configPath, home)) {
    const realDir = realpathOrNull(dir) || dir;
    if (isInside(real, realDir) || isInside(real, dir)) {
      return { ok: false, error: OUTSIDE_ERROR };
    }
  }

  const roots = projectRootsFromConfig(config, home)
    .map((r) => realpathOrNull(r))
    .filter(Boolean);
  if (!roots.some((root) => isInside(real, root))) {
    return { ok: false, error: OUTSIDE_ERROR };
  }
  return { ok: true, path: real };
}

module.exports = {
  OUTSIDE_ERROR,
  expandHome,
  projectRootsFromConfig,
  protectedDirsFromConfig,
  resolveReadableLocalFile,
};
