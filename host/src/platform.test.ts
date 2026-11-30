import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { killProcessTree } from "./platform.js";

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe("killProcessTree", () => {
  it("kills the process and its grandchild within the grace window", async () => {
    // parent (proc) -> child shell -> grandchild `sleep 30`, with the
    // middle shell staying alive on `wait` so the chain is real (not
    // collapsed by exec-optimization).
    const proc = spawn("sh", [
      "-c",
      "echo PARENT:$$; (sleep 30 & echo GRANDCHILD:$!; wait) & wait",
    ]);

    let parentPid = -1;
    let grandchildPid = -1;
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      proc.stdout?.on("data", (chunk) => {
        buf += chunk.toString();
        const parent = /PARENT:(\d+)/.exec(buf);
        const grandchild = /GRANDCHILD:(\d+)/.exec(buf);
        if (parent) parentPid = Number.parseInt(parent[1], 10);
        if (grandchild) grandchildPid = Number.parseInt(grandchild[1], 10);
        if (parentPid > 0 && grandchildPid > 0) resolve();
      });
      proc.once("error", reject);
    });

    try {
      await killProcessTree(proc, 500);
      expect(isAlive(parentPid)).toBe(false);
      expect(isAlive(grandchildPid)).toBe(false);
    } finally {
      try {
        process.kill(parentPid, "SIGKILL");
      } catch {
        /* already gone */
      }
      try {
        process.kill(grandchildPid, "SIGKILL");
      } catch {
        /* already gone */
      }
    }
  });
});
