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
  shell
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const crypto = require('crypto');
const { execFile, execFileSync, spawn } = require('child_process');
const { InputController } = require('./input-control');

const isWayland = process.platform === 'linux' && process.env.XDG_SESSION_TYPE === 'wayland';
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
    passwordSalt: null,
    passwordHash: null,
    waylandRestoreToken: null,
    defaultPermissions: { ...DEFAULT_PERMISSIONS },
    unattendedPermissions: { ...DEFAULT_PERMISSIONS, system: false },
    iceServers: DEFAULT_ICE_SERVERS,
    recentDevices: []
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
  return path.join(configHome, 'autostart', 'remo.desktop');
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

async function startLocalRelay() {
  if (localRelayInstance) {
    return { running: true, port: localRelayPort, ips: getLocalIps() };
  }
  try {
    const relayModulePath = path.join(__dirname, '..', 'relay-server', 'server.js');
    if (!fs.existsSync(relayModulePath)) {
      return { running: false, error: 'Relay server module not found in workspace.' };
    }
    const { createServer } = require(relayModulePath);
    const { server } = createServer();
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(localRelayPort, '0.0.0.0', () => resolve());
    });
    localRelayInstance = server;
    return { running: true, port: localRelayPort, ips: getLocalIps() };
  } catch (err) {
    return { running: false, error: err.message || String(err) };
  }
}

