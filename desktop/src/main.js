"use strict";

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  nativeImage,
  Notification,
  ipcMain,
  shell,
  dialog,
} = require("electron");
const path = require("node:path");
const os = require("node:os");
const { readFile, stat } = require("node:fs/promises");
const {
  loadConfig,
  saveConfig,
  configPath,
  getActiveHost,
  upsertHost,
  removeHost,
  setActiveHost,
  updateActiveHostToken,
} = require("./config-store");
const { HostWsPool } = require("./host-ws-pool");
const { HostProcessManager } = require("./host-process");
const {
  ensureHostConfig,
  readHostConfig,
  publicHostConfig,
  writeHostConfigPatch,
  regenerateHostToken,
  hostConfigPath,
} = require("./host-config-io");
const hostInstaller = require("./host-installer.js");
const { installNavigationGuards } = require("./navigation-guard");
const { resolveReadableLocalFile } = require("./local-file-guard");

/** @type {BrowserWindow | null} */
let mainWindow = null;
/** @type {Tray | null} */
let tray = null;
/**
 * RFC-025: aggregate connection status derived from `connStatusByHost`.
 * `connStatus` is the "worst" state — offline > connecting > live so a
 * single dead host doesn't hide a healthy one, and a single live host
 * shows the tray as live for the whole pool.
 * @type {'offline' | 'connecting' | 'live'}
 */
let connStatus = "offline";
/** @type {Map<string, 'offline' | 'connecting' | 'live'>} */
const connStatusByHost = new Map();
/** @type {HostWsPool | null} */
let wsPool = null;
const hostProc = new HostProcessManager();
/**
 * RFC-066: Electron 43+ opens file dialogs in ~/Downloads unless `defaultPath`
 * is set, and the OS no longer remembers the last folder. Track it ourselves,
 * starting from home (project folders rarely live in Downloads).
 */
let lastDialogDir = os.homedir();

/** Open dialog that starts where the last one finished. */
async function showOpenDialogTracked(win, options) {
  const res = await dialog.showOpenDialog(win, { defaultPath: lastDialogDir, ...options });
  const first = res.filePaths?.[0];
  if (!res.canceled && first) {
    // Parent of the pick, so the next project folder is usually a sibling one click away.
    lastDialogDir = path.dirname(first);
  }
  return res;
}

const isLinux = process.platform === "linux";
const isMac = process.platform === "darwin";

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => showMain());
}

function iconPath() {
  return path.join(__dirname, "..", "resources", "icon.png");
}

function trayIcon() {
  const img = nativeImage.createFromPath(iconPath());
  if (img.isEmpty()) return nativeImage.createEmpty();
  return img.resize({ width: isMac ? 18 : 24, height: isMac ? 18 : 24 });
}

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function pushDesktopConfig() {
  sendToRenderer("desktop:config", loadConfig());
}

function syncTokenFromHostFile() {
  const active = getActiveHost();
  if (!active || active.mode !== "managed") return loadConfig();
  const { config } = readHostConfig();
  if (!config?.hostToken) return loadConfig();
  const port = config.bindPort || 6996;
  updateActiveHostToken(config.hostToken);
  return upsertHost({ id: active.id, hostURL: `http://127.0.0.1:${port}` });
}

function effectiveConnection() {
  const active = getActiveHost();
  return connectionFor(active);
}

/** Resolve `{hostURL, token}` for any host record (managed or remote).
 *  Multi-host callers (`syncPool`, notification handlers) need this for
 *  hosts that aren't the currently active one. */
function connectionFor(host) {
  if (!host) return { hostURL: "", token: "" };
  if (host.mode === "managed") {
    const { config } = readHostConfig();
    const port = config?.bindPort || 6996;
    return {
      hostURL: `http://127.0.0.1:${port}`,
      token: host.token || config?.hostToken || "",
    };
  }
  return { hostURL: host.hostURL || "", token: host.token || "" };
}

function createMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) return mainWindow;

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 600,
    title: "ClankerSpanker",
    backgroundColor: "#0b0b10",
    show: false,
    autoHideMenuBar: !isMac,
    icon: iconPath(),
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  mainWindow.once("ready-to-show", () => {
    if (!loadConfig().startMinimized) mainWindow?.show();
  });

  mainWindow.on("close", (e) => {
    if (!app.isQuitting) {
      e.preventDefault();
      mainWindow?.hide();
    }
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
  });

  // RFC-066. Popups never open in-app. Off-origin http(s) goes to the browser.
  installNavigationGuards(mainWindow, shell);

  mainWindow.loadFile(path.join(__dirname, "..", "renderer", "index.html"));
  return mainWindow;
}

function showMain() {
  const win = createMainWindow();
  win.show();
  win.focus();
}

function focusSession(sessionId, hostId) {
  showMain();
  if (sessionId) sendToRenderer("session:focus", { sessionId, hostId });
}

/** Per-host WS status update from the pool. Recomputes aggregate for the tray. */
function setHostConnStatus(hostId, status) {
  connStatusByHost.set(hostId, status);
  const values = Array.from(connStatusByHost.values());
  const anyLive = values.includes("live");
  const anyConnecting = values.includes("connecting");
  connStatus = anyLive ? "live" : anyConnecting ? "connecting" : "offline";
  updateTrayMenu();
  sendToRenderer("host:ws-status", {
    status: connStatus,
    perHost: Object.fromEntries(connStatusByHost),
  });
}

/** RFC-025: notifications originate from a specific host; every payload
 *  carries `hostId` so the renderer can route the resulting REST call to
 *  the owning host instead of falling back to the active one. */
function notify(hostId, title, body, sessionId, meta) {
  if (!Notification.isSupported()) return;
  const hosts = loadConfig().hosts || [];
  const host = hosts.find((h) => h.id === hostId);
  const multiHost = hosts.length > 1;
  const hostLabel = host?.name || "host";
  // macOS Notification supports inline "actions"; Linux libnotify does not
  // via Electron's built-in API. On both platforms the click still routes
  // to the session (with the correct hostId).
  const opts = {
    title: multiHost
      ? `ClankerSpanker — ${title} · ${hostLabel}`
      : `ClankerSpanker — ${title}`,
    body,
    icon: iconPath(),
    silent: false,
  };
  if (isMac && meta?.kind === "approval") {
    opts.actions = [{ type: "button", text: "Approve" }, { type: "button", text: "Reject" }];
  }
  const n = new Notification(opts);
  n.on("click", () => focusSession(sessionId, hostId));
  if (isMac && meta?.kind === "approval" && meta.approvalId && sessionId) {
    n.on("action", (_e, idx) => {
      showMain();
      sendToRenderer("session:approval-action", {
        hostId,
        sessionId,
        approvalId: meta.approvalId,
        action: idx === 0 ? "approve" : "reject",
      });
    });
  }
  n.show();
}

function updateTrayMenu() {
  if (!tray) return;
  const conn = effectiveConnection();
  const proc = hostProc.snapshot();
  const active = getActiveHost();
  const statusLabel =
    connStatus === "live" ? "Live" : connStatus === "connecting" ? "Connecting…" : "Offline";

  tray.setToolTip(`ClankerSpanker (${statusLabel})`);
  const hostSubmenu = loadConfig().hosts.map((h) => ({
    label: `${h.name}${h.id === active?.id ? "  ●" : ""}`,
    click: () => {
      setActiveHost(h.id);
      pushDesktopConfig();
      syncPool();
      updateTrayMenu();
    },
  }));

  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: `ClankerSpanker — ${statusLabel}`, enabled: false },
      { label: conn.hostURL || "(no host)", enabled: false },
      {
        label: proc.running ? `Host process · pid ${proc.pid}` : "Host process · stopped",
        enabled: false,
      },
      { type: "separator" },
      { label: "Open command center", click: () => showMain() },
      { label: "Switch host", submenu: hostSubmenu.length ? hostSubmenu : [{ label: "(no hosts)", enabled: false }] },
      {
        label: "Start host",
        enabled: active?.mode === "managed" && !proc.running,
        click: () => void ipcStartHost(),
      },
      {
        label: "Stop host",
        enabled: proc.running && proc.startedByUs,
        click: () => void ipcStopHost(false),
      },
      { type: "separator" },
      {
        label: "Quit",
        click: () => {
          app.isQuitting = true;
          app.quit();
        },
      },
    ]),
  );
}

