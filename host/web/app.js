/**
 * ClankerSpanker browser control plane — talks to the same host API as the iOS app.
 * Token is stored in localStorage only (this browser).
 */

import {
  LOOPBACK_GATEWAY,
  LOOPBACK_SETUP,
  defaultGatewayURL,
  explainFetchFailure,
  gatewayTerminalURL,
  hostUpdateAvailable,
  loopbackFetchInit,
  normalizeHostURL,
  openWebSocket,
  productSiteKind,
  publicPageNotice,
  websocketOptions,
} from "./gateway-client.js";
import { DEMO_NOTICE, demoApi } from "./demo.js";
import { demoHref, demoRequested, landingView } from "./landing.js";
import { creditBadge } from "./credit-badge.js";
import {
  activeRecord,
  clearHostToken,
  hostSwitchDropsSessions,
  isAdminConsolePath,
  loadPairedHosts,
  persistPairedHosts,
  recordKey,
  upsertHost,
} from "./paired-hosts.js";
import {
  adminConsoleHtml,
  controlPlanePaths,
  creditRows,
  pairPaths,
  publicCatalog,
  publicPushStatus,
  usageLine,
} from "./admin-console.js";

const demoOn = demoRequested(location.search);
const onAdminPath = isAdminConsolePath(location.pathname);
const bootHosts = demoOn
  ? { hosts: [], activeHostId: "", changed: false }
  : loadPairedHosts(localStorage);
const bootActive = demoOn ? null : activeRecord(bootHosts.hosts, bootHosts.activeHostId);

const state = {
  tab: onAdminPath ? "admin" : "active",
  showArchived: false,
  sessions: [],
  archived: [],
  disk: [],
  claude: [],
  projects: [],
  profiles: [],
  profileId: null,
  detail: null,
  // The demo never reads the saved token, so it cannot send it anywhere.
  token: demoOn ? "" : bootActive?.token || "",
  // On the gateway, same origin is the host. On the public site, the gateway
  // is loopback on this computer until the operator saves another URL.
  baseURL:
    defaultGatewayURL({
      hostname: location.hostname,
      stored: demoOn ? "" : bootActive?.baseURL || "",
    }) || window.location.origin,
  // RFC-058 phase 3: every gateway this browser has saved, and which one is selected.
  hosts: bootHosts.hosts,
  activeHostId: bootHosts.activeHostId,
  adminFacts: null,
  refreshGen: 0,
  ws: null,
  connected: false,
  // Profiles admin (Profiles tab). Populated by GET /profiles?admin=1
  // when the browser is talking to the host over loopback.
  admin: false,
  adminProfiles: [],
  profileEditor: null,
  mcpCatalog: null,
  // RFC-067: read-only demo. Chosen with ?demo=1 only; api() then answers
  // from demo.js and nothing reaches the network.
  demo: demoOn,
};

if (!demoOn && bootActive && !bootActive.baseURL && state.baseURL) {
  state.hosts = state.hosts.map((h) =>
    recordKey(h) === state.activeHostId ? { ...h, baseURL: state.baseURL } : h,
  );
  bootHosts.changed = true;
}
if (!demoOn && bootHosts.changed) {
  try {
    persistPairedHosts(localStorage, { hosts: state.hosts, activeHostId: state.activeHostId });
  } catch {
    /* private mode */
  }
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

function banner(msg, isError = false) {
  const el = $("#banner");
  el.textContent = msg;
  // A demo action that would change something is a notice, not a failure.
  const demoNotice = state.demo && String(msg).startsWith(DEMO_NOTICE);
  el.classList.toggle("error", isError && !demoNotice);
  el.classList.remove("hidden");
  clearTimeout(banner._t);
  banner._t = setTimeout(() => el.classList.add("hidden"), isError && !demoNotice ? 10000 : demoNotice ? 8000 : 3500);
}

function authHeaders() {
  return {
    Authorization: `Bearer ${state.token}`,
    "Content-Type": "application/json",
  };
}

/**
 * RFC-049: after a token rotation the stored token is stale. When this UI is
 * served by the host itself, it can fetch the current token from
 * /connect.json (same-origin, host machine only — RFC-026). Once per failure.
 */
let tokenRefresh = null; // single-flight: parallel 401s share one fetch

function fetchFailure(err) {
  return new Error(
    explainFetchFailure({
      hostname: location.hostname,
      userAgent: navigator.userAgent,
      brave: Boolean(navigator.brave),
      baseURL: state.baseURL,
      errorMessage: err instanceof Error ? err.message : String(err || ""),
    }),
  );
}

async function refreshTokenFromHost(usedToken) {
  if (state.baseURL.replace(/\/$/, "") !== window.location.origin) return false;
  if (!tokenRefresh) {
    tokenRefresh = (async () => {
      try {
        const r = await fetch("/connect.json", { cache: "no-store", ...loopbackFetchInit(state.baseURL) });
        if (!r.ok) return null;
        const c = await r.json();
        if (c?.hostToken && c.hostToken !== state.token) {
          state.token = c.hostToken;
          rememberActive();
          commitHosts();
          connectWs();
        }
        return c?.hostToken ?? null;
      } catch {
        return null;
      } finally {
        setTimeout(() => { tokenRefresh = null; }, 0);
      }
    })();
  }
  const current = await tokenRefresh;
  return Boolean(current && current !== usedToken);
}

async function api(path, opts = {}, retried = false) {
  if (state.demo) return demoApi(path, opts);
  const url = new URL(path, state.baseURL.replace(/\/$/, "") + "/");
  const usedToken = state.token;
  let res;
  try {
    res = await fetch(url, {
      ...opts,
      ...loopbackFetchInit(url),
      headers: { ...authHeaders(), ...(opts.headers || {}) },
    });
  } catch (err) {
    throw fetchFailure(err);
  }
  if (res.status === 401 && !retried) {
    // A concurrent request may already have fetched the new token.
    if (state.token !== usedToken || (await refreshTokenFromHost(usedToken))) return api(path, opts, true);
    throw new Error(
      "The host rejected this browser's token (it may have been rotated). On the host machine, open /setup and use Open browser UI, or paste the new token in Settings.",
    );
  }
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = { error: text };
  }
  if (!res.ok) {
    throw new Error(body?.error || `HTTP ${res.status}`);
  }
  return body;
}

function setConn(ok) {
  state.connected = ok;
  const el = $("#conn");
  el.textContent = state.demo ? "demo" : ok ? "live" : "offline";
  el.classList.toggle("ok", ok && !state.demo);
  el.classList.toggle("warn", state.demo);
  el.classList.toggle("muted", !ok && !state.demo);
}

/** Empty state for a tab that needs a gateway (RFC-067). */
function notConnectedHtml(what) {
  return `<div class="list-empty">Connect your gateway to load ${escapeHtml(what)}.
    <div class="hero-actions centered">
      <button type="button" class="primary" data-try-demo>Try the demo</button>
      <button type="button" class="secondary" data-connect>Connect your gateway</button>
    </div></div>`;
}

function wireLandingButtons(root) {
  root.querySelectorAll("[data-try-demo]").forEach((el) => el.addEventListener("click", enterDemo));
  root.querySelectorAll("[data-connect]").forEach((el) =>
    el.addEventListener("click", () => {
      if (state.demo) {
        location.assign(demoHref(location, false));
        return;
      }
      if (!$("#s-url") || $("#view-settings").classList.contains("hidden")) renderSettings();
      $("#connect-card")?.scrollIntoView({ behavior: "smooth", block: "start" });
      $("#s-url")?.focus({ preventScroll: true });
    }),
  );
}

function enterDemo() {
  history.pushState(null, "", demoHref(location, true));
  state.demo = true;
  state.detail = null;
  state.tab = "active";
  syncTabs();
  showProductChrome();
  setConn(true);
  window.scrollTo(0, 0);
  refresh();
}

function showView(name) {
  ["list", "detail", "compose", "profiles", "settings", "admin"].forEach((v) => {
    $(`#view-${v}`)?.classList.toggle("hidden", v !== name);
  });
}

function statusClass(s) {
  return `status ${String(s || "").replace(/[^a-z_]/g, "")}`;
}

// ——— Renderers ———

function renderList() {
  const root = $("#view-list");
  if (!state.token && !state.demo) {
    showView("list");
    root.innerHTML = notConnectedHtml("sessions");
    wireLandingButtons(root);
    return;
  }

  if (state.tab === "compose") {
    showView("compose");
    renderCompose();
    return;
  }
  showView("list");

  if (state.tab === "active") {
    const all = state.showArchived ? state.archived : state.sessions;
    const rows = state.profileId
      ? all.filter((s) => s.profileId === state.profileId || (!s.profileId && state.profiles.find((p) => p.id === state.profileId && p.backend === (s.backend || "grok"))))
      : all;
    const title = state.showArchived ? "Archived" : "Active";
    if (!rows.length) {
      root.innerHTML = `<div class="list-empty">No ${title.toLowerCase()} chats.<br/><span style="font-size:13px">Compose a task or open Grok/Claude from disk.</span></div>`;
      return;
    }
    root.innerHTML = rows.map(sessionCard).join("");
    root.querySelectorAll("[data-open]").forEach((el) => {
      el.addEventListener("click", () => openSession(el.getAttribute("data-open")));
    });
    root.querySelectorAll("[data-archive]").forEach((el) => {
      el.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = el.getAttribute("data-archive");
        try {
          await api(`/sessions/${id}/archive`, { method: "POST", body: "{}" });
          banner("Archived");
          await refresh();
        } catch (err) {
          banner(err.message, true);
        }
      });
    });
    root.querySelectorAll("[data-unarchive]").forEach((el) => {
      el.addEventListener("click", async (e) => {
        e.stopPropagation();
        const id = el.getAttribute("data-unarchive");
        try {
          await api(`/sessions/${id}/unarchive`, { method: "POST", body: "{}" });
          banner("Restored to inbox");
          await refresh();
        } catch (err) {
          banner(err.message, true);
        }
      });
    });
    return;
  }

  if (state.tab === "grok") {
    root.innerHTML = state.disk.length
      ? state.disk.map((d) => diskCard(d, "grok")).join("")
      : `<div class="list-empty">No Grok sessions on disk.</div>`;
    wireDiskButtons(root);
    return;
  }

  if (state.tab === "claude") {
    root.innerHTML = state.claude.length
      ? state.claude.map((d) => diskCard(d, "claude")).join("")
      : `<div class="list-empty">No Claude sessions on disk.</div>`;
    wireDiskButtons(root);
  }
}

