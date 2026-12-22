import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { randomUUID } from "node:crypto";
import { lookup as dnsLookupDefault } from "node:dns/promises";
import { isIP } from "node:net";
import type { ToolSpec } from "../protocol.js";
import type { FetchLike } from "../protocol.js";
import { isToolOnAllowlist } from "../../profiles.js";
import { assertOutboxPath, OUTBOX_DIR, resolveUnderCwd } from "./paths.js";

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export interface ToolContext {
  cwd: string;
  sessionId: string;
  fetchImpl: FetchLike;
  /** Optional injectable DNS lookup for deterministic SSRF tests. */
  dnsLookup?: DnsLookupFn;
  /** RFC-070. Network tools refuse when this is true. */
  sandbox?: boolean;
}

export interface BotTool {
  spec: ToolSpec;
  /** Auto-run; never parks an approval. */
  auto: boolean;
  /** Always park, even if autoApproveKinds includes this kind. */
  alwaysApprove: boolean;
  /** Maps onto PendingApproval.kind / autoApproveKinds. */
  kind: string;
  execute: (args: Record<string, unknown>, ctx: ToolContext) => Promise<string>;
}

const READ_CAP = 256 * 1024;
const FETCH_CAP = 512 * 1024;
const MAX_GREP_HITS = 80;
const MAX_LIST = 400;

export const V1_TOOL_NAMES = [
  "read_file",
  "grep",
  "list_dir",
  "web_fetch",
  "web_search",
  "write_file",
  "propose_outbound",
] as const;

export function allTools(): BotTool[] {
  return [readFileTool, grepTool, listDirTool, webFetchTool, webSearchTool, writeFileTool, outboundTool];
}

/**
 * Tools this profile may call. An empty allowlist is the full set.
 * Matching goes through the shared pre-flight helper, so `Read` selects
 * `read_file` and `Grep` selects `grep`. A non-empty list that names
 * nothing returns no tools: it must not fall open to `write_file`.
 */
export function toolsForAllowlist(names?: string[]): BotTool[] {
  const all = allTools();
  if (!names?.length) return all;
  return all.filter((t) => isToolOnAllowlist(names, t.spec.name));
}

const readFileTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "read",
  spec: {
    name: "read_file",
    description: "Read a UTF-8 text file under the project cwd. Returns a slice of the file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Path relative to the project cwd" },
        offset: { type: "integer", description: "1-based start line (optional)" },
        limit: { type: "integer", description: "Max lines to return (optional)" },
      },
      required: ["path"],
    },
  },
  async execute(args, ctx) {
    const path = requireString(args, "path");
    const abs = resolveUnderCwd(ctx.cwd, path);
    let raw: string;
    try {
      const buf = readFileSync(abs);
      if (buf.length > READ_CAP) {
        raw = buf.subarray(0, READ_CAP).toString("utf8") + `\n… truncated at ${READ_CAP} bytes`;
      } else {
        raw = buf.toString("utf8");
      }
    } catch (err) {
      throw new Error(`read_file failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    const lines = raw.split(/\n/);
    const offset = Math.max(1, Number(args.offset) || 1);
    const limit = Number(args.limit) > 0 ? Number(args.limit) : lines.length;
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    return slice.map((l, i) => `${offset + i}|${l}`).join("\n");
  },
};

const grepTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "search",
  spec: {
    name: "grep",
    description: "Search files under cwd for a regex (case-insensitive). Skips node_modules, .git, target, dist.",
    parameters: {
      type: "object",
      properties: {
        pattern: { type: "string" },
        path: { type: "string", description: "Subdirectory or file relative to cwd (default: .)" },
        glob: { type: "string", description: "Optional filename suffix filter, e.g. .md" },
      },
      required: ["pattern"],
    },
  },
  async execute(args, ctx) {
    const pattern = requireString(args, "pattern");
    let re: RegExp;
    try {
      re = new RegExp(pattern, "i");
    } catch {
      throw new Error(`Invalid regex: ${pattern}`);
    }
    const root = resolveUnderCwd(ctx.cwd, String(args.path ?? "."));
    const glob = typeof args.glob === "string" ? args.glob : "";
    const hits: string[] = [];
    walk(root, ctx.cwd, (file) => {
      if (hits.length >= MAX_GREP_HITS) return false;
      if (glob && !file.endsWith(glob) && extname(file) !== glob) return true;
      let text: string;
      try {
        const st = statSync(file);
        if (!st.isFile() || st.size > READ_CAP) return true;
        text = readFileSync(file, "utf8");
      } catch {
        return true;
      }
      const lines = text.split(/\n/);
      for (let i = 0; i < lines.length; i++) {
        if (re.test(lines[i]!)) {
          hits.push(`${relative(ctx.cwd, file)}:${i + 1}:${lines[i]!.slice(0, 240)}`);
          if (hits.length >= MAX_GREP_HITS) break;
        }
      }
      return hits.length < MAX_GREP_HITS;
    });
    return hits.length ? hits.join("\n") : "(no matches)";
  },
};

const listDirTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "read",
  spec: {
    name: "list_dir",
    description: "List files and directories under a cwd-relative path.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Directory relative to cwd (default: .)" },
        recursive: { type: "boolean" },
      },
    },
  },
  async execute(args, ctx) {
    const dir = resolveUnderCwd(ctx.cwd, String(args.path ?? "."));
    const recursive = Boolean(args.recursive);
    const entries: string[] = [];
    const walkDir = (d: string): void => {
      if (entries.length >= MAX_LIST) return;
      let names: string[];
      try {
        names = readdirSync(d);
      } catch (err) {
        throw new Error(`list_dir failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      for (const name of names) {
        if (SKIP_DIR.has(name)) continue;
        const full = join(d, name);
        let isDir = false;
        try {
          isDir = statSync(full).isDirectory();
        } catch {
          continue;
        }
        entries.push(`${relative(ctx.cwd, full)}${isDir ? "/" : ""}`);
        if (recursive && isDir) walkDir(full);
        if (entries.length >= MAX_LIST) break;
      }
    };
    walkDir(dir);
    return entries.join("\n") || "(empty)";
  },
};

const webFetchTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "fetch",
  spec: {
    name: "web_fetch",
    description:
      "Fetch a public http(s) URL and return text. No cookies, no login. Private/loopback addresses are rejected.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
      },
      required: ["url"],
    },
  },
  async execute(args, ctx) {
    if (ctx.sandbox === true) throw new Error("web_fetch is off for a sandboxed job");
    const url = requireString(args, "url");
    const res = await publicFetch(ctx.fetchImpl, url, 0, ctx.dnsLookup);
    const buf = Buffer.from(await res.arrayBuffer());
    const sliced = buf.length > FETCH_CAP ? buf.subarray(0, FETCH_CAP) : buf;
    const ctype = res.headers.get("content-type") ?? "";
    let body = sliced.toString("utf8");
    if (ctype.includes("html")) body = stripHtml(body);
    return `HTTP ${res.status} ${url}\n${body}`;
  },
};

const webSearchTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "search",
  spec: {
    name: "web_search",
    description:
      "Public web search. Uses Hacker News (Algolia) and Wikipedia. DuckDuckGo HTML is blocked from this host. Follow interesting hits with web_fetch. For X/Twitter, web_fetch a specific post URL — site:x.com search is not available here.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
      },
      required: ["query"],
    },
  },
  async execute(args, ctx) {
    if (ctx.sandbox === true) throw new Error("web_search is off for a sandboxed job");
    const query = requireString(args, "query");
    const sections: string[] = [];
    try {
      const hn = await searchHackerNews(ctx.fetchImpl, query, ctx.dnsLookup);
      if (hn) sections.push(hn);
    } catch (err) {
      sections.push(`HN search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      const wiki = await searchWikipedia(ctx.fetchImpl, query, ctx.dnsLookup);
      if (wiki) sections.push(wiki);
    } catch (err) {
      sections.push(`Wikipedia search failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!sections.length) {
      return [
        `No live search hits for ${JSON.stringify(query)}. HTML search engines challenge this host.`,
        "Do NOT conclude the market is empty. web_fetch specific URLs instead. Starting points:",
        ...SEARCH_FALLBACK_URLS.map((u) => `- ${u}`),
      ].join("\n");
    }
    return sections.join("\n\n");
  },
};