function createTray() {
  tray = new Tray(trayIcon());
  tray.on("click", () => {
    if (isMac) return;
    if (mainWindow?.isVisible()) mainWindow.hide();
    else showMain();
  });
  tray.on("double-click", () => showMain());
  updateTrayMenu();
}

/** RFC-025: reconcile the WS pool to the current host list. Replaces
 *  the pre-RFC single-monitor `startMonitor()` that only observed the
 *  active host. */
function syncPool() {
  if (!wsPool) {
    wsPool = new HostWsPool({
      onStatus: setHostConnStatus,
      onNotify: notify,
      onEvent: (hostId, event) => sendToRenderer("host:event", { hostId, event }),
      notificationsEnabled: () => loadConfig().notifications !== false,
    });
  }
  const hosts = loadConfig().hosts || [];
  // Drop stale per-host statuses for hosts that were removed.
  const currentIds = new Set(hosts.map((h) => h.id));
  for (const id of Array.from(connStatusByHost.keys())) {
    if (!currentIds.has(id)) connStatusByHost.delete(id);
  }
  wsPool.sync(hosts, (id) => {
    const host = hosts.find((h) => h.id === id);
    return connectionFor(host);
  });
  // If no hosts are configured, keep the aggregate at offline.
  if (!hosts.length) setHostConnStatus("__none__", "offline");
  updateTrayMenu();
}