function sessionCard(s) {
  const archived = state.showArchived;
  return `
    <article class="card">
      <div class="row">
        <div data-open="${s.id}" style="cursor:pointer;flex:1;min-width:0">
          <h3>${escapeHtml(s.title || "Session")}</h3>
          <div class="meta">
            <span class="${statusClass(s.status)}">${escapeHtml(s.status)}</span>
            <span>${escapeHtml(s.model || "")}</span>
            <span title="${escapeHtml(s.cwd || "")}">${escapeHtml(projectLabel(s))}</span>
            ${s.grokHomeLabel ? `<span class="badge" title="Grok session stored in ${escapeHtml(s.grokHomeLabel)}; it resumes there.">${escapeHtml(s.grokHomeLabel)}</span>` : ""}
            ${creditBadge(s)}
          </div>
          <div class="preview">${escapeHtml(s.transcriptPreview || s.prompt || "")}</div>
        </div>
        <div class="row-actions">
          ${
            archived
              ? `<button type="button" class="secondary" data-unarchive="${s.id}" title="Unarchive">↩</button>`
              : `<button type="button" class="secondary" data-archive="${s.id}" title="Archive">📦</button>`
          }
        </div>
      </div>
    </article>`;
}

function diskCard(d, kind) {
  return `
    <article class="card">
      <div class="row">
        <div style="flex:1;min-width:0">
          <h3>${escapeHtml(d.title || d.id.slice(0, 8))}</h3>
          <div class="meta">
            <span>${kind === "claude" ? "Claude" : "Grok"}</span>
            <span>${escapeHtml(shortPath(d.cwd || ""))}</span>
          </div>
        </div>
        <div class="row-actions">
          ${
            kind === "claude"
              ? `<button type="button" class="primary" data-attach-claude="${d.id}" data-cwd="${escapeAttr(d.cwd || "")}" data-title="${escapeAttr(d.title || "")}" data-path="${escapeAttr(d.transcriptPath || "")}">Resume</button>
                 <button type="button" class="secondary" data-attach-claude-grok="${d.id}" data-cwd="${escapeAttr(d.cwd || "")}" data-title="${escapeAttr(d.title || "")}" data-path="${escapeAttr(d.transcriptPath || "")}">→ Grok</button>`
              : `<button type="button" class="primary" data-attach-grok="${d.id}" data-cwd="${escapeAttr(d.cwd || "")}" data-title="${escapeAttr(d.title || "")}">Open</button>`
          }
        </div>
      </div>
    </article>`;
}

function wireDiskButtons(root) {
  root.querySelectorAll("[data-attach-grok]").forEach((el) => {
    el.addEventListener("click", async () => {
      try {
        const detail = await api("/sessions/attach", {
          method: "POST",
          body: JSON.stringify({
            grokSessionId: el.getAttribute("data-attach-grok"),
            cwd: el.getAttribute("data-cwd"),
            title: el.getAttribute("data-title") || undefined,
          }),
        });
        banner("Attached Grok session");
        await refresh();
        openSession(detail.id);
      } catch (err) {
        banner(err.message, true);
      }
    });
  });
  root.querySelectorAll("[data-attach-claude]").forEach((el) => {
    el.addEventListener("click", async () => {
      try {
        const detail = await api("/sessions/attach-claude", {
          method: "POST",
          body: JSON.stringify({
            claudeSessionId: el.getAttribute("data-attach-claude"),
            cwd: el.getAttribute("data-cwd"),
            title: el.getAttribute("data-title") || undefined,
            mode: "resume-claude",
            transcriptPath: el.getAttribute("data-path") || undefined,
          }),
        });
        banner("Resumed Claude session");
        await refresh();
        openSession(detail.id);
      } catch (err) {
        banner(err.message, true);
      }
    });
  });
  root.querySelectorAll("[data-attach-claude-grok]").forEach((el) => {
    el.addEventListener("click", async () => {
      try {
        const detail = await api("/sessions/attach-claude", {
          method: "POST",
          body: JSON.stringify({
            claudeSessionId: el.getAttribute("data-attach-claude-grok"),
            cwd: el.getAttribute("data-cwd"),
            title: el.getAttribute("data-title") || undefined,
            mode: "continue-with-grok",
            transcriptPath: el.getAttribute("data-path") || undefined,
          }),
        });
        banner("Continued with Grok");
        await refresh();
        openSession(detail.id);
      } catch (err) {
        banner(err.message, true);
      }
    });
  });
}

async function openSession(id) {
  try {
    state.detail = await api(`/sessions/${id}`);
    renderDetail();
    showView("detail");
  } catch (err) {
    banner(err.message, true);
  }
}

function renderDetail() {
  const d = state.detail;
  if (!d) return;
  const root = $("#view-detail");
  const transcript = [...(d.transcript || [])].reverse();
  const pendingA = d.pendingApproval;
  const pendingQ = d.pendingQuestion;

  root.innerHTML = `
    <div class="row">
      <button type="button" class="secondary" id="back-list">← Back</button>
      <div class="row-actions">
        ${d.archived ? `<button type="button" class="secondary" id="btn-unarch">Unarchive</button>` : `<button type="button" class="secondary" id="btn-arch">Archive</button>`}
        <button type="button" class="danger" id="btn-cancel">Cancel</button>
      </div>
    </div>
    <div class="card">
      <h3>${escapeHtml(d.title)}</h3>
      <div class="meta">
        <span class="${statusClass(d.status)}">${escapeHtml(d.status)}</span>
        <span>${escapeHtml(d.model)}</span>
        <span>${escapeHtml(shortPath(d.cwd))}</span>
      </div>
      ${d.error ? `<p class="preview" style="color:var(--danger)">${escapeHtml(d.error)}</p>` : ""}
    </div>
    ${toolRowsHtml(d.toolCalls)}
    <div class="transcript">
      ${transcript.map((t) => `
        <div class="bubble ${t.role === "user" ? "user" : ""}">
          <div class="role">${escapeHtml(t.role)}</div>
          <div class="text">${escapeHtml(t.text || "")}</div>
        </div>`).join("")}
    </div>
    ${
      pendingA
        ? `<div class="approval">
            <strong>${escapeHtml(pendingA.title || "Approval needed")}</strong>
            <p class="preview">${escapeHtml(pendingA.kind || "")}</p>
            ${approvalPreviewHtml(pendingA.preview)}
            <div class="row-actions" style="margin-top:10px">
              <button type="button" class="primary" id="btn-approve">Approve</button>
              <button type="button" class="danger" id="btn-reject">Reject</button>
            </div>
          </div>`
        : ""
    }
    ${
      pendingQ
        ? `<div class="question">
            <strong>${escapeHtml(pendingQ.title || "Questions")}</strong>
            ${(pendingQ.questions || [])
              .map(
                (q, i) => `
              <label class="field">Q${i + 1}. ${escapeHtml(q.question)}</label>
              <select data-q="${i}">
                ${(q.options || []).map((o) => `<option value="${escapeAttr(o.label)}">${escapeHtml(o.label)}</option>`).join("")}
              </select>`,
              )
              .join("")}
            <button type="button" class="primary" id="btn-answer" style="margin-top:10px;width:100%">Submit answers</button>
          </div>`
        : ""
    }
    ${
      !pendingA && !pendingQ
        ? `<div class="followup">
            <input id="followup-input" placeholder="Message agent…" />
            <button type="button" class="primary" id="btn-send">Send</button>
          </div>`
        : ""
    }
  `;

  $("#back-list")?.addEventListener("click", () => {
    state.detail = null;
    showView("list");
    renderList();
  });
  $("#btn-arch")?.addEventListener("click", async () => {
    try {
      await api(`/sessions/${d.id}/archive`, { method: "POST", body: "{}" });
      banner("Archived");
      state.detail = null;
      await refresh();
      showView("list");
    } catch (e) {
      banner(e.message, true);
    }
  });
  $("#btn-unarch")?.addEventListener("click", async () => {
    try {
      state.detail = await api(`/sessions/${d.id}/unarchive`, { method: "POST", body: "{}" });
      banner("Unarchived");
      renderDetail();
      await refresh();
    } catch (e) {
      banner(e.message, true);
    }
  });
  $("#btn-cancel")?.addEventListener("click", async () => {
    try {
      state.detail = await api(`/sessions/${d.id}/cancel`, { method: "POST", body: "{}" });
      renderDetail();
      await refresh();
    } catch (e) {
      banner(e.message, true);
    }
  });
  $("#btn-approve")?.addEventListener("click", async () => {
    try {
      state.detail = await api(`/sessions/${d.id}/approve`, {
        method: "POST",
        body: JSON.stringify({ approvalId: pendingA.id }),
      });
      renderDetail();
      await refresh();
    } catch (e) {
      banner(e.message, true);
    }
  });
  $("#btn-reject")?.addEventListener("click", async () => {
    try {
      state.detail = await api(`/sessions/${d.id}/reject`, {
        method: "POST",
        body: JSON.stringify({ approvalId: pendingA.id }),
      });
      renderDetail();
      await refresh();
    } catch (e) {
      banner(e.message, true);
    }
  });
  $("#btn-answer")?.addEventListener("click", async () => {
    const answers = [...root.querySelectorAll("select[data-q]")].map((s) => s.value);
    try {
      state.detail = await api(`/sessions/${d.id}/answer-questions`, {
        method: "POST",
        body: JSON.stringify({ questionId: pendingQ.id, answers }),
      });
      renderDetail();
      await refresh();
    } catch (e) {
      banner(e.message, true);
    }
  });
  const send = async () => {
    const input = $("#followup-input");
    const text = input?.value?.trim();
    if (!text) return;
    try {
      state.detail = await api(`/sessions/${d.id}/prompt`, {
        method: "POST",
        body: JSON.stringify({ prompt: text }),
      });
      renderDetail();
      await refresh();
    } catch (e) {
      banner(e.message, true);
    }
  };
  $("#btn-send")?.addEventListener("click", send);
  $("#followup-input")?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      send();
    }
  });
}

