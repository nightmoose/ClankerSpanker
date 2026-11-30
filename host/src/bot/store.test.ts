import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BotStore } from "./store.js";
import type { Bot } from "../types.js";

function emptyConfig(): { dataDir: string } {
  return {
    dataDir: mkdtempSync(join(tmpdir(), "cs-bot-data-")),
  };
}

function bot(over: Partial<Bot> = {}): Bot {
  return {
    id: "bot1",
    name: "Bot One",
    enabled: true,
    profileId: "profile1",
    projectId: "project1",
    job: "job1",
    interval: "6h",
    tools: [],
    maxTurnsPerRun: 20,
    ...over,
  };
}

describe("BotStore.delete", () => {
  it("create() then delete() removes the bot", async () => {
    const config = emptyConfig();
    const store = new BotStore(config.dataDir);
    const createdBot = store.create(bot());
    expect(store.list()).toContainEqual(createdBot);
    expect(store.get(createdBot.id)).toEqual(createdBot);

    const deleted = store.delete(createdBot.id);
    expect(deleted).toBe(true);
    expect(store.list()).not.toContainEqual(createdBot);
    expect(store.get(createdBot.id)).toBeNull();

    const secondDelete = store.delete(createdBot.id);
    expect(secondDelete).toBe(false);
  });

  it("delete() of a missing id returns false and does not change an existing unrelated bot in the store", async () => {
    const config = emptyConfig();
    const store = new BotStore(config.dataDir);
    const createdBot = store.create(bot());
    expect(store.list()).toContainEqual(createdBot);

    const deleted = store.delete("nonexistent-id");
    expect(deleted).toBe(false);
    expect(store.list()).toContainEqual(createdBot);
    expect(store.get(createdBot.id)).toEqual(createdBot);
  });

  it("After a successful delete, a newly constructed BotStore on the same dataDir does not see the deleted bot", async () => {
    const config = emptyConfig();
    const store = new BotStore(config.dataDir);
    const createdBot = store.create(bot());
    store.delete(createdBot.id);

    const newStore = new BotStore(config.dataDir);
    expect(newStore.list()).not.toContainEqual(createdBot);
    expect(newStore.get(createdBot.id)).toBeNull();
  });
});