const SEARCH_FALLBACK_URLS = [
  "https://www.confluent.io/blog/schema-registry-kafka-stream-processing-yes-virginia-you-really-need-one/",
  "https://www.conduktor.io/blog/a-schema-is-not-a-contract/",
  "https://www.confluent.io/blog/data-contracts-kafka/",
  "https://developer.confluent.io/courses/governing-data-streams/data-contracts/",
];

const writeFileTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "edit",
  spec: {
    name: "write_file",
    description: `Write a UTF-8 file under ${OUTBOX_DIR}/ only. Auto-runs (sandboxed); review in the Bots outbox.`,
    parameters: {
      type: "object",
      properties: {
        path: {
          type: "string",
          description: `Relative path; must be inside ${OUTBOX_DIR}/`,
        },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  async execute(args, ctx) {
    const path = requireString(args, "path");
    const content = requireString(args, "content");
    const abs = assertOutboxPath(ctx.cwd, path);
    mkdirSync(join(abs, ".."), { recursive: true });
    writeFileSync(abs, content, "utf8");
    return `Wrote ${relative(ctx.cwd, abs)} (${Buffer.byteLength(content, "utf8")} bytes)`;
  },
};

export interface OutboundPayload {
  channel: string;
  to: string;
  subject?: string;
  body: string;
  reason: string;
}

const outboundTool: BotTool = {
  auto: true,
  alwaysApprove: false,
  kind: "outbound",
  spec: {
    name: "propose_outbound",
    description:
      "Write an email/X/LinkedIn draft to .bot-outbox/ for later review. NEVER sends. Does not pause the run.",
    parameters: {
      type: "object",
      properties: {
        channel: { type: "string", description: "email | x | linkedin" },
        to: { type: "string", description: "Recipient handle, URL, or email" },
        subject: { type: "string" },
        body: { type: "string" },
        reason: { type: "string", description: "Why this lead, in one or two sentences" },
      },
      required: ["channel", "to", "body", "reason"],
    },
  },
  async execute(args, ctx) {
    const payload = parseOutbound(args);
    const id = randomUUID().slice(0, 8);
    const day = new Date().toISOString().slice(0, 10);
    const rel = `${OUTBOX_DIR}/${day}-${id}.md`;
    const abs = assertOutboxPath(ctx.cwd, rel);
    mkdirSync(join(abs, ".."), { recursive: true });
    const md = renderOutboundMarkdown(payload, {
      status: "draft",
      sessionId: ctx.sessionId,
      approvedAt: new Date().toISOString(),
    });
    writeFileSync(abs, md, "utf8");
    return `Queued outbound draft at ${rel} (not sent — review in outbox)`;
  },
};

export function parseOutbound(args: Record<string, unknown>): OutboundPayload {
  return {
    channel: requireString(args, "channel"),
    to: requireString(args, "to"),
    subject: typeof args.subject === "string" ? args.subject : undefined,
    body: requireString(args, "body"),
    reason: requireString(args, "reason"),
  };
}

export function renderOutboundMarkdown(
  payload: OutboundPayload,
  meta: { status: string; sessionId: string; approvedAt: string },
): string {
  const header = [
    "---",
    `status: ${meta.status}`,
    `channel: ${payload.channel}`,
    `to: ${payload.to}`,
    payload.subject ? `subject: ${payload.subject}` : undefined,
    `reason: ${payload.reason}`,
    `sessionId: ${meta.sessionId}`,
    `approvedAt: ${meta.approvedAt}`,
    "sent: false",
    "---",
    "",
    payload.body.trim(),
    "",
  ]
    .filter((l) => l !== undefined)
    .join("\n");
  return header;
}

function requireString(args: Record<string, unknown>, key: string): string {
  const v = args[key];
  if (typeof v !== "string" || !v.trim()) throw new Error(`Missing string argument: ${key}`);
  return v;
}

const SKIP_DIR = new Set([
  "node_modules",
  ".git",
  "target",
  "dist",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
]);

function walk(root: string, cwd: string, visit: (file: string) => boolean): void {
  let st;
  try {
    st = statSync(root);
  } catch {
    return;
  }
  if (st.isFile()) {
    visit(root);
    return;
  }
  if (!st.isDirectory()) return;
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    if (SKIP_DIR.has(name)) continue;
    const full = join(root, name);
    let child;
    try {
      child = statSync(full);
    } catch {
      continue;
    }
    if (child.isDirectory()) walk(full, cwd, visit);
    else if (child.isFile()) {
      if (!visit(full)) return;
    }
  }
}

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
]);

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums as [number, number, number, number];
}

function parseSingleIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const v = Number.parseInt(part.slice(2), 16);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const v = Number.parseInt(part, 8);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  if (/^\d+$/.test(part)) {
    const v = Number.parseInt(part, 10);
    return Number.isSafeInteger(v) && v >= 0 ? v : null;
  }
  return null;
}

/**
 * Parse non-standard IPv4 encodings (decimal integer 2130706433, octal 0177.0.0.1,
 * hex 0x7f000001, shorthand 127.1 / 127.0.1) into canonical dotted-quad IPv4.
 */
export function parseNonStandardIpv4(host: string): string | null {
  const clean = host.replace(/\.$/, "");
  if (!clean) return null;
  const parts = clean.split(".");
  if (parts.length < 1 || parts.length > 4) return null;
  const parsed = parts.map(parseSingleIpv4Part);
  if (parsed.some((n) => n === null)) return null;
  const nums = parsed as number[];
  let val: number;
  if (nums.length === 1) {
    if (nums[0]! > 0xffffffff) return null;
    val = nums[0]!;
  } else if (nums.length === 2) {
    if (nums[0]! > 0xff || nums[1]! > 0xffffff) return null;
    val = ((nums[0]! << 24) >>> 0) + nums[1]!;
  } else if (nums.length === 3) {
    if (nums[0]! > 0xff || nums[1]! > 0xff || nums[2]! > 0xffff) return null;
    val = ((nums[0]! << 24) >>> 0) + (nums[1]! << 16) + nums[2]!;
  } else {
    if (nums.some((n) => n > 0xff)) return null;
    val = ((nums[0]! << 24) >>> 0) + (nums[1]! << 16) + (nums[2]! << 8) + nums[3]!;
  }
  return [
    (val >>> 24) & 0xff,
    (val >>> 16) & 0xff,
    (val >>> 8) & 0xff,
    val & 0xff,
  ].join(".");
}

function isPrivateIpv4Octets([a, b, c]: [number, number, number, number]): boolean {
  if (a === 0) return true; // unspecified / "this network"
  if (a === 10) return true; // RFC1918 private /8
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale /10
  if (a === 127) return true; // loopback /8
  if (a === 169 && b === 254) return true; // link-local & cloud metadata /16
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918 private /12
  if (a === 192 && b === 0 && c === 0) return true; // IETF protocol assignments /24
  if (a === 192 && b === 0 && c === 2) return true; // TEST-NET-1 /24
  if (a === 192 && b === 168) return true; // RFC1918 private /16
  if (a === 198 && (b === 18 || b === 19)) return true; // benchmark testing /15
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2 /24
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3 /24
  if (a >= 224) return true; // multicast /4 + reserved & broadcast /4
  return false;
}