// RFC-050: parity with the Swift composer — profile picker, Gemini warning,
// project setup on an empty host, remembered project, labeled options.
const LAST_PROJECT_KEY = "clankerspanker.lastProjectId";

async function renderCompose() {
  const root = $("#view-compose");
  const choices = state.profiles.filter((p) => !p.hidden);
  // Compose keeps its own profile choice so it doesn't filter the session list.
  if (!state.composeProfileId) state.composeProfileId = state.profileId || choices[0]?.id || null;
  const profile = state.profiles.find((p) => p.id === state.composeProfileId);
  const isBot = profile?.backend === "bot";
  const isGrok = !profile || profile.backend === "grok";
  const projects = state.projects.filter((p) => !p.archived);
  let last = null;
  try { last = localStorage.getItem(LAST_PROJECT_KEY); } catch { /* private mode */ }
  const opts = projects
    .map((p) => `<option value="${escapeAttr(p.id)}" ${p.id === last ? "selected" : ""}>${escapeHtml(p.name)} — ${escapeHtml(p.path)}</option>`)
    .join("");
  root.innerHTML = `
    <div class="card">
      <h3>Dispatch a task</h3>
      <label class="field" for="c-profile">Agent profile</label>
      <select id="c-profile">${choices
        .map((p) => `<option value="${escapeAttr(p.id)}" ${p.id === state.composeProfileId ? "selected" : ""}>${escapeHtml(p.name)} · ${escapeHtml(BACKEND_LABEL[p.backend] || p.backend)}</option>`)
        .join("")}</select>
      ${profile?.autoApprovesTools ? `<p class="warn">Runs edits and shell commands without asking. Set ANTIGRAVITY_REQUIRE_PERMISSIONS=1 on this profile to require approval.</p>` : ""}
      ${isBot ? `<p class="preview">Hunter bot — this becomes a normal session. Review the transcript and approve outbound drafts there. Nothing is sent.</p>` : ""}
      <label class="field" for="c-project">Project</label>
      ${
        projects.length
          ? `<select id="c-project">${opts}</select>
             <button type="button" class="link" id="c-add-project">+ Add project</button>`
          : `<p class="preview">No projects on this host yet. Agents need a real folder to work in (not /).</p>
             <div class="row-actions">
               <button type="button" class="primary" id="c-import">Import from this host…</button>
               <button type="button" id="c-add-project">New project…</button>
             </div>`
      }
      <div id="c-project-setup"></div>
      <label class="field" for="c-title">Title (optional)</label>
      <input id="c-title" placeholder="Short name" />
      <label class="field" for="c-prompt">Prompt</label>
      <textarea id="c-prompt" placeholder="What should the agent do?"></textarea>
      ${
        isGrok
          ? `<label class="check"><input type="checkbox" id="c-plan" /> Plan mode first (read-only until you approve)</label>
             <label class="check"><input type="checkbox" id="c-wt" /> Isolated git worktree</label>`
          : ""
      }
      <button type="button" class="primary" id="c-go" style="width:100%;margin-top:12px">Spank a clanker</button>
    </div>`;

  $("#c-profile")?.addEventListener("change", (e) => {
    state.composeProfileId = e.target.value;
    renderCompose();
  });
  $("#c-import")?.addEventListener("click", () => importProjectsUI());
  $("#c-add-project")?.addEventListener("click", () => newProjectUI());

  if (isBot) {
    try {
      const res = await api("/bots");
      const bot =
        (res.bots || []).find((b) => b.profileId === state.composeProfileId) || (res.bots || [])[0];
      if (bot) {
        const ta = $("#c-prompt");
        if (ta && !ta.value.trim()) ta.value = bot.job;
        const sel = $("#c-project");
        if (sel && [...sel.options].some((o) => o.value === bot.projectId)) sel.value = bot.projectId;
      }
    } catch {
      /* optional */
    }
  }
  $("#c-go")?.addEventListener("click", async () => {
    const prompt = $("#c-prompt").value.trim();
    if (!prompt) {
      banner("Write a prompt first", true);
      return;
    }
    const projectId = $("#c-project")?.value || undefined;
    if (!projectId) {
      banner("Pick or add a project first", true);
      return;
    }
    try {
      const detail = await api("/dispatch", {
        method: "POST",
        body: JSON.stringify({
          prompt,
          projectId,
          title: $("#c-title").value.trim() || undefined,
          planMode: $("#c-plan")?.checked ?? false,
          worktree: $("#c-wt")?.checked ?? false,
          subagents: true,
          profileId: state.composeProfileId || undefined,
        }),
      });
      try { localStorage.setItem(LAST_PROJECT_KEY, projectId); } catch { /* private mode */ }
      banner("Dispatched");
      state.tab = "active";
      syncTabs();
      await refresh();
      openSession(detail.id);
    } catch (e) {
      banner(e.message, true);
    }
  });
}

async function reloadProjects(selectId) {
  const res = await api("/projects").catch(() => ({ projects: [] }));
  state.projects = res.projects || [];
  if (selectId) {
    try { localStorage.setItem(LAST_PROJECT_KEY, selectId); } catch { /* private mode */ }
  }
  renderCompose();
}

/** Discover git repos on the host and pick which to add (RFC-036/050). */
async function importProjectsUI() {
  const box = $("#c-project-setup");
  box.innerHTML = `<p class="preview">Scanning…</p>`;
  let candidates = [];
  try {
    candidates = (await api("/projects/discover", { method: "POST", body: "{}" })).projects || [];
  } catch (e) {
    box.innerHTML = `<p class="warn">${escapeHtml(e.message)}</p>`;
    return;
  }
  if (!candidates.length) {
    box.innerHTML = `<p class="preview">This host didn't suggest any folders. Use New project… and type a path.</p>`;
    return;
  }
  box.innerHTML = `
    <div class="card inset">
      ${candidates
        .map((c, i) => `<label class="check"><input type="checkbox" id="imp-${i}" checked /> ${escapeHtml(c.name)} <span class="meta">${escapeHtml(c.path)}</span></label>`)
        .join("")}
      <button type="button" class="primary" id="imp-go">Import selected</button>
    </div>`;
  $("#imp-go").addEventListener("click", async () => {
    let first = null;
    for (const [i, c] of candidates.entries()) {
      if (!$(`#imp-${i}`).checked) continue;
      try {
        const r = await api("/projects", { method: "POST", body: JSON.stringify({ id: c.id, name: c.name, paths: c.paths || [c.path] }) });
        first = first || r.project?.id;
      } catch (e) {
        banner(e.message, true);
      }
    }
    await reloadProjects(first);
  });
}

/** Add one project by name + absolute path (RFC-050). */
function newProjectUI() {
  const box = $("#c-project-setup");
  box.innerHTML = `
    <div class="card inset">
      <label class="field" for="np-name">Name</label>
      <input id="np-name" placeholder="e.g. Bricklayer" />
      <label class="field" for="np-path">Folder on the host</label>
      <input id="np-path" placeholder="~/Projects/my-repo" />
      <button type="button" class="primary" id="np-go">Add project</button>
    </div>`;
  $("#np-go").addEventListener("click", async () => {
    const name = $("#np-name").value.trim();
    const path = $("#np-path").value.trim();
    if (!name || !path) {
      banner("Name and folder are both needed", true);
      return;
    }
    try {
      const r = await api("/projects", { method: "POST", body: JSON.stringify({ name, paths: [path] }) });
      if (r.warnings?.length) banner(r.warnings.join("; "));
      await reloadProjects(r.project?.id);
    } catch (e) {
      banner(e.message, true);
    }
  });
}

// ——— Profiles manager (loopback only) ———

const BACKEND_LABEL = {
  grok: "Grok (xAI ACP)",
  claude: "Claude Code",
  antigravity: "Gemini (Antigravity CLI)",
  bot: "Bot (autonomous)",
};
const BACKEND_OPTIONS = ["grok", "claude", "antigravity", "bot"];
const DEFAULT_COLOR_BY_BACKEND = {
  grok: "#73B8FF",
  claude: "#F97316",
  antigravity: "#34A853",
  bot: "#E879F9",
};

