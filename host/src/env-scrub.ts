/**
 * Scrub host environment variables before spawning an unsandboxed agent CLI
 * (RFC-073). Drops gateway tokens, credential-looking names, and database/service
 * connection strings while keeping what the agent CLI genuinely needs.
 */

const SENSITIVE_ENV_NAME =
  /(TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|_KEY|APIKEY|CREDENTIALS?|AUTH)/i;

const SENSITIVE_ENV_EXACT = new Set([
  "DATABASE_URL",
  "SUPABASE_DB_URL",
  "POSTGRES_PRISMA_URL",
  "POSTGRES_URL_NON_POOLING",
]);

const SENSITIVE_ENV_URL =
  /^(DATABASE|DB|POSTGRES(QL)?|MYSQL|MONGO(DB)?|REDIS|AMQP|SUPABASE).*_(URL|URI|DSN)$/i;

/**
 * Variables an agent turn may need even though their names look sensitive:
 * Claude provider credentials (Anthropic, Bedrock, Vertex), ssh agent socket,
 * git identity, and Claude Code token limits.
 */
const DEFAULT_KEEP_ENV = new Set([
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_MAX_OUTPUT_TOKENS",
  "MAX_THINKING_TOKENS",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_SKIP_BEDROCK_AUTH",
  "CLAUDE_CODE_SKIP_VERTEX_AUTH",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "ANTHROPIC_VERTEX_PROJECT_ID",
  "CLOUD_ML_REGION",
  "SSH_AUTH_SOCK",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

export const GROK_PROVIDER_ENV: ReadonlySet<string> = new Set([
  "XAI_API_KEY",
]);

export const ANTIGRAVITY_PROVIDER_ENV: ReadonlySet<string> = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_GENAI_API_KEY",
  "GEMINI_OAUTH_TOKEN",
]);

export function isDispatchEnvName(key: string): boolean {
  return (
    key.startsWith("CLAUDE_DISPATCH_") ||
    key.startsWith("GROK_DISPATCH_") ||
    key === "CLAUDE_APPROVAL_SOCK"
  );
}

function isSensitiveEnvName(key: string, extraKeep?: ReadonlySet<string>): boolean {
  if (DEFAULT_KEEP_ENV.has(key) || extraKeep?.has(key) || key.startsWith("AWS_")) {
    return false;
  }
  return (
    SENSITIVE_ENV_NAME.test(key) ||
    SENSITIVE_ENV_EXACT.has(key) ||
    SENSITIVE_ENV_URL.test(key)
  );
}

export function scrubHostEnv(
  env: NodeJS.ProcessEnv,
  extraKeep?: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (isDispatchEnvName(key)) continue;
    if (isSensitiveEnvName(key, extraKeep)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Merge process.env + profileEnv (which may itself be a full copy of process.env
 * from profileProcessEnv()) and scrub the merged result. Only values the profile
 * explicitly added or changed survive the scrub. Gateway variables never do.
 */
export function mergeScrubbedChildEnv(
  profileEnv: NodeJS.ProcessEnv | undefined,
  extraKeep?: ReadonlySet<string>,
): NodeJS.ProcessEnv {
  const extra = profileEnv ?? {};
  const out = scrubHostEnv({ ...process.env, ...extra }, extraKeep);
  for (const [key, value] of Object.entries(extra)) {
    if (isDispatchEnvName(key)) {
      delete out[key];
      continue;
    }
    if (value !== undefined && process.env[key] !== value) {
      out[key] = value;
    }
  }
  return out;
}