function expandIpv6(raw: string): number[] | null {
  // Strip brackets and zone id (%eth0)
  const ip = raw.replace(/^\[|\]$/g, "").split("%")[0]!.toLowerCase();
  if (!ip.includes(":")) return null;
  // Handle trailing IPv4 dotted quad (e.g. ::ffff:127.0.0.1)
  let work = ip;
  const lastColon = work.lastIndexOf(":");
  const tail = work.slice(lastColon + 1);
  if (tail.includes(".")) {
    const octets = parseIpv4Octets(tail);
    if (!octets) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    work = work.slice(0, lastColon + 1) + hi + ":" + lo;
  }
  const halves = work.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 && left.length !== 8) return null;
  if (halves.length === 2 && left.length + right.length >= 8) return null;
  const fill = halves.length === 2 ? new Array<string>(8 - left.length - right.length).fill("0") : [];
  const full = [...left, ...fill, ...right];
  if (full.length !== 8) return null;
  const words: number[] = [];
  for (const w of full) {
    if (!/^[0-9a-f]{1,4}$/.test(w)) return null;
    words.push(Number.parseInt(w, 16));
  }
  return words;
}

/**
 * True when an IPv4 or IPv6 address is loopback, private, link-local,
 * metadata, CGNAT, ULA, multicast, unspecified, or IPv4-mapped to any of those.
 */