function renderProfiles() {
  showView("profiles");
  const root = $("#view-profiles");

  if (!state.token && !state.demo) {
    root.innerHTML = notConnectedHtml("profiles");
    wireLandingButtons(root);
    return;
  }
  if (!state.admin) {
    const localApp = `http://127.0.0.1:${window.location.port || 6996}/app/`;
    root.innerHTML = `
      <div class="card">
        <h3>Profiles manager</h3>
        ${
          state.demo
            ? `<p class="preview">A profile is one agent account: Grok, Claude Code, or Gemini, each with its own
          login, model, and MCP servers. You add and edit them on the machine running the gateway,
          so API keys never leave it. These are the demo's profiles:</p>`
            : `<p class="preview">You're connected from another device, so create/edit is locked
          (API keys must stay on the host). On the Mac running the gateway, open the
          <strong>Host</strong> toolbar panel or this page locally:</p>
        <p class="preview"><a href="${escapeAttr(localApp)}">${escapeHtml(localApp)}</a></p>
        <p class="preview">Read-only view of configured profiles:</p>`
        }
        <div class="profile-list">${(state.profiles || [])
          .map(
            (p) => `
          <div class="profile-row">
            <span class="profile-dot" style="background:${escapeAttr(p.color || "#73B8FF")}"></span>
            <div class="profile-meta">
              <div><strong>${escapeHtml(p.name)}</strong>
                <span class="pill muted">${escapeHtml(BACKEND_LABEL[p.backend] || p.backend)}</span>
                ${p.hasCredentials ? '<span class="pill ok">ready</span>' : '<span class="pill warn">no creds</span>'}
              </div>
              <div class="meta">${escapeHtml(p.id)}${p.model ? ` · ${escapeHtml(p.model)}` : ""}</div>
            </div>
          </div>`,
          )
          .join("")}</div>
      </div>`;
    return;
  }

  const rows = (state.adminProfiles || [])
    .map((p) => {
      const publ = (state.profiles || []).find((x) => x.id === p.id) || {};
      const badges = [
        `<span class="pill muted">${escapeHtml(BACKEND_LABEL[p.backend] || p.backend)}</span>`,
        publ.hasCredentials
          ? '<span class="pill ok">ready</span>'
          : '<span class="pill warn">no creds</span>',
      ];
      const configDir =
        p.backend === "claude"
          ? p.claudeConfigDir
          : p.backend === "antigravity"
            ? p.antigravityConfigDir
            : p.grokHome;
      const envCount = p.env ? Object.keys(p.env).filter((k) => k.trim()).length : 0;
      const canLogin = p.backend === "claude";
      const mcpNames = (p.mcpServers || []).map((s) => s && s.name).filter(Boolean);
      const assigned = (state.mcpCatalog?.assignments?.[p.id] || []).length;
      return `
        <div class="profile-row">
          <span class="profile-dot" style="background:${escapeAttr(p.color || "#73B8FF")}"></span>
          <div class="profile-meta">
            <div><strong>${escapeHtml(p.name)}</strong> ${badges.join(" ")}</div>
            <div class="meta">
              <span>${escapeHtml(p.id)}</span>
              ${p.model ? `<span>model: ${escapeHtml(p.model)}</span>` : ""}
              ${configDir ? `<span>dir: ${escapeHtml(shortPath(configDir))}</span>` : ""}
              ${envCount ? `<span>env: ${envCount}</span>` : ""}
              ${mcpNames.length ? `<span>mcp: ${escapeHtml(mcpNames.join(", "))}</span>` : '<span>mcp: none</span>'}
            </div>
          </div>
          <div class="row-actions">
            ${canLogin ? `<button type="button" class="secondary" data-login="${escapeAttr(p.id)}">Login</button>` : ""}
            ${assigned ? `<button type="button" class="secondary" data-apply-catalog="${escapeAttr(p.id)}">Apply catalog</button>` : ""}
            <button type="button" class="secondary" data-edit="${escapeAttr(p.id)}">Edit</button>
            <button type="button" class="danger" data-delete="${escapeAttr(p.id)}">Delete</button>
          </div>
        </div>`;
    })
    .join("");

  root.innerHTML = `
    <div class="card">
      <div class="row">
        <div>
          <h3>Profiles</h3>
          <p class="preview">Local admin — creds and config paths edit through this pane and get written to <code>~/.grok-dispatch/config.json</code>. Restart the host to pick up new profiles.</p>
        </div>
        <div class="row-actions">
          <button type="button" class="primary" id="btn-new-profile">Add profile</button>
        </div>
      </div>
      <div class="profile-list">${rows || '<p class="preview">No profiles yet.</p>'}</div>
    </div>
    <div id="profile-editor"></div>`;

  root.querySelectorAll("[data-edit]").forEach((btn) =>
    btn.addEventListener("click", () => openProfileEditor(btn.getAttribute("data-edit"))),
  );
  root.querySelectorAll("[data-delete]").forEach((btn) =>
    btn.addEventListener("click", () => deleteProfile(btn.getAttribute("data-delete"))),
  );
  root.querySelectorAll("[data-login]").forEach((btn) =>
    btn.addEventListener("click", () => loginProfile(btn.getAttribute("data-login"))),
  );
  root.querySelectorAll("[data-apply-catalog]").forEach((btn) =>
    btn.addEventListener("click", () => applyCatalogToProfile(btn.getAttribute("data-apply-catalog"))),
  );
  $("#btn-new-profile")?.addEventListener("click", () => openProfileEditor(null));

  if (state.profileEditor) openProfileEditor(state.profileEditor.id, state.profileEditor.draft);
}

function openProfileEditor(id, draftOverride) {
  const isNew = !id;
  const source = isNew
    ? {
        id: "",
        name: "",
        backend: "grok",
        color: DEFAULT_COLOR_BY_BACKEND.grok,
        model: "",
        systemPrompt: "",
        claudeConfigDir: "",
        antigravityConfigDir: "",
        grokHome: "",
        env: {},
      }
    : (state.adminProfiles || []).find((p) => p.id === id);
  if (!isNew && !source) return;
  const draft = draftOverride || {
    id: source.id || "",
    name: source.name || "",
    backend: source.backend || "grok",
    color: source.color || DEFAULT_COLOR_BY_BACKEND[source.backend] || "#73B8FF",
    model: source.model || "",
    systemPrompt: source.systemPrompt || "",
    claudeConfigDir: source.claudeConfigDir || "",
    antigravityConfigDir: source.antigravityConfigDir || "",
    grokHome: source.grokHome || "",
    envText: envToText(source.env || {}),
    mcpText: mcpToText(source.mcpServers),
  };
  state.profileEditor = { id: id || null, draft };

  const dir =
    draft.backend === "claude"
      ? { label: "Claude config dir", key: "claudeConfigDir", hint: "Sets CLAUDE_CONFIG_DIR for this profile so a second Claude account uses its own OAuth store. Leave blank for the default ~/.claude." }
      : draft.backend === "antigravity"
        ? { label: "Antigravity config dir", key: "antigravityConfigDir", hint: "Reserved for multi-account isolation once the agy CLI supports it — today it still uses the global ~/.gemini keyring." }
        : draft.backend === "grok" || draft.backend === "bot"
          ? { label: "Grok home", key: "grokHome", hint: "Leave blank to use an isolated GROK_HOME under ~/.grok-dispatch/grok-homes (shares this Mac's Grok login, does not inherit Claude's Vercel plugin MCP). Set a path only for a second Grok account." }
          : null;

  const envHint =
    draft.backend === "claude"
      ? "ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN (leave blank to use interactive Claude login)."
      : draft.backend === "antigravity"
        ? "GEMINI_API_KEY / GOOGLE_API_KEY / GOOGLE_GENAI_API_KEY (or leave blank and run `agy` on the host to sign in)."
        : draft.backend === "bot"
          ? "One of XAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, or OPENAI_API_KEY + OPENAI_BASE_URL."
          : "XAI_API_KEY (or leave blank to use the local `grok` CLI login at ~/.grok/auth.json).";

  const host = $("#profile-editor");
  host.innerHTML = `
    <div class="card">
      <h3>${isNew ? "New profile" : `Edit ${escapeHtml(source.name)}`}</h3>
      <label class="field">Name</label>
      <input id="pe-name" value="${escapeAttr(draft.name)}" placeholder="e.g. Work Claude" />
      ${isNew
        ? `<label class="field">Id (slug — leave blank to derive from name)</label>
           <input id="pe-id" value="${escapeAttr(draft.id)}" placeholder="auto" />`
        : ""}
      <label class="field">Backend</label>
      <select id="pe-backend">${BACKEND_OPTIONS.map(
        (b) => `<option value="${b}" ${b === draft.backend ? "selected" : ""}>${escapeHtml(BACKEND_LABEL[b])}</option>`,
      ).join("")}</select>
      <label class="field">Color (hex or name)</label>
      <input id="pe-color" value="${escapeAttr(draft.color)}" />
      <label class="field">Model (leave blank for CLI default)</label>
      <input id="pe-model" value="${escapeAttr(draft.model)}" placeholder="e.g. claude, grok-4, gemini-3.5-flash-medium" />
      ${dir
        ? `<label class="field">${escapeHtml(dir.label)}</label>
           <input id="pe-configdir" value="${escapeAttr(draft[dir.key])}" placeholder="~/.claude-work" />
           <p class="preview">${escapeHtml(dir.hint)}</p>`
        : ""}
      <label class="field">Environment (KEY=VALUE per line, secrets stay on this machine)</label>
      <textarea id="pe-env" rows="4" spellcheck="false" placeholder="ANTHROPIC_API_KEY=sk-...">${escapeHtml(draft.envText)}</textarea>
      <p class="preview">${escapeHtml(envHint)}</p>
      <label class="field">System prompt (Claude persona — appended)</label>
      <textarea id="pe-sysprompt" rows="3">${escapeHtml(draft.systemPrompt)}</textarea>
      ${catalogChipBlock(draft)}
      <label class="field">MCP servers (JSON array — billed to this profile)</label>
      <textarea id="pe-mcp" rows="6" spellcheck="false" placeholder='[{"name":"databricks","command":"npx","args":["-y","databricks-mcp"]}]'>${escapeHtml(draft.mcpText || "")}</textarea>
      <p class="preview">stdio: command/args/env. HTTP: url/headers/transport. Use \${VAR} from Environment above. Secrets stay on this machine. HTTP servers can Sign in with MCP OAuth after you save the profile.</p>
      ${mcpOAuthBlock(isNew ? null : source)}
      <div class="row-actions" style="margin-top:12px;justify-content:flex-end">
        <button type="button" class="secondary" id="pe-cancel">Cancel</button>
        <button type="button" class="primary" id="pe-save">${isNew ? "Create profile" : "Save changes"}</button>
      </div>
    </div>`;

  const readDraft = () => ({
    id: isNew ? ($("#pe-id")?.value.trim() || "") : source.id,
    name: $("#pe-name").value.trim(),
    backend: $("#pe-backend").value,
    color: $("#pe-color").value.trim(),
    model: $("#pe-model").value.trim(),
    systemPrompt: $("#pe-sysprompt").value.trim(),
    mcpText: $("#pe-mcp")?.value ?? "",
    claudeConfigDir: dir?.key === "claudeConfigDir" ? $("#pe-configdir")?.value.trim() : (draft.claudeConfigDir || source.claudeConfigDir || ""),
    antigravityConfigDir: dir?.key === "antigravityConfigDir" ? $("#pe-configdir")?.value.trim() : (draft.antigravityConfigDir || source.antigravityConfigDir || ""),
    grokHome: dir?.key === "grokHome" ? $("#pe-configdir")?.value.trim() : (draft.grokHome || source.grokHome || ""),
    envText: $("#pe-env").value,
  });

  $("#pe-backend").addEventListener("change", () => {
    const next = readDraft();
    // Snap color to default if user hasn't customized off the previous backend default
    const prevDefault = DEFAULT_COLOR_BY_BACKEND[draft.backend];
    if (!next.color || next.color.toLowerCase() === prevDefault?.toLowerCase()) {
      next.color = DEFAULT_COLOR_BY_BACKEND[next.backend] || next.color;
    }
    openProfileEditor(id, next);
  });
  $("#pe-cancel").addEventListener("click", () => {
    state.profileEditor = null;
    renderProfiles();
  });
  host.querySelectorAll("[data-mcp-oauth]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.getAttribute("data-mcp-oauth");
      const action = btn.getAttribute("data-mcp-action");
      if (!name || isNew) return;
      if (action === "logout") logoutMcpOAuth(source.id, name);
      else startMcpOAuth(source.id, name);
    });
  });
  host.querySelectorAll("[data-mcp-chip]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = readDraft();
      try {
        next.mcpText = mcpToText(toggleCatalogServer(parseMcpText(next.mcpText), btn.getAttribute("data-mcp-chip")));
      } catch (err) {
        banner(err instanceof Error ? err.message : String(err), true);
        return;
      }
      openProfileEditor(id, next);
    });
  });
  $("#pe-mcp-apply")?.addEventListener("click", () => {
    const next = readDraft();
    if (!isNew && id) {
      applyCatalogToProfile(id, next);
      return;
    }
    try {
      const profileId = id || next.id || slugHint(next.name);
      next.mcpText = mcpToText(mergeCatalogDefaults(profileId, parseMcpText(next.mcpText)));
      openProfileEditor(id, next);
      banner("Catalog defaults filled in JSON — Save, then Sign in HTTP rows");
    } catch (err) {
      banner(err instanceof Error ? err.message : String(err), true);
    }
  });
  $("#pe-save").addEventListener("click", async () => {
    const d = readDraft();
    if (!d.name) {
      banner("Name is required", true);
      return;
    }
    const env = envFromText(d.envText);
    let mcpServers;
    try {
      mcpServers = parseMcpText(d.mcpText);
    } catch (err) {
      banner(err instanceof Error ? err.message : String(err), true);
      return;
    }
    const payload = {
      name: d.name,
      backend: d.backend,
      color: d.color || DEFAULT_COLOR_BY_BACKEND[d.backend],
      model: d.model || null,
      systemPrompt: d.systemPrompt || null,
      claudeConfigDir: d.claudeConfigDir || null,
      antigravityConfigDir: d.antigravityConfigDir || null,
      grokHome: d.grokHome || null,
      env,
      mcpServers,
    };
    try {
      if (isNew) {
        if (d.id) payload.id = d.id;
        await api("/profiles", { method: "POST", body: JSON.stringify(payload) });
        banner("Profile created — it is live now. Refresh the Mac app if chips don't appear.");
      } else {
        await api(`/profiles/${encodeURIComponent(source.id)}`, {
          method: "PATCH",
          body: JSON.stringify(payload),
        });
        banner("Profile saved");
      }
      state.profileEditor = null;
      await refresh();
      renderProfiles();
    } catch (e) {
      banner(e.message, true);
    }
  });
}

async function deleteProfile(id) {
  if (!id) return;
  if (!confirm(`Delete profile "${id}"? Config file is updated immediately; running sessions using this profile are refused.`)) return;
  try {
    await api(`/profiles/${encodeURIComponent(id)}`, { method: "DELETE" });
    banner("Profile deleted");
    if (state.profileEditor?.id === id) state.profileEditor = null;
    await refresh();
    renderProfiles();
  } catch (e) {
    banner(e.message, true);
  }
}

async function loginProfile(id) {
  if (!id) return;
  try {
    const r = await api(`/profiles/${encodeURIComponent(id)}/login`, {
      method: "POST",
      body: "{}",
    });
    banner(r?.message || "Login started — check the host terminal / browser");
  } catch (e) {
    banner(e.message, true);
  }
}

function envToText(env) {
  return Object.entries(env || {})
    .filter(([k]) => k && k.trim())
    .map(([k, v]) => `${k}=${v ?? ""}`)
    .join("\n");
}

function headerHasAuthorization(headers) {
  if (!headers || typeof headers !== "object") return false;
  return Object.keys(headers).some(
    (k) => k.toLowerCase() === "authorization" && String(headers[k] || "").trim(),
  );
}

function mcpOAuthBlock(source) {
  if (!source?.id) {
    return `<p class="preview">Save this profile first, then Sign in to HTTP MCP servers.</p>`;
  }
  const servers = (source.mcpServers || []).filter((s) => s && s.url);
  if (!servers.length) return "";
  const status = source.mcpOAuth || {};
  const rows = servers
    .map((s) => {
      if (headerHasAuthorization(s.headers)) {
        return `<div class="mcp-oauth-row">
        <span class="name">${escapeHtml(s.name)}</span>
        <span class="meta">token from Environment — no Sign in</span>
      </div>`;
      }
      const st = status[s.name] || {};
      const connected = st.connected === true;
      const label = connected
        ? st.expiresAt
          ? `signed in · expires ${escapeHtml(String(st.expiresAt).slice(0, 16).replace("T", " "))}`
          : "signed in"
        : st.expired
          ? "expired"
          : "not signed in";
      const action = connected ? "logout" : "start";
      const btn = connected ? "Sign out" : "Sign in";
      return `<div class="mcp-oauth-row">
        <span class="name">${escapeHtml(s.name)}</span>
        <span class="meta">${escapeHtml(label)}</span>
        <button type="button" class="secondary" data-mcp-oauth="${escapeAttr(s.name)}" data-mcp-action="${action}">${btn}</button>
      </div>`;
    })
    .join("");
  return `<div class="mcp-oauth-list">${rows}</div>`;
}

async function startMcpOAuth(profileId, serverName) {
  if (!profileId || !serverName) return;
  const src = (state.adminProfiles || []).find((p) => p.id === profileId);
  const server = (src?.mcpServers || []).find((s) => s && s.name === serverName);
  if (headerHasAuthorization(server?.headers)) {
    banner(`${serverName} already uses a token from Environment — no Sign in`, true);
    return;
  }
  // Open the tab in the click gesture. Discovery/DCR can take seconds, and
  // window.open after await is treated as a popup and silently blocked.
  const popup = window.open("about:blank", `mcp-oauth-${profileId}-${serverName}`);
  try {
    const r = await api(
      `/profiles/${encodeURIComponent(profileId)}/mcp/${encodeURIComponent(serverName)}/oauth/start`,
      { method: "POST", body: "{}" },
    );
    if (r?.authorizeUrl) {
      if (popup && !popup.closed) {
        popup.location.replace(r.authorizeUrl);
      } else {
        banner(`Popup blocked — click Open ${serverName} sign-in`, true);
      }
      const row = document.querySelector(`[data-mcp-oauth="${CSS.escape(serverName)}"]`)?.closest(".mcp-oauth-row");
      if (row && !row.querySelector("[data-mcp-open]")) {
        const a = document.createElement("a");
        a.className = "secondary";
        a.href = r.authorizeUrl;
        a.target = "_blank";
        a.rel = "noopener";
        a.setAttribute("data-mcp-open", serverName);
        a.textContent = "Open sign-in";
        a.style.cssText = "display:inline-block;padding:8px 12px;border-radius:8px;text-decoration:none";
        row.appendChild(a);
      }
      banner(`Complete ${serverName} sign-in in the browser tab`);
      pollMcpOAuth(profileId, serverName);
    } else {
      popup?.close();
    }
  } catch (e) {
    try {
      popup?.close();
    } catch {
      /* */
    }
    banner(e.message, true);
  }
}

async function logoutMcpOAuth(profileId, serverName) {
  if (!profileId || !serverName) return;
  try {
    await api(
      `/profiles/${encodeURIComponent(profileId)}/mcp/${encodeURIComponent(serverName)}/oauth/logout`,
      { method: "POST", body: "{}" },
    );
    banner(`Signed out of ${serverName}`);
    const draft = state.profileEditor?.draft;
    await refresh();
    if (state.profileEditor?.id === profileId) openProfileEditor(profileId, draft);
  } catch (e) {
    banner(e.message, true);
  }
}

async function pollMcpOAuth(profileId, serverName) {
  for (let i = 0; i < 45; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    try {
      await refresh();
    } catch {
      continue;
    }
    const p = (state.adminProfiles || []).find((x) => x.id === profileId);
    if (p?.mcpOAuth?.[serverName]?.connected) {
      banner(`Signed in to ${serverName}`);
      if (state.profileEditor?.id === profileId) {
        openProfileEditor(profileId, state.profileEditor.draft);
      } else {
        renderProfiles();
      }
      return;
    }
  }
}

function mcpToText(servers) {
  if (!Array.isArray(servers) || !servers.length) return "";
  try {
    return JSON.stringify(servers, null, 2);
  } catch {
    return "";
  }
}

function parseMcpText(text) {
  const t = String(text || "").trim();
  if (!t) return [];
  let v;
  try {
    v = JSON.parse(t);
  } catch {
    throw new Error("MCP servers must be valid JSON");
  }
  if (!Array.isArray(v)) throw new Error("MCP servers must be a JSON array");
  return v;
}

function slugHint(name) {
  return String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function catalogServerPayload(id) {
  const s = (state.mcpCatalog?.servers || []).find((x) => x.id === id);
  if (!s) return null;
  const entry = { name: s.id, transport: s.transport || (s.url ? "http" : "stdio") };
  if (s.url) entry.url = s.url;
  if (s.command) entry.command = s.command;
  if (Array.isArray(s.args) && s.args.length) entry.args = s.args;
  if (s.env && typeof s.env === "object") entry.env = s.env;
  if (s.headers && typeof s.headers === "object") entry.headers = s.headers;
  if (s.id === "github" && !headerHasAuthorization(entry.headers)) {
    entry.headers = { ...(entry.headers || {}), Authorization: "Bearer ${GITHUB_TOKEN}" };
  }
  return entry;
}

function toggleCatalogServer(servers, id) {
  const name = String(id || "").trim();
  if (!name) return servers;
  const list = Array.isArray(servers) ? [...servers] : [];
  const idx = list.findIndex((s) => s && s.name === name);
  if (idx >= 0) {
    list.splice(idx, 1);
    return list;
  }
  const entry = catalogServerPayload(name);
  if (!entry) throw new Error(`Unknown catalog server "${name}"`);
  list.push(entry);
  return list;
}

function mergeCatalogDefaults(profileId, existing) {
  const ids = state.mcpCatalog?.assignments?.[profileId] || [];
  const list = Array.isArray(existing) ? [...existing] : [];
  const have = new Set(list.map((s) => s && s.name).filter(Boolean));
  for (const id of ids) {
    if (have.has(id)) continue;
    const entry = catalogServerPayload(id);
    if (entry) {
      list.push(entry);
      have.add(id);
    }
  }
  return list;
}

function catalogChipBlock(draft) {
  const servers = state.mcpCatalog?.servers || [];
  if (!servers.length) return "";
  let current = new Set();
  try {
    parseMcpText(draft.mcpText).forEach((s) => {
      if (s?.name) current.add(s.name);
    });
  } catch {
    current = new Set();
  }
  const assigned = new Set(state.mcpCatalog?.assignments?.[draft.id] || []);
  const chips = servers
    .map((s) => {
      const on = current.has(s.id);
      const def = assigned.has(s.id);
      const cls = ["mcp-chip", on ? "on" : "", def ? "default" : "", s.optional ? "optional" : ""]
        .filter(Boolean)
        .join(" ");
      const title = [s.vendor, s.auth, s.notes].filter(Boolean).join(" — ");
      return `<button type="button" class="${cls}" data-mcp-chip="${escapeAttr(s.id)}" title="${escapeAttr(title)}">${on ? "✓" : "+"} ${escapeHtml(s.id)}</button>`;
    })
    .join("");
  return `<label class="field">Catalog</label>
    <div class="mcp-chips">${chips}</div>
    <div class="row-actions" style="margin:8px 0 4px">
      <button type="button" class="secondary" id="pe-mcp-apply">Apply catalog defaults</button>
    </div>
    <p class="preview">Highlighted chips are this profile’s payer defaults. Click to add/remove in the JSON. Apply catalog defaults POSTs the merge (existing same-name rows stay) then reloads; new profiles fill JSON until you save. HTTP rows Sign in after save.</p>`;
}

async function applyCatalogToProfile(id, draftOverride) {
  if (!id) return;
  try {
    const r = await api(`/profiles/${encodeURIComponent(id)}/mcp/apply-catalog`, {
      method: "POST",
      body: "{}",
    });
    banner("Catalog defaults merged — Sign in HTTP rows");
    await refresh();
    if (state.profileEditor?.id === id || draftOverride) {
      const src = (state.adminProfiles || []).find((p) => p.id === id);
      const draft = draftOverride
        ? { ...draftOverride, mcpText: mcpToText(r.mcpServers || src?.mcpServers) }
        : undefined;
      openProfileEditor(id, draft);
    } else {
      renderProfiles();
    }
  } catch (e) {
    banner(e.message, true);
  }
}

function envFromText(text) {
  const out = {};
  String(text || "")
    .split(/\r?\n/)
    .forEach((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) return;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) return;
      const k = trimmed.slice(0, eq).trim();
      const v = trimmed.slice(eq + 1);
      if (k) out[k] = v;
    });
  return out;
}

/** What the product is, for a visitor with no host configured (RFC-067). */
function explainerHtml() {
  return `
    <section class="card hero" aria-labelledby="hero-title">
      <h1 id="hero-title">Drive your coding agents from anywhere. They stay on your machine.</h1>
      <p class="lede">ClankerSpanker runs Grok Build and Claude Code agents on your own computer and lets you
        dispatch, watch, and steer them from your phone, your laptop, or this page.</p>
      <ul class="points">
        <li><strong>Dispatch and watch.</strong> Start a task in any project folder and follow the transcript and tool output live.</li>
        <li><strong>Approve what runs.</strong> Edits and shell commands wait for your Approve, with the diff or command in front of you.</li>
        <li><strong>Local-first.</strong> A small gateway runs on your machine. This page talks straight to it. Your prompts, code, transcripts, and token never pass through our servers.</li>
      </ul>
      <div class="hero-actions">
        <button type="button" class="primary" data-try-demo>Try the demo</button>
        <button type="button" class="secondary" data-connect>Connect your gateway</button>
      </div>
      <h2>Two ways to connect</h2>
      <ol class="ways">
        <li><strong>On the same computer</strong> (Chrome): Host URL <code>${escapeHtml(LOOPBACK_GATEWAY)}</code>.</li>
        <li><strong>From any device on your tailnet</strong> (any browser): run <code>tailscale serve</code> on the gateway machine and use the <code>https://&lt;machine&gt;.&lt;tailnet&gt;.ts.net</code> address it prints.</li>
      </ol>
      <p class="meta">No gateway yet? <a href="/download/">Download</a> has the install steps. <a href="/docs/">Docs</a> has the threat model.</p>
    </section>`;
}

function connectionHint() {
  if (productSiteKind(location.hostname)) {
    return `Host URL is <code>${escapeHtml(LOOPBACK_GATEWAY)}</code> for a gateway on this computer (Chrome), or the <code>https://&lt;machine&gt;.&lt;tailnet&gt;.ts.net</code> address <code>tailscale serve</code> prints for one on your tailnet (any browser, see <a href="/download/">Download</a>). Paste the host token from <code>${escapeHtml(LOOPBACK_SETUP)}</code> on the gateway machine. The token is not fetched from this website.`;
  }
  return "When this UI is served by the host, Host URL can stay as this origin. Paste the host token from <code>/setup</code>.";
}

