const {
  app,
  BrowserWindow,
  ipcMain,
  desktopCapturer,
  clipboard,
  dialog,
  screen,
  Tray,
  Menu,
  nativeImage,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  shell
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const { setUpTailnet } = require('./tailnet');
const { InputController } = require('./input-control');
const { installHint, sessionType, systemEnv, isDesktopLocked, setDesktopLocked } = require('./linux-support');

const isWayland = process.platform === 'linux' && sessionType() === 'wayland';
if (isWayland) {
  // Enable PipeWire WebRTC screen capture on Ubuntu Wayland (fixes AnyDesk-style black screen)
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
}

const DEFAULT_PERMISSIONS = {
  view: true,
  control: true,
  clipboard: true,
  fileTransfer: true,
  audio: false,
  system: false
};

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' }
];

let mainWindow = null;
let stopWaylandPortalFn = null;
let unlockedByRemo = false; // lock again once the remote session is over
let tray = null;
let isQuitting = false;
let inputController = null;
let localRelayInstance = null;
let localRelayPort = 8080;

function getConfigPath() {
  return path.join(app.getPath('userData'), 'remo-config.json');
}

function generateDeviceId() {
  const num = crypto.randomInt(100000000, 999999999);
  return String(num);
}

function defaultConfig() {
  return {
    deviceId: generateDeviceId(),
    deviceName: os.hostname() || 'Remo PC',
    relayUrl: 'wss://remo.amiab.tech',
    autoStartLocalRelay: false,
    autoStartOnBoot: false,
    minimizeToTray: true,
    unattendedEnabled: false,
    allowRemoteUnlock: false,
    networkPrepared: false, // Tailscale and the firewall were set up by Remo
    passwordSalt: null,
    passwordHash: null,
    waylandRestoreToken: null,
    defaultPermissions: { ...DEFAULT_PERMISSIONS },
    unattendedPermissions: { ...DEFAULT_PERMISSIONS, system: false },
    iceServers: DEFAULT_ICE_SERVERS,
    recentDevices: [],
    accessHistory: [],
    theme: 'system'
  };
}

function loadConfig() {
  const configPath = getConfigPath();
  try {
    if (fs.existsSync(configPath)) {
      const raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      const def = defaultConfig();
      return {
        ...def,
        ...raw,
        defaultPermissions: { ...DEFAULT_PERMISSIONS, ...(raw.defaultPermissions || {}) },
        unattendedPermissions: { ...DEFAULT_PERMISSIONS, ...(raw.unattendedPermissions || {}) },
        iceServers: Array.isArray(raw.iceServers) && raw.iceServers.length ? raw.iceServers : DEFAULT_ICE_SERVERS
      };
    }
  } catch {
    // fall back to default
  }
  const fresh = defaultConfig();
  saveConfig(fresh);
  return fresh;
}

function saveConfig(cfg) {
  const configPath = getConfigPath();
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf8');
  return cfg;
}

function sanitizeConfigForRenderer(cfg) {
  const { passwordSalt, passwordHash, ...rest } = cfg;
  return {
    ...rest,
    hasPassword: Boolean(passwordSalt && passwordHash)
  };
}

function hashPassword(password, salt) {
  return crypto.scryptSync(String(password), salt, 64).toString('hex');
}

function getIconPath() {
  const pngPath = path.join(__dirname, 'assets', 'icon.png');
  if (fs.existsSync(pngPath)) return pngPath;
  return undefined;
}

// --- Auto-start on PC Boot (Ubuntu + Windows) ---
function getLinuxAutostartPath() {
  const configHome = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(configHome, 'autostart', 'remo-desktop.desktop');
}

// Older versions wrote remo.desktop. The file name decides the app id Wayland stores
// permissions under, so it has to match the installed remo-desktop.desktop.
function migrateLinuxAutostart() {
  if (process.platform !== 'linux' || !app.isPackaged) return;
  const oldFile = path.join(path.dirname(getLinuxAutostartPath()), 'remo.desktop');
  if (!fs.existsSync(oldFile)) return;
  setAutoStart(true);
  fs.unlinkSync(oldFile);
}