async function stopLocalRelay() {
  if (!localRelayInstance) return { running: false };
  await new Promise((resolve) => {
    localRelayInstance.close(() => resolve());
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
  tray.setToolTip('Remo — Remote Desktop');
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
    backgroundColor: '#0b1120',
    title: 'Remo — Remote Desktop',
    icon: getIconPath(),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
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
      defaultPermissions: partial.defaultPermissions ? { ...DEFAULT_PERMISSIONS, ...partial.defaultPermissions } : cfg.defaultPermissions,
      unattendedPermissions: partial.unattendedPermissions ? { ...DEFAULT_PERMISSIONS, ...partial.unattendedPermissions } : cfg.unattendedPermissions,
      iceServers: Array.isArray(partial.iceServers) && partial.iceServers.length ? partial.iceServers : cfg.iceServers,
      recentDevices: Array.isArray(partial.recentDevices) ? partial.recentDevices.slice(0, 12) : cfg.recentDevices
    };
    saveConfig(updated);
    return sanitizeConfigForRenderer(updated);
  });

  ipcMain.handle('password:set', (_e, password) => {
    const clean = String(password || '').trim();
    if (clean.length < 4) {
      return { ok: false, error: 'Password must be at least 4 characters.' };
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

  ipcMain.handle('password:verify', (_e, password) => {
    const cfg = loadConfig();
    if (!cfg.unattendedEnabled || !cfg.passwordSalt || !cfg.passwordHash) {
      return false;
    }
    const candidate = hashPassword(String(password || ''), cfg.passwordSalt);
    try {
      return crypto.timingSafeEqual(Buffer.from(candidate, 'hex'), Buffer.from(cfg.passwordHash, 'hex'));
    } catch {
      return false;
    }
  });

  let waylandPortalProc = null;
  let waylandPortalReady = false;
  let waylandPortalBuf = '';

  function resolveWaylandHelperPath() {
    const unpacked = path.join(__dirname.replace('app.asar', 'app.asar.unpacked'), 'wayland-portal-helper.py');
    if (fs.existsSync(unpacked)) return unpacked;
    const local = path.join(__dirname, 'wayland-portal-helper.py');
    if (fs.existsSync(local)) return local;
    return null;
  }

  function isWaylandPortalAvailable() {
    if (!isWayland) return false;
    const helperPath = resolveWaylandHelperPath();
    if (!helperPath) return false;
    try {
      execFileSync('python3', ['-c', "import gi; gi.require_version('Gst','1.0'); from gi.repository import Gio, GLib, Gst"], {
        stdio: 'ignore'
      });
      return true;
    } catch {
      return false;
    }
  }

  const waylandPortalAvailable = isWaylandPortalAvailable();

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
    if (!waylandPortalProc) return;
    const proc = waylandPortalProc;
    waylandPortalProc = null;
    waylandPortalBuf = '';
    try {
      proc.stdin.write(JSON.stringify({ cmd: 'stop' }) + '\n');
    } catch {
      // ignore
    }
    setTimeout(() => {
      try {
        if (!proc.killed) proc.kill('SIGTERM');
      } catch {
        // ignore
      }
    }, 300);
  }
  stopWaylandPortalFn = stopWaylandPortal;

  function pauseWaylandPortal() {
    if (!waylandPortalProc || !waylandPortalReady) return false;
    return sendWaylandPortalCmd({ cmd: 'pause' });
  }

  function startWaylandPortal() {
    // Reuse the active portal session if already approved — zero repeat popup!
    if (waylandPortalProc && waylandPortalReady && !waylandPortalProc.killed) {
      sendWaylandPortalCmd({ cmd: 'resume' });
      return { ok: true, resumed: true };
    }
    stopWaylandPortal();
    const helperPath = resolveWaylandHelperPath();
    if (!helperPath) {
      return { ok: false, error: 'wayland-portal-helper.py not found.' };
    }
    const cfg = loadConfig();
    const args = [helperPath];
    if (cfg.waylandRestoreToken) {
      args.push(`--restore-token=${cfg.waylandRestoreToken}`);
    }
    waylandPortalBuf = '';
    waylandPortalReady = false;
    waylandPortalProc = spawn('python3', args, {
      stdio: ['pipe', 'pipe', 'pipe']
    });
    waylandPortalProc.stdout.on('data', (chunk) => {
      waylandPortalBuf += chunk.toString('utf8');
      let nl;
      while ((nl = waylandPortalBuf.indexOf('\n')) !== -1) {
        const line = waylandPortalBuf.slice(0, nl).trim();
        waylandPortalBuf = waylandPortalBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === 'ready') {
          waylandPortalReady = true;
          if (msg.restoreToken) {
            const cur = loadConfig();
            if (cur.waylandRestoreToken !== msg.restoreToken) {
              saveConfig({ ...cur, waylandRestoreToken: msg.restoreToken });
            }
          }
        } else if (msg.type === 'error') {
          waylandPortalReady = false;
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('wayland-portal:event', msg);
        }
      }
    });
    waylandPortalProc.on('exit', () => {
      waylandPortalReady = false;
      waylandPortalProc = null;
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('wayland-portal:event', { type: 'stopped' });
      }
    });
    return { ok: true };
  }

  ipcMain.handle('system:diagnostics', () => {
    const diag = inputController.getDiagnostics();
    const cfg = loadConfig();
    return {
      ...diag,
      localIps: getLocalIps(),
      electronVersion: process.versions.electron,
      nodeVersion: process.versions.node,
      appVersion: app.getVersion(),
      waylandPipeWireEnabled: isWayland,
      waylandPortalAvailable,
      hasWaylandRestoreToken: Boolean(cfg.waylandRestoreToken)
    };
  });

  ipcMain.handle('wayland-portal:start', () => startWaylandPortal());
  ipcMain.handle('wayland-portal:pause', () => pauseWaylandPortal());
  ipcMain.handle('wayland-portal:stop', () => {
    stopWaylandPortal();
    return true;
  });
  ipcMain.handle('wayland-portal:switch-stream', (_e, streamIndex) => {
    return sendWaylandPortalCmd({ cmd: 'switch_stream', streamIndex: Number(streamIndex || 0) });
  });
  ipcMain.handle('wayland-portal:reset-token', () => {
    const cfg = loadConfig();
    saveConfig({ ...cfg, waylandRestoreToken: null });
    return true;
  });

  let activeDisplayId = null;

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
    if (waylandPortalReady && waylandPortalProc) {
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
          execFile('loginctl', ['lock-session'], () => resolve({ ok: true }));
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
  ipcMain.handle('shell:open-external', (_e, url) => shell.openExternal(url));
  ipcMain.handle('relay:start-local', () => startLocalRelay());
  ipcMain.handle('relay:stop-local', () => stopLocalRelay());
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
    inputController = new InputController();
    registerIpcHandlers();

    const cfg = loadConfig();
    if (cfg.autoStartLocalRelay) {
      await startLocalRelay();
    }

    createWindow();
    createTray();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on('before-quit', async () => {
    isQuitting = true;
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
