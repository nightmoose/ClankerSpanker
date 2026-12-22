import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { normalizeProject } from "../config.js";
import type { HostConfigFile } from "../types.js";
import { HUNTER_BOT_ID, seedHunter } from "./seed.js";
import { BotStore } from "./store.js";

function config(dir: string): HostConfigFile {
  return {
    hostToken: "t",
    bindHost: "127.0.0.1",
    bindPort: 0,
    grokBinary: "grok",
    projects: [],
    allowCustomPaths: true,
    profiles: [{ id: "personal", name: "Personal", backend: "claude", color: "#A78BFA" }],
    autoApproveKinds: ["read"],
    notifyDesktop: false,
    dataDir: dir,
  };
}

function scratch(): { dataDir: string; configPath: string; checkout: string } {
  const dataDir = mkdtempSync(join(tmpdir(), "cs-seed-"));
  return {
    dataDir,
    configPath: join(dataDir, "config.json"),
    checkout: join(dataDir, "example-workspace"),
  };
}

describe("seedHunter", () => {
  it("drops an unbound example bot when this host has no usable workspace", () => {
    const { dataDir, configPath, checkout } = scratch();
    const cfg = config(dataDir);
    const store = new BotStore(dataDir);
    store.create({
      id: HUNTER_BOT_ID,
      name: "Repo Triage",
      enabled: false,
      profileId: "personal",
      projectId: "example-workspace",
      job: "old",
      interval: "6h",
    });
    store.create({
      id: "other-bot",
      name: "Other",
      enabled: false,
      profileId: "personal",
      projectId: "somewhere",
      job: "keep me",
      interval: "1d",
    });

    seedHunter(cfg, store, { workspaceDir: checkout, configPath });

    expect(store.get(HUNTER_BOT_ID)).toBeNull();
    expect(store.get("other-bot")?.job).toBe("keep me");
    expect(cfg.projects).toEqual([]);
  });

  it("creates the example project and a paused Repo Triage bot when the workspace exists", () => {
    const { dataDir, configPath, checkout } = scratch();
    mkdirSync(checkout);
    const cfg = config(dataDir);
    const store = new BotStore(dataDir);

    seedHunter(cfg, store, { workspaceDir: checkout, configPath });

    expect(cfg.projects.map((p) => p.id)).toEqual(["example-workspace"]);
    expect(cfg.projects[0]?.path).toBe(checkout);
    const bot = store.get(HUNTER_BOT_ID);
    expect(bot?.name).toBe("Repo Triage");
    expect(bot?.projectId).toBe("example-workspace");
    expect(bot?.enabled).toBe(false);
    expect(bot?.profileId).toBe("personal");
  });

  it("binds the example bot to whichever project already covers the workspace", () => {
    const { dataDir, configPath, checkout } = scratch();
    mkdirSync(checkout);
    const elsewhere = join(dataDir, "elsewhere");
    mkdirSync(elsewhere);
    const cfg = config(dataDir);
    cfg.projects = [
      normalizeProject({
        id: "work",
        name: "Work",
        path: elsewhere,
        paths: [elsewhere, checkout],
      }),
    ];
    const store = new BotStore(dataDir);
    store.create({
      id: HUNTER_BOT_ID,
      name: "Repo Triage",
      enabled: false,
      profileId: "personal",
      projectId: "example-workspace",
      job: "Triage the repo.",
      interval: "6h",
    });

    seedHunter(cfg, store, { workspaceDir: checkout, configPath });

    expect(cfg.projects.map((p) => p.id)).toEqual(["work"]);
    expect(store.get(HUNTER_BOT_ID)?.projectId).toBe("work");
    expect(store.get(HUNTER_BOT_ID)?.enabled).toBe(false);
  });

  it("repoints a dead example-workspace project at the checkout instead of 400ing", () => {
    const { dataDir, configPath, checkout } = scratch();
    mkdirSync(checkout);
    const cfg = config(dataDir);
    cfg.projects = [
      normalizeProject({
        id: "example-workspace",
        name: "Example Workspace",
        path: join(dataDir, "missing-checkout"),
      }),
    ];
    const store = new BotStore(dataDir);
    writeFileSync(configPath, "{}\n");

    seedHunter(cfg, store, { workspaceDir: checkout, configPath });

    expect(cfg.projects).toHaveLength(1);
    expect(cfg.projects[0]?.path).toBe(checkout);
    expect(store.get(HUNTER_BOT_ID)?.projectId).toBe("example-workspace");
  });
});