function setAutoStart(enabled) {
  const cfg = loadConfig();
  cfg.autoStartOnBoot = Boolean(enabled);
  saveConfig(cfg);

  if (process.platform === 'linux') {
    const desktopFile = getLinuxAutostartPath();
    if (enabled) {
      const execPath = process.env.APPIMAGE || process.execPath;
      const args = app.isPackaged ? '--hidden' : `"${__dirname}" --hidden`;
      const content = `[Desktop Entry]
Type=Application
Name=Remo
Comment=Lightweight Remote Desktop
Exec="${execPath}" ${args}
Terminal=false
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
StartupNotify=false
`;
      fs.mkdirSync(path.dirname(desktopFile), { recursive: true });
      fs.writeFileSync(desktopFile, content, 'utf8');
    } else if (fs.existsSync(desktopFile)) {
      fs.unlinkSync(desktopFile);
    }
    return true;
  }

  if (process.platform === 'win32' || process.platform === 'darwin') {
    app.setLoginItemSettings({
      openAtLogin: Boolean(enabled),
      openAsHidden: true,
      args: ['--hidden']
    });
    return true;
  }

  return false;
}

function getAutoStart() {
  if (process.platform === 'linux') {
    return fs.existsSync(getLinuxAutostartPath());
  }
  if (process.platform === 'win32' || process.platform === 'darwin') {
    return app.getLoginItemSettings().openAtLogin;
  }
  return false;
}

// --- Built-in Local LAN Relay Server ---
function getLocalIps() {
  const nets = os.networkInterfaces();
  const ips = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        ips.push(net.address);
      }
    }
  }
  return ips;
}

// Chromium stays silent about a network change while the Tailscale interface is up
function watchNetwork() {
  const addresses = () =>
    Object.entries(os.networkInterfaces())
      .flatMap(([name, list]) => list.filter((a) => !a.internal && a.family === 'IPv4').map((a) => `${name} ${a.address}`))
      .sort()
      .join();
  let last = addresses();
  setInterval(() => {
    const now = addresses();
    if (now === last) return;
    last = now;
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('network:changed');
  }, 2000);
}

async function startLocalRelay() {
  if (localRelayInstance) {
    return { running: true, port: localRelayPort, ips: getLocalIps() };
  }
  try {
    // Packaged builds carry the relay inside the app; in development it is a sibling folder
    const relayModulePath = [
      path.join(__dirname, 'relay-server', 'server.js'),
      path.join(__dirname, '..', 'relay-server', 'server.js')
    ].find((p) => fs.existsSync(p));
    if (!relayModulePath) {
      return { running: false, error: 'Relay server module not found in workspace.' };
    }
    const { createServer } = require(relayModulePath);
    const { server, wss } = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(localRelayPort, '0.0.0.0', () => resolve());
    });
    localRelayInstance = server;
    localRelayInstance.disconnectAll = () => wss.clients.forEach((client) => client.terminate());
    return { running: true, port: localRelayPort, ips: getLocalIps() };
  } catch (err) {
    return { running: false, error: err.message || String(err) };
  }
}

async function stopLocalRelay() {
  if (!localRelayInstance) return { running: false };
  await new Promise((resolve) => {
    localRelayInstance.close(() => resolve());
    localRelayInstance.disconnectAll(); // close() waits for open connections
  });
  localRelayInstance = null;
  return { running: false };
}