export function isPrivateOrReservedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0]!;
  const v4 = parseIpv4Octets(ip);
  if (v4) return isPrivateIpv4Octets(v4);
  const v6 = expandIpv6(ip);
  if (!v6) return true; // fail closed on unparseable IP
  const allZero = v6.every((w) => w === 0);
  if (allZero) return true; // ::/128
  const isLoopback = v6.slice(0, 7).every((w) => w === 0) && v6[7] === 1;
  if (isLoopback) return true; // ::1/128
  // IPv4-mapped ::ffff:0:0/96
  if (v6.slice(0, 5).every((w) => w === 0) && v6[5] === 0xffff) {
    return isPrivateIpv4Octets([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  // IPv4-compatible ::/96 (deprecated, still block private/loopback embedded IPv4)
  if (v6.slice(0, 6).every((w) => w === 0)) {
    return isPrivateIpv4Octets([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (v6[0] === 0x0064 && v6[1] === 0xff9b && v6.slice(2, 6).every((w) => w === 0)) {
    return isPrivateIpv4Octets([v6[6]! >> 8, v6[6]! & 0xff, v6[7]! >> 8, v6[7]! & 0xff]);
  }
  // 6to4 2002::/16 (embedded IPv4 in words 1..2)
  if (v6[0] === 0x2002) {
    return isPrivateIpv4Octets([v6[1]! >> 8, v6[1]! & 0xff, v6[2]! >> 8, v6[2]! & 0xff]);
  }
  if ((v6[0]! & 0xfe00) === 0xfc00) return true; // fc00::/7 (ULA)
  if ((v6[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((v6[0]! & 0xffc0) === 0xfec0) return true; // fec0::/10 (site-local)
  if ((v6[0]! & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true; // 2001:db8::/32 (documentation)
  return false;
}

const defaultDnsLookup: DnsLookupFn = async (hostname) =>
  dnsLookupDefault(hostname, { all: true, verbatim: true });

export async function assertPublicHttpUrl(
  raw: string,
  lookup: DnsLookupFn = defaultDnsLookup,
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http(s) URLs are allowed (got ${url.protocol})`);
  }
  const rawHost = url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "").toLowerCase();
  if (!rawHost) {
    throw new Error(`Invalid URL host: ${raw}`);
  }
  if (
    BLOCKED_HOSTNAMES.has(rawHost) ||
    rawHost.endsWith(".localhost") ||
    rawHost.endsWith(".local") ||
    rawHost.endsWith(".internal")
  ) {
    throw new Error(`Refusing private/loopback URL: ${url.hostname}`);
  }
  // Check literal IPv4 / IPv6 and non-standard numeric IPv4 encodings
  const nonStdV4 = parseNonStandardIpv4(rawHost);
  if (nonStdV4) {
    if (isPrivateOrReservedIp(nonStdV4)) {
      throw new Error(`Refusing private/loopback URL: ${url.hostname}`);
    }
    return url;
  }
  if (isIP(rawHost) !== 0 || rawHost.includes(":")) {
    if (isPrivateOrReservedIp(rawHost)) {
      throw new Error(`Refusing private/loopback URL: ${url.hostname}`);
    }
    return url;
  }
  // Resolve DNS and validate EVERY returned address (blocks DNS rebinding / private A/AAAA records)
  let records: Array<{ address: string; family: number }>;
  try {
    records = await lookup(rawHost);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`DNS lookup failed for ${url.hostname}: ${msg}`);
  }
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS lookup returned no addresses for ${url.hostname}`);
  }
  for (const rec of records) {
    if (!rec?.address || isPrivateOrReservedIp(rec.address)) {
      throw new Error(`Refusing private/loopback resolved IP for ${url.hostname}`);
    }
  }
  return url;
}

async function publicFetch(
  fetchImpl: FetchLike,
  raw: string,
  hops = 0,
  lookup: DnsLookupFn = defaultDnsLookup,
): Promise<Response> {
  if (hops > 5) throw new Error("Too many redirects");
  const url = await assertPublicHttpUrl(raw, lookup);
  const res = await fetchImpl(url.href, {
    method: "GET",
    redirect: "manual",
    headers: { "User-Agent": "ClankerSpanker-Bot/0.3 (public fetch; no cookies)" },
  });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get("location");
    if (!loc) throw new Error(`Redirect ${res.status} without Location`);
    return publicFetch(fetchImpl, new URL(loc, url).href, hops + 1, lookup);
  }
  return res;
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24_000);
}

async function searchHackerNews(fetchImpl: FetchLike, query: string, lookup?: DnsLookupFn): Promise<string | null> {
  const url =
    `https://hn.algolia.com/api/v1/search?tags=story&hitsPerPage=8&query=${encodeURIComponent(query)}`;
  const res = await publicFetch(fetchImpl, url, 0, lookup);
  const text = (await res.text()).slice(0, FETCH_CAP);
  let parsed: {
    hits?: Array<{
      title?: string;
      url?: string;
      author?: string;
      points?: number;
      objectID?: string;
      created_at?: string;
    }>;
  };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    return null;
  }
  const hits = (parsed.hits ?? []).filter((h) => h.title && (h.url || h.objectID));
  if (!hits.length) return null;
  const lines = hits.slice(0, 8).map((h, i) => {
    const href = h.url || `https://news.ycombinator.com/item?id=${h.objectID}`;
    const meta = [h.author && `by ${h.author}`, h.points != null && `${h.points} pts`, h.created_at?.slice(0, 10)]
      .filter(Boolean)
      .join(" · ");
    return `${i + 1}. ${h.title}\n   ${href}\n   ${meta}`;
  });
  return `Hacker News for ${JSON.stringify(query)}:\n${lines.join("\n")}`;
}

async function searchWikipedia(fetchImpl: FetchLike, query: string, lookup?: DnsLookupFn): Promise<string | null> {
  const url =
    `https://en.wikipedia.org/w/api.php?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(query)}`;
  const res = await publicFetch(fetchImpl, url, 0, lookup);
  const text = (await res.text()).slice(0, FETCH_CAP);
  let parsed: { query?: { search?: Array<{ title?: string; snippet?: string; pageid?: number }> } };
  try {
    parsed = JSON.parse(text) as typeof parsed;
  } catch {
    return null;
  }
  const hits = parsed.query?.search ?? [];
  if (!hits.length) return null;
  const lines = hits.slice(0, 5).map((h, i) => {
    const title = h.title || "Wikipedia";
    const href = `https://en.wikipedia.org/wiki/${encodeURIComponent(title.replace(/ /g, "_"))}`;
    const snip = stripHtml(h.snippet ?? "");
    return `${i + 1}. ${title}\n   ${href}\n   ${snip}`;
  });
  return `Wikipedia for ${JSON.stringify(query)}:\n${lines.join("\n")}`;
}