/** `/host/update` answers only native apps and the gateway's own page (RFC-059). */
function canUpdateHost() {
  if (state.demo) return false;
  return hostUpdateAvailable({
    pageOrigin: location.origin,
    baseURL: state.baseURL,
    hostname: location.hostname,
  });
}

function renderSettings() {
  showView("settings");
  // Keep a socket refresh from painting the session list over this page.
  state.tab = "settings";
  syncTabs();
  const root = $("#view-settings");
  const siteLinks = productSiteKind(location.hostname)
    ? `<p class="preview"><a href="https://clankerspanker.tech/">Product</a> · <a href="/admin/">Admin</a> · <a href="/docs/">Docs</a> · <a href="/download/">Download</a></p>`
    : "";
  const updateCard = canUpdateHost()
    ? `
    <div class="card" id="host-update-card">
      <h3>Update this host</h3>
      <p class="preview" id="host-update-summary">Checking the checkout…</p>
      <p class="meta" id="host-update-meta"></p>
      <div class="row-actions" style="margin-top:12px">
        <button type="button" class="primary" id="host-update-apply" disabled>Update from repo</button>
        <button type="button" class="secondary" id="host-update-check">Check again</button>
      </div>
      <p class="preview">Ships with the host, so a machine that only has the host can use it. Fast-forwards that machine’s git checkout, rebuilds, and restarts. Dirty or diverged branches are left alone.</p>
    </div>`
    : "";
  const explainer = landingView({ token: state.token, demo: state.demo }) === "explainer" ? explainerHtml() : "";
  root.innerHTML = `${explainer}${updateCard}
    <div class="card" id="connect-card">
      <h3>Connection</h3>
      ${siteLinks}
      <p class="preview">${connectionHint()}</p>
      <label class="field">Host URL</label>
      <input id="s-url" value="${escapeAttr(state.baseURL)}" />
      <label class="field">Host token</label>
      <input id="s-token" value="${escapeAttr(state.token)}" autocomplete="off" />
      <button type="button" class="primary" id="s-save" style="width:100%;margin-top:12px">Save &amp; connect</button>
      <button type="button" class="secondary" id="s-clear" style="width:100%;margin-top:8px">Clear token</button>
    </div>`;
  wireLandingButtons(root);
  $("#s-save")?.addEventListener("click", async () => {
    if (state.demo) {
      // Leave the demo before the token is used for anything.
      state.demo = false;
      history.replaceState(null, "", demoHref(location, false));
    }
    const prevKey = state.activeHostId;
    const prevURL = state.baseURL;
    const prevToken = state.token;
    const url = normalizeHostURL($("#s-url").value) || window.location.origin;
    const token = $("#s-token").value.trim();
    state.baseURL = url;
    state.token = token;
    showProductChrome();
    let saved = false;
    try {
      await api("/auth/validate", { method: "POST", body: "{}" });
      let self = null;
      try {
        self = await api("/host/self");
      } catch {
        /* The token worked. Identity can fill in on the next refresh. */
      }
      const hostId = self?.hostId ? String(self.hostId) : "";
      const current = activeRecord(state.hosts, prevKey);
      const sameGateway = hostId ? current?.hostId === hostId : url === prevURL;
      if (sameGateway) {
        rememberActive({ hostId, label: current?.label || self?.name || "" });
      } else {
        state.hosts = upsertHost(state.hosts, {
          hostId,
          label: self?.name || "",
          baseURL: url,
          token,
        });
        state.activeHostId = recordKey({ hostId, baseURL: url });
      }
      if (hostSwitchDropsSessions(prevKey, state.activeHostId) || prevURL !== url) dropSessionState();
      commitHosts();
      saved = true;
      banner("Connected");
      connectWs();
      await refresh();
      state.tab = "active";
      syncTabs();
      showView("list");
      renderList();
    } catch (e) {
      if (!saved) {
        state.baseURL = prevURL;
        state.token = prevToken;
        showProductChrome();
      }
      setConn(false);
      banner(e.message, true);
    }
  });
  $("#s-clear")?.addEventListener("click", () => {
    clearSavedHost(state.activeHostId);
    const input = $("#s-token");
    if (input) input.value = "";
  });
  $("#host-update-check")?.addEventListener("click", () => loadHostUpdate());
  $("#host-update-apply")?.addEventListener("click", () => applyHostUpdate());
  loadHostUpdate();
}