function createTray() {
  const iconPath = getIconPath();
  let trayIcon;
  if (iconPath) {
    trayIcon = nativeImage.createFromPath(iconPath).resize({ width: 22, height: 22 });
  } else {
    trayIcon = nativeImage.createEmpty();
  }
  tray = new Tray(trayIcon);
  tray.setToolTip('Remo');
  const cfg = loadConfig();
  const contextMenu = Menu.buildFromTemplate([
    {
      label: `Remo (ID: ${cfg.deviceId})`,
      enabled: false
    },
    { type: 'separator' },
    {
      label: 'Open Remo',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
        }
      }
    },
    {
      label: 'Copy Device ID',
      click: () => {
        const latest = loadConfig();
        clipboard.writeText(latest.deviceId);
      }
    },
    {
      label: 'Settings',
      click: () => {
        if (mainWindow) {
          mainWindow.show();
          mainWindow.focus();
          mainWindow.webContents.send('ui:show-tab', 'settings');
        }
      }
    },
    { type: 'separator' },
    {
      label: 'Quit Remo',
      click: () => {
        isQuitting = true;
        app.quit();
      }
    }
  ]);
  tray.setContextMenu(contextMenu);
  tray.on('double-click', () => {
    if (mainWindow) {
      mainWindow.show();
      mainWindow.focus();
    }
  });
}