async function ipcStartHost() {
  ensureHostConfig();
  syncTokenFromHostFile();
  const active = getActiveHost();
  if (active?.mode !== "managed") {
    return { ok: false, error: "Active host is remote — start it on that machine" };
  }
  const result = await hostProc.start(loadConfig());
  if (result.ok) {
    const conn = effectiveConnection();
    for (let i = 0; i < 20; i++) {
      const probe = await hostProc.probe(conn.hostURL);
      if (probe.ok) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    syncTokenFromHostFile();
    syncPool();
  }
  sendToRenderer("host:process", hostProc.snapshot());
  updateTrayMenu();
  return result;
}

async function ipcStopHost(force) {
  const result = await hostProc.stop({ force: Boolean(force) });
  syncPool();
  sendToRenderer("host:process", hostProc.snapshot());
  updateTrayMenu();
  return result;
}

function registerIpc() {
  ipcMain.handle("desktop:get-config", () => loadConfig());
  ipcMain.handle("desktop:save-config", (_e, partial) => {
    const next = saveConfig(partial || {});
    syncPool();
    updateTrayMenu();
    pushDesktopConfig();
    return next;
  });
  ipcMain.handle("desktop:connection", () => effectiveConnection());
  /** RFC-025: per-host connections for the renderer's fan-out. Returns a
   *  plain object `{[hostId]: {hostURL, token}}` covering every configured
   *  host, including remotes and the managed local (which mixes in the
   *  gateway config's bindPort/hostToken). */
  ipcMain.handle("desktop:connections", () => {
    const hosts = loadConfig().hosts || [];
    /** @type {Record<string, {hostURL: string, token: string, mode?: string}>} */
    const out = {};
    for (const h of hosts) {
      const conn = connectionFor(h);
      out[h.id] = { ...conn, mode: h.mode || "remote" };
    }
    return out;
  });

  ipcMain.handle("desktop:host-save", (_e, patch) => {
    const next = upsertHost(patch || {});
    const active = getActiveHost();
    if (active?.mode === "managed") syncTokenFromHostFile();
    syncPool();
    updateTrayMenu();
    pushDesktopConfig();
    return next;
  });
  ipcMain.handle("desktop:host-remove", (_e, id) => {
    const next = removeHost(id);
    syncPool();
    updateTrayMenu();
    pushDesktopConfig();
    return next;
  });
  ipcMain.handle("desktop:host-activate", (_e, id) => {
    const next = setActiveHost(id);
    const active = getActiveHost();
    if (active?.mode === "managed") syncTokenFromHostFile();
    syncPool();
    updateTrayMenu();
    pushDesktopConfig();
    return next;
  });

  // The socket can go live before the window subscribes to host:ws-status,
  // so the renderer asks for the current status once on load.
  ipcMain.handle("host:ws-status", () => ({
    status: connStatus,
    perHost: Object.fromEntries(connStatusByHost),
  }));

  ipcMain.handle("host:process-status", async () => {
    const desktop = loadConfig();
    const active = getActiveHost(desktop);
    const conn = effectiveConnection();
    const proc = hostProc.snapshot();
    const probe = await hostProc.probe(conn.hostURL);
    let service = { loaded: false, active: false, name: "" };
    try {
      service = await hostInstaller.serviceStatus();
    } catch {
      /* */
    }
    return {
      ...proc,
      mode: active?.mode || "managed",
      hostRoot: hostProc.resolveHostRoot(desktop),
      hostConfigPath: hostConfigPath(),
      probe,
      connection: conn,
      install: hostInstaller.installStatus(),
      service,
    };
  });

  ipcMain.handle("host:install", async (_e, opts) => {
    const logs = [];
    try {
      const desktop = loadConfig();
      const sourcePath = opts?.sourcePath || desktop.hostPackagePath || undefined;
      const result = await hostInstaller.installHost({
        sourcePath,
        loadService: opts?.loadService !== false,
        onLog: (line) => {
          logs.push(line);
          sendToRenderer("host:log", { line: String(line).replace(/\n$/, "") });
        },
      });
      saveConfig({ hostPackagePath: result.installRoot });
      const active = getActiveHost();
      if (active) upsertHost({ id: active.id, mode: "managed" });
      syncTokenFromHostFile();
      const conn = effectiveConnection();
      for (let i = 0; i < 25; i++) {
        const probe = await hostProc.probe(conn.hostURL);
        if (probe.ok) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      let probe = await hostProc.probe(conn.hostURL);
      if (!probe.ok) {
        await ipcStartHost();
        probe = await hostProc.probe(conn.hostURL);
      }
      syncPool();
      pushDesktopConfig();
      return { ok: true, ...result, logs, probe };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), logs };
    }
  });

  ipcMain.handle("host:uninstall", async (_e, opts) => {
    const logs = [];
    try {
      await hostInstaller.uninstallHost({
        removeFiles: Boolean(opts?.removeFiles),
        onLog: (line) => logs.push(line),
      });
      return { ok: true, logs };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), logs };
    }
  });

  ipcMain.handle("host:service-load", async () => {
    const logs = [];
    try {
      await hostInstaller.installUserService({
        onLog: (line) => logs.push(line),
      });
      return { ok: true, logs };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), logs };
    }
  });

  ipcMain.handle("host:service-unload", async () => {
    const logs = [];
    try {
      await hostInstaller.uninstallUserService({ onLog: (line) => logs.push(line) });
      return { ok: true, logs };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e), logs };
    }
  });

  ipcMain.handle("host:start", () => ipcStartHost());
  ipcMain.handle("host:stop", (_e, opts) => ipcStopHost(Boolean(opts?.force)));
  ipcMain.handle("host:restart", async () => {
    await ipcStopHost(true);
    await new Promise((r) => setTimeout(r, 400));
    return ipcStartHost();
  });

  ipcMain.handle("host:get-config", () => {
    const { path: p, exists, config, error } = readHostConfig();
    return {
      path: p,
      exists,
      error,
      config: publicHostConfig(config || (exists ? null : ensureHostConfig())),
    };
  });

  ipcMain.handle("host:save-config", (_e, patch) => {
    const published = writeHostConfigPatch(patch || {});
    syncTokenFromHostFile();
    syncPool();
    return { ok: true, config: published, path: hostConfigPath() };
  });

  ipcMain.handle("host:regenerate-token", () => {
    const token = regenerateHostToken();
    syncTokenFromHostFile();
    syncPool();
    return { ok: true, token };
  });

  ipcMain.handle("host:ensure-config", () => {
    const config = ensureHostConfig();
    syncTokenFromHostFile();
    return { ok: true, config: publicHostConfig(config), path: hostConfigPath() };
  });

  ipcMain.handle("shell:open-external", (_e, url) => {
    if (typeof url === "string" && /^(https?:|file:)/.test(url)) {
      return shell.openExternal(url);
    }
    return false;
  });

  ipcMain.handle("shell:show-path", (_e, target) => {
    if (typeof target === "string" && target) shell.showItemInFolder(target);
  });

  ipcMain.handle("dialog:pick-directory", async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await showOpenDialogTracked(win, {
      properties: ["openDirectory", "createDirectory"],
    });
    if (res.canceled || !res.filePaths[0]) return null;
    return res.filePaths[0];
  });

  ipcMain.handle("dialog:pick-directories", async () => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const res = await showOpenDialogTracked(win, {
      properties: ["openDirectory", "createDirectory", "multiSelections"],
    });
    if (res.canceled || !res.filePaths.length) return [];
    return res.filePaths;
  });

  ipcMain.handle("dialog:pick-files", async (_e, opts) => {
    const win = BrowserWindow.getFocusedWindow() || mainWindow;
    const filters = opts?.images
      ? [{ name: "Images", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp"] }]
      : undefined;
    const res = await showOpenDialogTracked(win, {
      properties: ["openFile", "multiSelections"],
      filters,
    });
    if (res.canceled || !res.filePaths.length) return [];
    const out = [];
    for (const p of res.filePaths) {
      try {
        const st = await stat(p);
        if (!st.isFile() || st.size > 8 * 1024 * 1024) continue;
        const buf = await readFile(p);
        const ext = path.extname(p).slice(1).toLowerCase();
        out.push({
          path: p,
          name: path.basename(p),
          mimeType: mimeForExt(ext),
          data: buf.toString("base64"),
        });
      } catch {
        /* skip unreadable */
      }
    }
    return out;
  });

  ipcMain.handle("fs:read-file", async (_e, target) => {
    if (typeof target !== "string" || !target.trim()) {
      return { ok: false, error: "No path" };
    }
    // Only files that realpath inside a configured project root (never the
    // host config dir) may be read by the viewer.
    const hostCfgPath = hostConfigPath();
    const guard = resolveReadableLocalFile(target, {
      config: readHostConfig(hostCfgPath).config,
      configPath: hostCfgPath,
    });
    if (!guard.ok) return guard;
    const resolved = guard.path;
    try {
      const st = await stat(resolved);
      if (!st.isFile()) return { ok: false, error: "Not a file" };
      if (st.size > 8 * 1024 * 1024) return { ok: false, error: "File too large (8 MB cap)" };
      const ext = path.extname(resolved).slice(1).toLowerCase();
      const filename = path.basename(resolved);
      const buf = await readFile(resolved);
      if (isImageExt(ext)) {
        return {
          ok: true,
          path: resolved,
          ext,
          filename,
          dataUrl: `data:${mimeForExt(ext)};base64,${buf.toString("base64")}`,
        };
      }
      if (buf.includes(0)) {
        return { ok: true, path: resolved, ext, filename, binary: true };
      }
      return { ok: true, path: resolved, ext, filename, text: buf.toString("utf8") };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });

}


const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg", "bmp", "ico", "heic"]);

function isImageExt(ext) {
  return IMAGE_EXTS.has(String(ext || "").toLowerCase());
}

function mimeForExt(ext) {
  const e = String(ext || "").toLowerCase();
  const map = {
    png: "image/png",
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    gif: "image/gif",
    webp: "image/webp",
    svg: "image/svg+xml",
    bmp: "image/bmp",
    ico: "image/x-icon",
    heic: "image/heic",
  };
  return map[e] || "application/octet-stream";
}

function buildAppMenu() {
  const template = [
    ...(isMac
      ? [
          {
            label: app.name,
            submenu: [
              { role: "about" },
              { type: "separator" },
              { role: "quit" },
            ],
          },
        ]
      : []),
    {
      label: "Host",
      submenu: [
        {
          label: "Start host",
          click: () => void ipcStartHost(),
        },
        {
          label: "Stop host",
          click: () => void ipcStopHost(false),
        },
        {
          label: "Restart host",
          click: () => {
            void (async () => {
              await ipcStopHost(true);
              await new Promise((r) => setTimeout(r, 400));
              await ipcStartHost();
            })();
          },
        },
        { type: "separator" },
        {
          label: "Reveal host config…",
          click: () => shell.showItemInFolder(hostConfigPath()),
        },
      ],
    },
    {
      label: "View",
      submenu: [
        { role: "reload" },
        { role: "forceReload" },
        { role: "toggleDevTools" },
        { type: "separator" },
        { role: "resetZoom" },
        { role: "zoomIn" },
        { role: "zoomOut" },
        { type: "separator" },
        { role: "togglefullscreen" },
      ],
    },
    {
      label: "Window",
      submenu: [{ role: "minimize" }, { role: "zoom" }, { label: "Show", click: () => showMain() }],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

hostProc.on("log", (line) => {
  sendToRenderer("host:log", { line });
  updateTrayMenu();
});
hostProc.on("exit", () => {
  sendToRenderer("host:process", hostProc.snapshot());
  updateTrayMenu();
  syncPool();
});

app.whenReady().then(async () => {
  if (isLinux) app.setAppUserModelId("com.nightmoose.clankerspanker.desktop");

  registerIpc();
  buildAppMenu();
  createTray();

  const active = getActiveHost();
  if (active?.mode === "managed") {
    ensureHostConfig();
    syncTokenFromHostFile();
  }

  createMainWindow();

  const desktop = loadConfig();
  if (active?.mode === "managed" && desktop.autoStartHost !== false) {
    const conn = effectiveConnection();
    const probe = await hostProc.probe(conn.hostURL);
    if (!probe.ok) {
      const started = await hostProc.start(desktop);
      if (started.ok) {
        for (let i = 0; i < 25; i++) {
          const p = await hostProc.probe(effectiveConnection().hostURL);
          if (p.ok) break;
          await new Promise((r) => setTimeout(r, 200));
        }
        syncTokenFromHostFile();
      }
    } else {
      hostProc.appendLog("[desktop] host already reachable; not spawning a second process");
    }
  }

  syncPool();
  updateTrayMenu();
  console.log(`[desktop] shell config: ${configPath()}`);
  console.log(`[desktop] host config:  ${hostConfigPath()}`);

  app.on("activate", () => showMain());
});

app.on("before-quit", async (e) => {
  app.isQuitting = true;
  wsPool?.stop();
  const desktop = loadConfig();
  if (desktop.stopHostOnQuit !== false && hostProc.startedByUs && hostProc.isRunning()) {
    e.preventDefault();
    await hostProc.stop({ force: true });
    app.exit(0);
  }
});

app.on("window-all-closed", () => {
  /* tray keeps process alive */
});