async function loadHostUpdate() {
  const summary = $("#host-update-summary");
  const meta = $("#host-update-meta");
  const btn = $("#host-update-apply");
  if (!summary) return;
  if (!state.token) {
    summary.textContent = "Save the host token below first.";
    if (meta) meta.textContent = "";
    if (btn) btn.disabled = true;
    return;
  }
  summary.textContent = "Checking the checkout…";
  if (btn) btn.disabled = true;
  try {
    const s = await api("/host/update?fetch=1");
    summary.textContent = s.summary || s.state || "Checked";
    const bits = [];
    if (s.repoDir) bits.push(s.repoDir);
    if (s.upstream) bits.push(s.upstream);
    if (s.autoUpdate) bits.push("auto-update on");
    if (meta) meta.textContent = bits.join(" · ");
    if (btn) btn.disabled = !s.canApply;
  } catch (e) {
    summary.textContent = e.message;
    if (meta) meta.textContent = "";
    if (btn) btn.disabled = true;
  }
}

async function applyHostUpdate() {
  const btn = $("#host-update-apply");
  if (btn) btn.disabled = true;
  try {
    const r = await api("/host/update", { method: "POST", body: "{}" });
    banner("Update started. This page will drop offline for a moment, then come back.");
    const summary = $("#host-update-summary");
    if (summary && r.status?.summary) summary.textContent = r.status.summary;
  } catch (e) {
    banner(e.message, true);
    await loadHostUpdate();
  }
}

