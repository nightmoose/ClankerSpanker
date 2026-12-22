import { existsSync, lstatSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

export const OUTBOX_DIR = ".bot-outbox";

/**
 * Resolve a path through symlinks, walking up to the deepest existing ancestor
 * when the leaf does not exist yet so symlink escapes cannot hide behind a
 * nonexistent child or dangling link.
 */
function canonicalPath(p: string, depth = 0): string {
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

function isInside(base: string, target: string): boolean {
  const rel = relative(base, target);
  if (rel === "") return true;
  return !(rel.startsWith("..") || rel === ".." || rel.split(sep)[0] === "..");
}

export function resolveUnderCwd(cwd: string, requested: string): string {
  const base = canonicalPath(cwd);
  const lexicalTarget = resolve(base, requested);
  if (!isInside(base, lexicalTarget)) {
    throw new Error(`Path escapes cwd: ${requested}`);
  }
  const realTarget = canonicalPath(lexicalTarget);
  if (!isInside(base, realTarget)) {
    throw new Error(`Path escapes cwd: ${requested}`);
  }
  return realTarget;
}

export function assertOutboxPath(cwd: string, requested: string): string {
  const target = resolveUnderCwd(cwd, requested);
  const outbox = canonicalPath(resolve(cwd, OUTBOX_DIR));
  if (!isInside(outbox, target)) {
    throw new Error(`write_file is confined to ${OUTBOX_DIR}/ (got ${requested})`);
  }
  return target;
}

export function outboxDir(cwd: string): string {
  return join(resolve(cwd), OUTBOX_DIR);
}

export function isExistingDir(path: string): boolean {
  try {
    return existsSync(path) && statSync(path).isDirectory();
  } catch {
    return false;
  }
}
