import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { HostConfigFile, ProjectInfo } from "../types.js";
import { isUsableCwd, normalizeProject, saveConfig } from "../config.js";
import { expandHome } from "../project-resolve.js";
import type { BotStore } from "./store.js";

export const HUNTER_BOT_ID = "repo-triage";
/** Default owner profile id for the example bot. */
export const OWNER_PROFILE_ID = "personal";
/** Legacy bot-only profile chip id; hidden and no longer required. */
export const BOT_PROFILE_ID = "bot";

const EXAMPLE_BOT_JOB = `You are Repo Triage, an autonomous scheduled assistant for this workspace.

Each run:
1. Inspect recent changes, TODO/FIXME comments, and documentation drift inside the workspace (read_file, grep, list_dir).
2. Write a concise dated triage brief (today's UTC date) under .bot-outbox/ summarizing actionable items and suggested next steps.
3. For any external follow-up that would leave the machine, call propose_outbound to save a draft for human review. You cannot send anything directly.

Never use shell. File writes stay in .bot-outbox/.`;

export interface SeedHunterOptions {
  /** Optional workspace checkout directory to bind the example bot to. */
  workspaceDir?: string;
  /** Where project updates are written. Tests pass a scratch file. */
  configPath?: string;
}

/**
 * Idempotent: bind the disabled example bot ("Repo Triage") to the requested
 * workspace directory (or the first usable configured project) when present.
 * Never creates a bot pinned to a missing project id, and never adds an extra
 * profile chip.
 */
export function seedHunter(
  config: HostConfigFile,
  store: BotStore,
  opts?: SeedHunterOptions,
): void {
  hideLegacyBotChip(config, opts?.configPath);
  const project = resolveExampleProject(config, opts?.workspaceDir, opts?.configPath);
  const ownerId = ownerProfileId(config);
  if (project) {
    ensureExampleBot(store, ownerId, project.id);
    if (project.dir) ensureOutboxGitignore(project.dir);
  } else {
    dropUnboundExampleBot(store);
  }
}

function ownerProfileId(config: HostConfigFile): string {
  if (config.profiles.some((p) => p.id === OWNER_PROFILE_ID)) return OWNER_PROFILE_ID;
  const first = config.profiles.find((p) => p.id !== BOT_PROFILE_ID && p.backend !== "bot");
  if (first) return first.id;
  return config.profiles[0]?.id ?? OWNER_PROFILE_ID;
}

/** Drop leftover bot-only profile chips — bot sessions belong on a regular profile. */
function hideLegacyBotChip(config: HostConfigFile, configPath?: string): void {
  const next = config.profiles.filter((p) => p.id !== BOT_PROFILE_ID && p.backend !== "bot");
  if (next.length === config.profiles.length) return;
  config.profiles = next;
  saveConfig(config, configPath);
}

function projectDirs(project: Pick<ProjectInfo, "path" | "paths">): string[] {
  const listed = (project.paths ?? []).map((p) => p.trim()).filter(Boolean);
  const all = listed.length > 0 ? listed : (project.path?.trim() ? [project.path] : []);
  return all.map((p) => resolve(expandHome(p)));
}

function coversDir(project: Pick<ProjectInfo, "path" | "paths">, dir: string): boolean {
  const wanted = resolve(dir);
  return projectDirs(project).some((p) => p === wanted);
}

function resolveExampleProject(
  config: HostConfigFile,
  explicitDir: string | undefined,
  configPath?: string,
): { id: string; dir: string } | null {
  if (explicitDir) {
    const dir = resolve(expandHome(explicitDir));
    const usable = existsSync(dir) && isUsableCwd(dir);
    const byPath = config.projects.find((p) => coversDir(p, dir));
    if (byPath && usable) return { id: byPath.id, dir };

    const byId = config.projects.find((p) => p.id === "example-workspace");
    if (byId) {
      const existingUsable = projectDirs(byId).find((p) => isUsableCwd(p));
      if (existingUsable) return { id: byId.id, dir: existingUsable };
      if (usable) {
        const idx = config.projects.findIndex((p) => p.id === "example-workspace");
        config.projects[idx] = normalizeProject({
          ...byId,
          name: byId.name || "Example Workspace",
          path: dir,
          paths: [dir],
        });
        saveConfig(config, configPath);
        return { id: byId.id, dir };
      }
      return null;
    }

    if (!usable) return null;
    config.projects.push(
      normalizeProject({
        id: "example-workspace",
        name: "Example Workspace",
        path: dir,
        color: "#73B8FF",
      }),
    );
    saveConfig(config, configPath);
    return { id: "example-workspace", dir };
  }

  for (const project of config.projects) {
    const dir = projectDirs(project).find((p) => existsSync(p) && isUsableCwd(p));
    if (dir) return { id: project.id, dir };
  }
  return null;
}

function ensureExampleBot(store: BotStore, profileId: string, projectId: string): void {
  const existing = store.get(HUNTER_BOT_ID);
  if (existing) {
    const patch: { profileId?: string; job?: string; projectId?: string } = {};
    if (existing.profileId === BOT_PROFILE_ID || existing.profileId !== profileId) {
      patch.profileId = profileId;
    }
    if (existing.projectId !== projectId) patch.projectId = projectId;
    if (Object.keys(patch).length) store.update(HUNTER_BOT_ID, patch);
    return;
  }
  store.create({
    id: HUNTER_BOT_ID,
    name: "Repo Triage",
    enabled: false,
    profileId,
    projectId,
    job: EXAMPLE_BOT_JOB,
    interval: "6h",
    tools: [],
    maxTurnsPerRun: 20,
  });
}

/** Remove an unbound seeded example bot whose project no longer exists. Leaves user bots alone. */
function dropUnboundExampleBot(store: BotStore): void {
  const existing = store.get(HUNTER_BOT_ID);
  if (!existing || existing.projectId !== "example-workspace") return;
  store.delete(HUNTER_BOT_ID);
}

function ensureOutboxGitignore(repo: string): void {
  if (!existsSync(repo)) return;
  const outbox = join(repo, ".bot-outbox");
  mkdirSync(outbox, { recursive: true });
  const ignore = join(outbox, ".gitignore");
  if (!existsSync(ignore)) {
    writeFileSync(ignore, "*\n!.gitignore\n", "utf8");
  }
  const gi = join(repo, ".gitignore");
  if (!existsSync(gi)) return;
  const text = readFileSync(gi, "utf8");
  if (text.split(/\r?\n/).some((l) => l.trim() === ".bot-outbox/" || l.trim() === ".bot-outbox")) {
    return;
  }
  const suffix = text.endsWith("\n") ? "" : "\n";
  writeFileSync(gi, `${text}${suffix}\n# ClankerSpanker bot outbox (drafts, never sent)\n.bot-outbox/\n`, "utf8");
}