// ——— Paired hosts (RFC-058 phase 3) ———

function commitHosts() {
  if (state.demo) return;
  try {
    persistPairedHosts(localStorage, { hosts: state.hosts, activeHostId: state.activeHostId });
  } catch {
    /* private mode */
  }
}

/** Write the current URL and token onto the selected record. Returns true when the selected id changed. */
function rememberActive({ hostId = "", label = "" } = {}) {
  const current = activeRecord(state.hosts, state.activeHostId);
  const next = {
    hostId: hostId || current?.hostId || "",
    label: label || current?.label || "",
    baseURL: state.baseURL,
    token: state.token,
  };
  if (!next.hostId) {
    const known = state.hosts.find((h) => h.hostId && h.baseURL === next.baseURL);
    if (known) {
      next.hostId = known.hostId;
      if (!next.label) next.label = known.label;
    }
  }
  const prevKey = state.activeHostId;
  state.hosts = upsertHost(state.hosts, next);
  state.activeHostId = recordKey({ hostId: next.hostId, baseURL: next.baseURL });
  return hostSwitchDropsSessions(prevKey, state.activeHostId);
}

/** Attach the current token to the gateway at state.baseURL, without retargeting a different saved host. */
function saveTokenForCurrentURL() {
  const existing = state.hosts.find((h) => h.baseURL === state.baseURL);
  if (existing?.hostId) {
    state.hosts = upsertHost(state.hosts, { ...existing, token: state.token, baseURL: state.baseURL });
    state.activeHostId = existing.hostId;
  } else {
    state.hosts = upsertHost(state.hosts, {
      hostId: "",
      label: existing?.label || "",
      baseURL: state.baseURL,
      token: state.token,
    });
    state.activeHostId = recordKey({ hostId: "", baseURL: state.baseURL });
  }
  commitHosts();
}

function adoptHostIdentity(self) {
  if (!self?.hostId || state.demo) return;
  const current = activeRecord(state.hosts, state.activeHostId);
  state.hosts = upsertHost(state.hosts, {
    hostId: String(self.hostId),
    label: current?.label || self.name || "",
    baseURL: state.baseURL,
    token: state.token,
  });
  state.activeHostId = String(self.hostId);
  commitHosts();
}

function dropSessionState() {
  state.refreshGen += 1;
  state.sessions = [];
  state.archived = [];
  state.disk = [];
  state.claude = [];
  state.detail = null;
  state.projects = [];
  state.profiles = [];
  state.admin = false;
  state.adminProfiles = [];
  state.profileId = null;
  state.mcpCatalog = null;
  state.adminFacts = null;
  state.profileEditor = null;
  if (state.ws) {
    const old = state.ws;
    state.ws = null;
    old.onmessage = null;
    old.onopen = null;
    old.onclose = null;
    try {
      old.close();
    } catch {
      /* already closed */
    }
  }
  setConn(false);
}

function clearSavedHost(key) {
  state.hosts = clearHostToken(state.hosts, key);
  if (key === state.activeHostId) {
    state.token = "";
    dropSessionState();
  }
  commitHosts();
  banner("Token cleared");
  if (state.tab === "admin") renderAdmin();
}

async function selectSavedHost(key) {
  const rec = state.hosts.find((h) => recordKey(h) === key);
  if (!rec) return;
  const same = key === state.activeHostId && rec.baseURL === state.baseURL && rec.token === state.token;
  state.tab = "admin";
  syncTabs();
  if (!same) {
    state.activeHostId = key;
    state.baseURL = rec.baseURL || state.baseURL;
    state.token = rec.token;
    dropSessionState();
    commitHosts();
    showProductChrome();
  }
  if (!state.token) {
    setConn(false);
    renderAdmin();
    return;
  }
  connectWs();
  await refresh();
}

async function pairGateway({ baseURL, token, label }) {
  const url = normalizeHostURL(baseURL);
  const trimmed = String(token || "").trim();
  if (!url || !trimmed) {
    banner("Host URL and token are both needed", true);
    return;
  }
  const headers = {
    Authorization: `Bearer ${trimmed}`,
    "Content-Type": "application/json",
  };
  const call = async (path, opts = {}) => {
    const target = new URL(path, `${url.replace(/\/$/, "")}/`);
    let res;
    try {
      res = await fetch(target, {
        ...opts,
        ...loopbackFetchInit(target),
        headers: { ...headers, ...(opts.headers || {}) },
      });
    } catch (err) {
      throw fetchFailure(err);
    }
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = { error: text };
    }
    if (!res.ok) throw new Error(body?.error || `HTTP ${res.status}`);
    return body;
  };
  try {
    const [validatePath, selfPath] = pairPaths();
    await call(validatePath, { method: "POST", body: "{}" });
    const self = await call(selfPath);
    if (!self?.hostId) throw new Error("The gateway did not return a host id");
    const prevKey = state.activeHostId;
    const prevURL = state.baseURL;
    state.hosts = upsertHost(state.hosts, {
      hostId: String(self.hostId),
      label: String(label || "").trim() || self.name || "",
      baseURL: url,
      token: trimmed,
    });
    state.activeHostId = String(self.hostId);
    state.baseURL = url;
    state.token = trimmed;
    state.tab = "admin";
    if (hostSwitchDropsSessions(prevKey, state.activeHostId) || prevURL !== url) dropSessionState();
    commitHosts();
    showProductChrome();
    banner("Gateway saved");
    connectWs();
    await refresh();
  } catch (e) {
    banner(e.message, true);
  }
}

function renderAdmin() {
  showView("admin");
  state.tab = "admin";
  syncTabs();
  const root = $("#view-admin");
  if (!root) return;
  const active = activeRecord(state.hosts, state.activeHostId);
  const facts = state.adminFacts || {};
  root.innerHTML = adminConsoleHtml({
    demo: state.demo,
    hasToken: state.demo || Boolean(active?.token),
    admin: state.admin === true,
    wsOpen: Boolean(state.connected) && !state.demo,
    health: facts.health || null,
    healthError: facts.healthError || "",
    push: facts.push || null,
    pushError: facts.pushError || "",
    profiles: (state.profiles || []).map((p) => ({
      id: p.id,
      name: p.name,
      usageLabel: usageLine(p),
    })),
    catalog: publicCatalog(state.mcpCatalog?.servers),
    credits: creditRows(state.sessions),
    hosts: state.hosts.map((h) => ({
      key: recordKey(h),
      hostId: h.hostId,
      label: h.label,
      baseURL: h.baseURL,
      tokenSaved: Boolean(h.token),
      selected: recordKey(h) === state.activeHostId,
    })),
  });
  root.querySelectorAll("[data-select-host]").forEach((btn) => {
    btn.addEventListener("click", () => selectSavedHost(btn.getAttribute("data-select-host")));
  });
  root.querySelectorAll("[data-clear-host]").forEach((btn) => {
    btn.addEventListener("click", () => clearSavedHost(btn.getAttribute("data-clear-host")));
  });
  $("#host-add-save")?.addEventListener("click", () => {
    if (state.demo) {
      banner(`${DEMO_NOTICE} Connect your gateway to save it for real.`);
      return;
    }
    pairGateway({
      label: $("#host-add-label")?.value || "",
      baseURL: $("#host-add-url")?.value || "",
      token: $("#host-add-token")?.value || "",
    });
  });
}

function failedBody(body) {
  return Boolean(body && typeof body === "object" && typeof body.__failed === "string");
}

// ——— Data / WS ———

