import { describe, expect, it } from "vitest";
import {
  ANTIGRAVITY_PROVIDER_ENV,
  GROK_PROVIDER_ENV,
  isDispatchEnvName,
  mergeScrubbedChildEnv,
  scrubHostEnv,
} from "./env-scrub.js";

describe("env-scrub", () => {
  it("strips dispatch vars, secrets, and DB/Supabase/Postgres URLs while keeping safe dev & provider vars", () => {
    const out = scrubHostEnv({
      PATH: "/usr/bin",
      CLAUDE_DISPATCH_TOKEN: "tok",
      GROK_DISPATCH_TOKEN: "tok",
      CLAUDE_APPROVAL_SOCK: "/tmp/a.sock",
      GITHUB_TOKEN: "ghp-x",
      DATABASE_URL: "postgres://a:b@h/d",
      SUPABASE_DB_URL: "postgres://a:b@h/d",
      POSTGRES_PRISMA_URL: "postgres://a:b@h/d",
      POSTGRES_URL_NON_POOLING: "postgres://a:b@h/d",
      ANTHROPIC_API_KEY: "sk-ant",
      MAX_THINKING_TOKENS: "16000",
      CLAUDE_CODE_MAX_OUTPUT_TOKENS: "32000",
      GIT_AUTHOR_NAME: "Dev",
      GIT_AUTHOR_EMAIL: "dev@example.com",
      GIT_COMMITTER_NAME: "Dev",
      GIT_COMMITTER_EMAIL: "dev@example.com",
      SSH_AUTH_SOCK: "/tmp/ssh.sock",
      AWS_PROFILE: "bedrock",
    });
    expect(isDispatchEnvName("CLAUDE_DISPATCH_TOKEN")).toBe(true);
    expect(isDispatchEnvName("PATH")).toBe(false);
    expect(out.CLAUDE_DISPATCH_TOKEN).toBeUndefined();
    expect(out.GROK_DISPATCH_TOKEN).toBeUndefined();
    expect(out.CLAUDE_APPROVAL_SOCK).toBeUndefined();
    expect(out.GITHUB_TOKEN).toBeUndefined();
    expect(out.DATABASE_URL).toBeUndefined();
    expect(out.SUPABASE_DB_URL).toBeUndefined();
    expect(out.POSTGRES_PRISMA_URL).toBeUndefined();
    expect(out.POSTGRES_URL_NON_POOLING).toBeUndefined();
    expect(out.ANTHROPIC_API_KEY).toBe("sk-ant");
    expect(out.MAX_THINKING_TOKENS).toBe("16000");
    expect(out.CLAUDE_CODE_MAX_OUTPUT_TOKENS).toBe("32000");
    expect(out.GIT_AUTHOR_EMAIL).toBe("dev@example.com");
    expect(out.SSH_AUTH_SOCK).toBe("/tmp/ssh.sock");
    expect(out.AWS_PROFILE).toBe("bedrock");
  });

  it("keeps engine-specific provider keys and explicit per-profile overrides only", () => {
    const outGrok = mergeScrubbedChildEnv({ XAI_API_KEY: "xai-1", CLAUDE_DISPATCH_TOKEN: "nope" }, GROK_PROVIDER_ENV);
    expect(outGrok.XAI_API_KEY).toBe("xai-1");
    expect(outGrok.CLAUDE_DISPATCH_TOKEN).toBeUndefined();

    const outAg = mergeScrubbedChildEnv({ GEMINI_API_KEY: "gem-1", GROK_DISPATCH_TOKEN: "nope" }, ANTIGRAVITY_PROVIDER_ENV);
    expect(outAg.GEMINI_API_KEY).toBe("gem-1");
    expect(outAg.GROK_DISPATCH_TOKEN).toBeUndefined();
  });
});