function createWindow() {
  const startHidden = process.argv.includes('--hidden');
  mainWindow = new BrowserWindow({
    width: 1120,
    height: 740,
    minWidth: 860,
    minHeight: 600,
    show: !startHidden,
    backgroundColor: '#17191c',
    title: 'Remo',
    icon: getIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // Remo must keep streaming while hidden in the tray
      backgroundThrottling: false
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));

  mainWindow.on('close', (event) => {
    const cfg = loadConfig();
    if (!isQuitting && cfg.minimizeToTray) {
      event.preventDefault();
      mainWindow.hide();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function registerIpcHandlers() {
  ipcMain.handle('config:get', () => sanitizeConfigForRenderer(loadConfig()));

  ipcMain.handle('config:save', (_e, partial) => {
    const cfg = loadConfig();
    const updated = {
      ...cfg,
      deviceName: typeof partial.deviceName === 'string' ? partial.deviceName.trim().slice(0, 64) || cfg.deviceName : cfg.deviceName,
      relayUrl: typeof partial.relayUrl === 'string' ? partial.relayUrl.trim() : cfg.relayUrl,
      autoStartLocalRelay: typeof partial.autoStartLocalRelay === 'boolean' ? partial.autoStartLocalRelay : cfg.autoStartLocalRelay,
      minimizeToTray: typeof partial.minimizeToTray === 'boolean' ? partial.minimizeToTray : cfg.minimizeToTray,
      unattendedEnabled: typeof partial.unattendedEnabled === 'boolean' ? partial.unattendedEnabled : cfg.unattendedEnabled,
      allowRemoteUnlock: typeof partial.allowRemoteUnlock === 'boolean' ? partial.allowRemoteUnlock : cfg.allowRemoteUnlock,
      defaultPermissions: partial.defaultPermissions ? { ...DEFAULT_PERMISSIONS, ...partial.defaultPermissions } : cfg.defaultPermissions,
      unattendedPermissions: partial.unattendedPermissions ? { ...DEFAULT_PERMISSIONS, ...partial.unattendedPermissions } : cfg.unattendedPermissions,
      iceServers: Array.isArray(partial.iceServers) && partial.iceServers.length ? partial.iceServers : cfg.iceServers,
      recentDevices: Array.isArray(partial.recentDevices) ? partial.recentDevices.slice(0, 12) : cfg.recentDevices,
      accessHistory: Array.isArray(partial.accessHistory) ? partial.accessHistory.slice(0, 50) : cfg.accessHistory,
      theme: ['system', 'light', 'dark'].includes(partial.theme) ? partial.theme : cfg.theme
    };
    saveConfig(updated);
    return sanitizeConfigForRenderer(updated);
  });

  ipcMain.handle('password:set', (_e, password) => {
    const clean = String(password || '').trim();
    if (clean.length < 8) {
      return { ok: false, error: 'Password must be at least 8 characters.' };
    }
    const cfg = loadConfig();
    const salt = crypto.randomBytes(16).toString('hex');
    cfg.passwordSalt = salt;
    cfg.passwordHash = hashPassword(clean, salt);
    cfg.unattendedEnabled = true;
    saveConfig(cfg);
    return { ok: true, hasPassword: true, unattendedEnabled: true };
  });

  ipcMain.handle('password:clear', () => {
    const cfg = loadConfig();
    cfg.passwordSalt = null;
    cfg.passwordHash = null;
    cfg.unattendedEnabled = false;
    saveConfig(cfg);
    return { ok: true, hasPassword: false, unattendedEnabled: false };
  });

  // Slow down guessing: 5 wrong passwords lock unattended login, doubling from 1 minute to 1 hour.
  // The limit is global because a caller can change its device ID freely.
  let failedLogins = 0;
  let loginLockedUntil = 0;

  ipcMain.handle('password:verify', (_e, password) => {
    if (Date.now() < loginLockedUntil) return false;
    const cfg = loadConfig();
    if (!cfg.unattendedEnabled || !cfg.passwordSalt || !cfg.passwordHash) {
      return false;
    }
    const candidate = hashPassword(String(password || ''), cfg.passwordSalt);
    try {
      const ok = crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(cfg.passwordHash, 'hex'));
      failedLogins = ok ? 0 : failedLogins + 1;
      if (failedLogins >= 5) {
        loginLockedUntil = Date.now() + Math.min(60, 2 ** (failedLogins - 5)) * 60000;
      }
      return ok;
    } catch {
      return false;
    }
  });

  let activeDisplayId = null;
  let waylandPortalProc = null;
  let waylandPortalReady = false;
  // While the user picks other displays, the new helper waits here and the old one keeps
  // sharing. The remote side therefore still sees the desktop and can use the dialog.
  let waylandPortalCandidate = null;

  function resolveWaylandHelperPath() {
    const unpacked = path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'wayland-portal-helper.py');
    if (fs.existsSync(unpacked)) return unpacked;
    const local = path.join(__dirname, 'wayland-portal-helper.py');
    if (fs.existsSync(local)) return local;
    return null;
  }

  function isWaylandPortalAvailable() {
    if (!isWayland || !resolveWaylandHelperPath()) return false;
    const check = [
      'import gi',
      "gi.require_version('Gst','1.0')",
      'from gi.repository import Gio, GLib, Gst',
      'Gst.init(None)',
      "need = ('pipewiresrc','videorate','videoconvert','videoscale','jpegenc','appsink')",
      'raise SystemExit(0 if all(Gst.ElementFactory.find(n) for n in need) else 1)'
    ].join('\n');
    try {
      execFileSync('python3', ['-c', check], { stdio: 'ignore', timeout: 15000, env: systemEnv() });
      return true;
    } catch {
      return false;
    }
  }

  const waylandPortalAvailable = isWaylandPortalAvailable();

  // GNOME and KDE can control the pointer and keyboard through the portal. Sway, Hyprland
  // and similar desktops only share the screen; there InputController does the input.
  function hasRemoteDesktopPortal() {
    try {
      execFileSync(
        'python3',
        [
          '-c',
          [
            'from gi.repository import Gio, GLib',
            'b = Gio.bus_get_sync(Gio.BusType.SESSION, None)',
            "a = GLib.Variant('(ss)', ('org.freedesktop.portal.RemoteDesktop', 'version'))",
            "b.call_sync('org.freedesktop.portal.Desktop', '/org/freedesktop/portal/desktop', 'org.freedesktop.DBus.Properties', 'Get', a, None, 0, 5000, None)"
          ].join('\n')
        ],
        { stdio: 'ignore', timeout: 8000, env: systemEnv() }
      );
      return true;
    } catch {
      return false;
    }
  }
  const portalControlsInput = waylandPortalAvailable && hasRemoteDesktopPortal();
  let portalStreams = [];
  let portalDevices = 0;

  // Lets the fallback input tool aim at the display that is being shared
  function matchPortalDisplay(streamIndex) {
    const position = portalStreams[Number(streamIndex || 0)]?.position;
    const match = position && screen.getAllDisplays().find((d) => d.bounds.x === position[0] && d.bounds.y === position[1]);
    activeDisplayId = match ? String(match.id) : null;
  }

  function sendWaylandPortalCmd(obj) {
    if (!waylandPortalProc || !waylandPortalProc.stdin || waylandPortalProc.killed) return false;
    try {
      waylandPortalProc.stdin.write(JSON.stringify(obj) + '\n');
      return true;
    } catch {
      return false;
    }
  }

  function stopWaylandPortal() {
    waylandPortalReady = false;
    const proc = waylandPortalProc;
    if (!proc) return;
    waylandPortalProc = null;
    try {
      proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n');
    } catch {
      // ignore
    }
    const running = () => proc.exitCode === null && proc.signalCode === null;
    setTimeout(() => running() && proc.kill('SIGTERM'), 300);
    setTimeout(() => running() && proc.kill('SIGKILL'), 2000);
  }
  stopWaylandPortalFn = stopWaylandPortal;

  function pauseWaylandPortal() {
    if (!waylandPortalProc || !waylandPortalReady) return false;
    return sendWaylandPortalCmd({ cmd: 'pause' });
  }

  function sendPortalEvent(msg) {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('wayland-portal:event', msg);
    }
  }

  // The desktop drops the share when it locks, slightly before it reports the lock. That is
  // not the user ending the share, so the remote session must survive it.
  async function reportPortalStopped() {
    for (let i = 0; i < 4 && lockTimer; i++) {
      await checkLock();
      if (locked) return;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!waylandPortalProc) sendPortalEvent({ type: 'stopped' });
  }

  // --- Lock screen, watched only while someone is connected ---
  let lockTimer = null;
  let locked = false;
  let sleepBlocker = null;

  async function readLocked() {
    if (process.platform === 'linux') return isDesktopLocked();
    return powerMonitor.getSystemIdleState(1) === 'locked';
  }

  function lockInfo() {
    return {
      locked,
      supportsUnlock: process.platform === 'linux',
      canUnlock: process.platform === 'linux' && loadConfig().allowRemoteUnlock,
      // X11 keeps showing the real lock screen, which the viewer can type into
      hidesScreen: process.platform !== 'linux' || isWayland
    };
  }

  async function checkLock() {
    const now = await readLocked();
    if (now === locked || !lockTimer) return;
    locked = now;
    if (locked) {
      unlockedByRemo = false;
      // Wayland ended this share already; the next one has to start fresh
      if (waylandPortalCandidate) waylandPortalCandidate.kill();
      stopWaylandPortal();
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('lock:changed', lockInfo());
  }

  ipcMain.handle('lock:watch', async (_e, enabled) => {
    clearInterval(lockTimer);
    lockTimer = null;
    if (sleepBlocker !== null) powerSaveBlocker.stop(sleepBlocker);
    sleepBlocker = null;
    if (!enabled) {
      if (unlockedByRemo) await setDesktopLocked(true);
      unlockedByRemo = false;
      return null;
    }
    // Without this the idle timer could lock the screen in the middle of a session
    sleepBlocker = powerSaveBlocker.start('prevent-display-sleep');
    lockTimer = setInterval(checkLock, 1000);
    locked = await readLocked();
    return lockInfo();
  });

  ipcMain.handle('lock:unlock', async () => {
    if (!lockTimer || !lockInfo().canUnlock) return { ok: false, error: 'Remote unlock is turned off on that PC.' };
    if (!(await readLocked())) return { ok: true };
    if (await setDesktopLocked(false)) {
      for (let i = 0; i < 20; i++) {
        if (!(await readLocked())) {
          unlockedByRemo = true;
          // The viewer left while this was running
          if (!lockTimer) {
            unlockedByRemo = false;
            await setDesktopLocked(true);
          }
          await checkLock();
          return { ok: true };
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    return { ok: false, error: 'The desktop on that PC refused to unlock.' };
  });

  // forcePicker: show the system picker even though a saved permission exists
  function startWaylandPortal(forcePicker = false) {
    if (waylandPortalProc && (!forcePicker || !waylandPortalReady)) {
      // Reuse the approved session. If the dialog is still open, wait for it
      // instead of opening a second one.
      if (waylandPortalReady) sendWaylandPortalCmd({ cmd: 'resume' });
      return { ok: true };
    }
    if (waylandPortalCandidate) return { ok: true }; // the dialog is already open
    const helperPath = resolveWaylandHelperPath();
    if (!helperPath) {
      return { ok: false, error: 'wayland-portal-helper.py not found.' };
    }
    const cfg = loadConfig();
    const args = [helperPath];
    if (cfg.waylandRestoreToken && !forcePicker) {
      args.push(`--restore-token=${cfg.waylandRestoreToken}`);
    }
    const proc = spawn('python3', args, { stdio: ['pipe', 'pipe', 'inherit'], env: systemEnv() });
    if (waylandPortalProc) waylandPortalCandidate = proc;
    else waylandPortalProc = proc;
    // A replaced helper can still emit events; they must not touch the current one.
    const isCurrent = () => waylandPortalProc === proc;
    const isCandidate = () => waylandPortalCandidate === proc;
    const onGone = () => {
      if (isCandidate()) {
        waylandPortalCandidate = null;
        sendPortalEvent({ type: 'picker-cancelled' });
        return;
      }
      if (!isCurrent()) return;
      waylandPortalReady = false;
      waylandPortalProc = null;
      reportPortalStopped();
    };

    let buf = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const line of lines) {
        if (!isCurrent() && !isCandidate()) return;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (isCandidate()) {
          if (msg.type !== 'ready') continue; // a cancelled dialog is reported by onGone
          stopWaylandPortal();
          waylandPortalCandidate = null;
          waylandPortalProc = proc;
        }
        if (msg.type === 'ready') {
          waylandPortalReady = true;
          portalStreams = msg.streams || [];
          portalDevices = Number(msg.devices) || 0;
          matchPortalDisplay(msg.activeStreamIndex);
          msg.totalDisplays = screen.getAllDisplays().length;
          if (msg.restoreToken) {
            const cur = loadConfig();
            if (cur.waylandRestoreToken !== msg.restoreToken) {
              saveConfig({ ...cur, waylandRestoreToken: msg.restoreToken });
            }
          }
          // Never hand the token to the page
          msg.permissionSaved = Boolean(msg.restoreToken);
          delete msg.restoreToken;
        }
        if (msg.type === 'stream-changed') matchPortalDisplay(msg.activeStreamIndex);
        sendPortalEvent(msg);
      }
    });
    proc.stdin.on('error', () => {});
    proc.on('error', onGone);
    proc.on('exit', onGone);
    return { ok: true };
  }

  // A request that arrives while Remo sits in the tray would otherwise go unseen
  ipcMain.handle('window:request-attention', (_e, title, body) => {
    if (!mainWindow) return;
    if (Notification.isSupported()) {
      new Notification({ title: String(title).slice(0, 100), body: String(body).slice(0, 200), icon: getIconPath() }).show();
    }
    mainWindow.show();
    mainWindow.focus();
    mainWindow.flashFrame(true);
  });

  ipcMain.handle('system:diagnostics', () => {
    const diag = inputController.getDiagnostics();
    if (portalControlsInput) {
      // The portal handles input itself, so ydotool is not needed
      Object.assign(diag, { inputBackend: 'wayland-portal', inputReady: true, hints: [] });
    } else if (isWayland && !waylandPortalAvailable) {
      // Without the helper it is unknown whether the portal could control input, so skip that hint
      diag.hints = [`Remo asks to share the screen on every connection until you run this and restart it: ${installHint('capture')}`];
    }
    const cfg = loadConfig();
    return {
      ...diag,
      localIps: getLocalIps(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      appVersion: app.getVersion(),
      waylandPipeWireEnabled: isWayland,
      waylandPortalAvailable,
      displayCount: screen.getAllDisplays().length,
      hasWaylandRestoreToken: Boolean(cfg.waylandRestoreToken)
    };
  });

  ipcMain.handle('wayland-portal:start', (_e, forcePicker) => startWaylandPortal(forcePicker === true));
  ipcMain.handle('wayland-portal:pause', () => pauseWaylandPortal());
  ipcMain.handle('wayland-portal:stop', () => {
    stopWaylandPortal();
    return true;
  });
  ipcMain.handle('wayland-portal:switch-stream', (_e, streamIndex) => {
    return sendWaylandPortalCmd({ cmd: 'switch_stream', streamIndex: Number(streamIndex || 0) });
  });

  function getActiveDisplay() {
    if (activeDisplayId) {
      const match = screen.getAllDisplays().find((d) => String(d.id) === String(activeDisplayId));
      if (match) return match;
    }
    return screen.getPrimaryDisplay();
  }

  ipcMain.handle('screen:sources', async () => {
    const primary = screen.getPrimaryDisplay();
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 320, height: 180 }
    });
    const mapped = sources.map((s) => ({
      id: s.id,
      name: s.name,
      display_id: s.display_id,
      isPrimary: String(s.display_id) === String(primary.id),
      thumbnail: s.thumbnail.toDataURL()
    }));
    // Always put Primary / Screen 1 first so default selection is Screen 1
    mapped.sort((a, b) => Number(b.isPrimary) - Number(a.isPrimary));
    return mapped.map((s, idx) => ({
      ...s,
      index: idx + 1
    }));
  });

  ipcMain.handle('screen:set-active-display', (_e, displayId) => {
    activeDisplayId = displayId ? String(displayId) : null;
    return true;
  });

  ipcMain.handle('screen:bounds', () => {
    const display = getActiveDisplay();
    return {
      width: display.size.width,
      height: display.size.height,
      scaleFactor: display.scaleFactor,
      x: display.bounds.x,
      y: display.bounds.y
    };
  });

  ipcMain.on('input:event', (_e, event) => {
    if (waylandPortalReady && waylandPortalProc && portalDevices) {
      sendWaylandPortalCmd({ cmd: 'input', event });
      return;
    }
    const display = getActiveDisplay();
    inputController.handleEvent(event, {
      width: display.size.width,
      height: display.size.height,
      x: display.bounds.x,
      y: display.bounds.y
    });
  });

  ipcMain.handle('clipboard:read', () => clipboard.readText());
  ipcMain.handle('clipboard:write', (_e, text) => {
    clipboard.writeText(String(text ?? ''));
    return true;
  });

  ipcMain.handle('system:action', (_e, action) => {
    return new Promise((resolve) => {
      if (process.platform === 'win32') {
        if (action === 'lock') {
          execFile('rundll32.exe', ['user32.dll,LockWorkStation'], () => resolve({ ok: true }));
        } else if (action === 'restart') {
          execFile('shutdown', ['/r', '/t', '5'], () => resolve({ ok: true }));
        } else if (action === 'shutdown') {
          execFile('shutdown', ['/s', '/t', '5'], () => resolve({ ok: true }));
        } else {
          resolve({ ok: false, error: 'Unknown action' });
        }
        return;
      }

      if (process.platform === 'linux') {
        if (action === 'lock') {
          setDesktopLocked(true).then((ok) => resolve({ ok }));
        } else if (action === 'restart') {
          execFile('systemctl', ['reboot'], () => resolve({ ok: true }));
        } else if (action === 'shutdown') {
          execFile('systemctl', ['poweroff'], () => resolve({ ok: true }));
        } else {
          resolve({ ok: false, error: 'Unknown action' });
        }
        return;
      }

      resolve({ ok: false, error: 'Unsupported platform' });
    });
  });

  ipcMain.handle('file:choose-read', async () => {
    const res = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile']
    });
    if (res.canceled || !res.filePaths.length) return null;
    const filePath = res.filePaths[0];
    const stat = fs.statSync(filePath);
    if (stat.size > 25 * 1024 * 1024) {
      return { error: 'Max file size per transfer is 25 MB.' };
    }
    const buffer = fs.readFileSync(filePath);
    return {
      name: path.basename(filePath),
      size: stat.size,
      base64Data: buffer.toString('base64')
    };
  });

  ipcMain.handle('file:save', async (_e, { name, base64Data }) => {
    const safeName = path.basename(String(name || 'received-file'));
    const downloadsDir = app.getPath('downloads');
    const saveRes = await dialog.showSaveDialog(mainWindow, {
      defaultPath: path.join(downloadsDir, safeName)
    });
    if (saveRes.canceled || !saveRes.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(saveRes.filePath, Buffer.from(base64Data, 'base64'));
    return { ok: true, path: saveRes.filePath };
  });

  ipcMain.handle('autostart:set', (_e, enabled) => ({ ok: setAutoStart(enabled), enabled: getAutoStart() }));
  ipcMain.handle('autostart:get', () => ({ enabled: getAutoStart() }));
  ipcMain.handle('shell:open-external', (_e, url) => {
    if (/^https?:\/\//i.test(String(url))) return shell.openExternal(url);
    return undefined;
  });
  ipcMain.handle('relay:start-local', () => startLocalRelay());
  ipcMain.handle('relay:stop-local', () => stopLocalRelay());
  // Everything two PCs of the same person need to reach each other from any network
  let networkSetupRunning = false;
  ipcMain.handle('network:setup', async () => {
    if (networkSetupRunning) return { ok: false, error: 'Setup is already running.' };
    networkSetupRunning = true;
    try {
      const { ip, relayIp } = await setUpTailnet({
        port: localRelayPort,
        prepared: loadConfig().networkPrepared,
        onStep: (text) => mainWindow?.webContents.send('network:step', text),
        openUrl: (url) => shell.openExternal(url)
      });
      saveConfig({ ...loadConfig(), networkPrepared: true });
      // If both PCs run a relay, the lower address wins, so that both sides agree
      const usePeer = relayIp && !(localRelayInstance && ip < relayIp);
      if (usePeer) {
        await stopLocalRelay();
      } else {
        const relay = await startLocalRelay();
        if (!relay.running) throw new Error(`The relay could not start: ${relay.error}`);
      }
      setAutoStart(true);
      saveConfig({
        ...loadConfig(),
        relayUrl: `ws://${usePeer ? relayIp : '127.0.0.1'}:${localRelayPort}`,
        autoStartLocalRelay: !usePeer
      });
      return { ok: true, isRelay: !usePeer };
    } catch (err) {
      return { ok: false, error: err.message };
    } finally {
      networkSetupRunning = false;
    }
  });

  ipcMain.handle('relay:status', () => ({
    running: Boolean(localRelayInstance),
    port: localRelayPort,
    ips: getLocalIps()
  }));
}

const singleInstanceLock = app.requestSingleInstanceLock();
if (!singleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // The default menu would act on Ctrl+W / Ctrl+R / Ctrl+Q instead of sending them to the remote PC
    if (process.platform !== 'darwin') Menu.setApplicationMenu(null);
    inputController = new InputController();
    registerIpcHandlers();
    migrateLinuxAutostart();

    const cfg = loadConfig();
    if (cfg.autoStartLocalRelay) {
      await startLocalRelay();
    }

    createWindow();
    createTray();
    watchNetwork();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', async (event) => {
    isQuitting = true;
    if (unlockedByRemo) {
      // Leaving now could end the process before the lock command has run
      event.preventDefault();
      unlockedByRemo = false;
      await setDesktopLocked(true);
      app.quit();
      return;
    }
    if (stopWaylandPortalFn) stopWaylandPortalFn();
    if (inputController) inputController.dispose();
    if (localRelayInstance) await stopLocalRelay();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && isQuitting) {
      app.quit();
    }
  });
}