async function refresh() {
  if (!state.token && !state.demo) return;
  const gen = (state.refreshGen += 1);
  const hostKey = state.activeHostId;
  const adminView = state.tab === "admin" && !state.demo;
  try {
    const paths = controlPlanePaths({ adminView });
    const bodies = await Promise.all(
      paths.map((path, i) => {
        const call = api(path);
        // Sessions still fail the whole refresh. The other reads are optional.
        if (i === 0) return call;
        return call.catch((e) => ({ __failed: e.message }));
      }),
    );
    if (gen !== state.refreshGen || hostKey !== state.activeHostId) return;
    const byPath = Object.fromEntries(paths.map((path, i) => [path, bodies[i]]));
    const sessions = byPath["/sessions?view=summary"];
    const projects = failedBody(byPath["/projects"]) ? { projects: [] } : byPath["/projects"];
    const profilePath = paths.find((path) => path.startsWith("/profiles"));
    const profiles = failedBody(byPath[profilePath]) ? { profiles: [], admin: false } : byPath[profilePath];
    const catalog = failedBody(byPath["/mcp/catalog"]) ? null : byPath["/mcp/catalog"];
    state.sessions = sessions.sessions || [];
    state.archived = sessions.archivedSessions || [];
    state.disk = sessions.diskSessions || [];
    state.claude = sessions.claudeSessions || [];
    state.projects = projects.projects || [];
    state.profiles = profiles.profiles || [];
    state.admin = profiles.admin === true;
    state.adminProfiles = profiles.adminProfiles || [];
    if (catalog?.servers) state.mcpCatalog = catalog;
    if (adminView) {
      const healthBody = byPath["/health"];
      const pushBody = byPath["/push/status"];
      state.adminFacts = {
        health: !failedBody(healthBody) && healthBody?.ok ? healthBody : null,
        healthError: failedBody(healthBody) ? healthBody.__failed : "",
        push: failedBody(pushBody) ? null : publicPushStatus(pushBody),
        pushError: failedBody(pushBody) ? pushBody.__failed : "",
      };
    }
    const current = activeRecord(state.hosts, state.activeHostId);
    if (!state.demo && current && !current.hostId) {
      try {
        const self = await api("/host/self");
        if (gen !== state.refreshGen || hostKey !== state.activeHostId) return;
        adoptHostIdentity(self);
      } catch {
        /* The list keeps the token. The id fills in on a later refresh. */
      }
    }
    if (gen !== state.refreshGen) return;
    // The demo lists every profile's chats; there is no profile picker here.
    if (!state.profileId && state.profiles[0] && !state.demo) state.profileId = state.profiles[0].id;
    setConn(true);
    // WS / ↻ used to call renderList() whenever no session detail was open,
    // which yanked Profiles (and the editor) back to the session list.
    if (state.tab === "admin") {
      renderAdmin();
      return;
    }
    if (state.tab === "profiles") {
      if (!state.profileEditor) renderProfiles();
      return;
    }
    if (state.tab === "settings" || state.tab === "compose") return;
    if (!state.detail) renderList();
    else if (state.detail?.id) {
      try {
        state.detail = await api(`/sessions/${state.detail.id}`);
        if (gen !== state.refreshGen || hostKey !== state.activeHostId) return;
        if (!$("#view-detail").classList.contains("hidden")) renderDetail();
      } catch {
        /* keep list */
      }
    }
  } catch (e) {
    if (gen !== state.refreshGen || hostKey !== state.activeHostId) return;
    setConn(false);
    banner(e.message, true);
  }
}

async function connectWs() {
  if (state.ws) {
    try {
      state.ws.close();
    } catch {
      /* */
    }
  }
  if (!state.token || state.demo) return;
  try {
    // RFC-029: never put the host token in the WebSocket URL — trade it for
    // a single-use ticket first.
    const { ticket } = await api("/ws/ticket", { method: "POST" });
    const u = new URL(state.baseURL);
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    u.pathname = "/ws";
    u.search = `ticket=${encodeURIComponent(ticket)}`;
    const wsUrl = u.toString();
    // Loopback passes the options bag. Chrome 154.0 rejects it as a
    // subprotocol; openWebSocket catches that once and reconnects without it.
    const ws = openWebSocket(wsUrl, websocketOptions(state.baseURL));
    state.ws = ws;
    ws.onopen = () => setConn(true);
    ws.onclose = () => setConn(false);
    ws.onmessage = () => {
      // Lightweight: refresh list/detail on any event
      refresh();
    };
  } catch (err) {
    const notice = publicPageNotice({
      hostname: location.hostname,
      userAgent: navigator.userAgent,
      brave: Boolean(navigator.brave),
      baseURL: state.baseURL,
    });
    if (notice) banner(notice, true);
    else if (productSiteKind(location.hostname)) banner(fetchFailure(err).message, true);
  }
}

function syncTabs() {
  $$(".tab").forEach((t) => t.classList.toggle("active", t.dataset.tab === state.tab));
  $("#btn-archived")?.classList.toggle("active", state.showArchived);
  $("#btn-hosts")?.classList.toggle("active", state.tab === "admin");
}

/** Recent tool calls with output tail + exit code (RFC-040/050). Newest first. */
function toolRowsHtml(tools) {
  const list = [...(tools || [])].slice(-12).reverse();
  if (!list.length) return "";
  return `<details class="card tools" open>
    <summary>Tools (${(tools || []).length})</summary>
    ${list
      .map(
        (t) => `<div class="tool">
          <div class="tool-head"><span>${escapeHtml(t.title || "Tool")}</span>
            ${typeof t.exitCode === "number" && t.exitCode !== 0 ? `<span class="exit">exit ${t.exitCode}</span>` : ""}
            <span class="meta">${escapeHtml(t.status || "")}</span></div>
          ${t.outputPreview ? `<pre class="${t.exitCode ? "fail" : ""}">${escapeHtml(t.outputPreview)}</pre>` : ""}
        </div>`,
      )
      .join("")}
  </details>`;
}

/** Diff or command the approval will run (RFC-033). */
function approvalPreviewHtml(p) {
  if (!p) return "";
  const lines =
    p.type === "command"
      ? String(p.command || "").split("\n").map((l, i) => `<div>${i === 0 ? "$ " : "  "}${escapeHtml(l)}</div>`)
      : [
          ...(p.oldText ? String(p.oldText).split("\n").map((l) => `<div class="del">- ${escapeHtml(l)}</div>`) : []),
          ...(p.newText ? String(p.newText).split("\n").map((l) => `<div class="add">+ ${escapeHtml(l)}</div>`) : []),
        ];
  return `<div class="approval-preview">
    ${p.path ? `<div class="meta" title="${escapeHtml(p.path)}">${escapeHtml(String(p.path).split("/").pop())}</div>` : ""}
    <pre>${lines.join("")}</pre>
    ${p.truncated ? `<div class="meta">Preview truncated.</div>` : ""}
  </div>`;
}

/** Project name when the host knows it (RFC-032 infers it from the folder); else the folder. */
function projectLabel(s) {
  const p = s.projectId && state.projects.find((x) => x.id === s.projectId);
  return p ? p.name : shortPath(s.cwd);
}

function shortPath(p) {
  if (!p) return "";
  const parts = p.replace(/\\/g, "/").split("/");
  return parts.slice(-2).join("/") || p;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
function escapeAttr(s) {
  return escapeHtml(s).replaceAll("'", "&#39;");
}

// ——— Boot ———

function boot() {
  $$(".tab").forEach((btn) => {
    btn.addEventListener("click", () => {
      state.tab = btn.dataset.tab;
      state.detail = null;
      syncTabs();
      if (state.tab === "compose") {
        showView("compose");
        renderCompose();
      } else if (state.tab === "settings") {
        renderSettings();
      } else if (state.tab === "profiles") {
        renderProfiles();
      } else {
        renderList();
      }
    });
  });
  $("#btn-refresh")?.addEventListener("click", () => refresh());
  $("#btn-hosts")?.addEventListener("click", () => {
    state.detail = null;
    state.tab = "admin";
    syncTabs();
    if (state.token || state.demo) refresh();
    else renderAdmin();
  });
  $("#btn-settings")?.addEventListener("click", () => renderSettings());
  $("#btn-host-update")?.addEventListener("click", () => renderSettings());
  $("#btn-archived")?.addEventListener("click", () => {
    state.showArchived = !state.showArchived;
    state.tab = "active";
    syncTabs();
    renderList();
  });

  $("#demo-exit")?.addEventListener("click", () => location.assign(demoHref(location, false)));
  wireLandingButtons($("#demo-strip"));
  // Back/forward across ?demo=1 must not leave a gateway page showing demo data, or the reverse.
  window.addEventListener("popstate", () => {
    if (demoRequested(location.search) !== state.demo) location.reload();
  });

  showProductChrome();

  if (state.demo) {
    // Never read ?token=, localStorage's token, or /connect.json here.
    setConn(true);
    refresh();
    return;
  }

  // Prefer token from ?token= once (setup flow)
  const q = new URLSearchParams(location.search);
  const openUpdate = q.get("update") === "1";
  // The setup page passes the token in the URL fragment (#token=), which the
  // browser never sends to the server. ?token= is still read for old links.
  const frag = new URLSearchParams((location.hash || "").replace(/^#/, ""));
  const urlToken = frag.get("token") || q.get("token");
  if (urlToken) {
    state.token = urlToken;
    saveTokenForCurrentURL();
    if (frag.has("token")) {
      frag.delete("token");
      const rest = frag.toString();
      history.replaceState({}, "", location.pathname + location.search + (rest ? "#" + rest : ""));
    } else {
      history.replaceState({}, "", location.pathname);
    }
  }

  const start = () => {
    if (onAdminPath || state.tab === "admin") {
      if (state.token) {
        connectWs();
        refresh();
      } else {
        renderAdmin();
      }
      return;
    }
    if (!state.token) {
      renderSettings();
    } else if (openUpdate) {
      connectWs();
      refresh().then(() => renderSettings());
    } else {
      connectWs();
      refresh().then(() => renderList());
    }
  };

  if (state.token || productSiteKind(location.hostname)) {
    start();
    return;
  }
  // Same-origin /app/ (tray "Open web UI") — /connect.json already
  // exposes the token on this host, same as /setup.
  // The public site never reads it.
  fetch("/connect.json")
    .then((r) => (r.ok ? r.json() : null))
    .then((c) => {
      if (c?.hostToken) {
        state.token = c.hostToken;
        state.baseURL = window.location.origin;
        saveTokenForCurrentURL();
      }
    })
    .catch(() => {})
    .finally(start);
}

function showProductChrome() {
  const notice = publicPageNotice({
    hostname: location.hostname,
    userAgent: navigator.userAgent,
    brave: Boolean(navigator.brave),
    baseURL: state.baseURL,
  });
  const limit = $("#browser-limit");
  $("#demo-strip")?.classList.toggle("hidden", !state.demo);
  if (limit) {
    if (notice && !state.demo) {
      limit.textContent = notice;
      limit.classList.remove("hidden");
    } else {
      limit.classList.add("hidden");
    }
  }
  if (productSiteKind(location.hostname)) $("#site-nav")?.classList.add("on");
  $("#btn-host-update")?.classList.toggle("hidden", !canUpdateHost());
  syncTerminalLink();
}

function syncTerminalLink() {
  const link = $("#btn-terminal");
  if (!link) return;
  link.classList.toggle("hidden", state.demo);
  // On the gateway, ./terminal.html is this origin and its relative
  // /ws/ticket stays on the gateway. On the public site that relative
  // page is not published; the icon opens the gateway's own terminal.
  if (productSiteKind(location.hostname)) {
    link.href = gatewayTerminalURL(state.baseURL);
    link.title = "Host terminal on the gateway";
  } else {
    link.href = "./terminal.html";
    link.title = "Host terminal";
  }
}

boot();
