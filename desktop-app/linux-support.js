const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

// Package names differ per distribution family. "capture" is what the Wayland helper needs.
const FAMILIES = {
  apt: {
    ids: ['debian', 'ubuntu'],
    install: 'sudo apt install',
    capture:
      'python3-gi gir1.2-gstreamer-1.0 gir1.2-gst-plugins-base-1.0 gstreamer1.0-pipewire gstreamer1.0-plugins-base gstreamer1.0-plugins-good'
  },
  dnf: {
    ids: ['fedora', 'rhel', 'centos'],
    install: 'sudo dnf install',
    capture: 'python3-gobject gstreamer1 gstreamer1-plugins-base gstreamer1-plugins-good pipewire-gstreamer'
  },
  pacman: {
    ids: ['arch'],
    install: 'sudo pacman -S',
    capture: 'python-gobject gst-plugins-base gst-plugins-good gst-plugin-pipewire'
  },
  zypper: {
    ids: ['suse', 'opensuse'],
    install: 'sudo zypper install',
    capture:
      'python3-gobject typelib-1_0-Gst-1_0 gstreamer-plugins-base gstreamer-plugins-good gstreamer-plugin-pipewire'
  }
};

function detectFamily(osRelease) {
  const value = (name) => (new RegExp(`^${name}="?([^"\\n]*)"?$`, 'm').exec(osRelease) || [])[1] || '';
  const ids = `${value('ID')} ${value('ID_LIKE')}`.toLowerCase().split(/\s+/);
  return Object.values(FAMILIES).find((f) => ids.some((id) => f.ids.includes(id) || (id && id.startsWith('opensuse') && f.ids.includes('opensuse')))) || null;
}

function readOsRelease() {
  for (const file of ['/etc/os-release', '/usr/lib/os-release']) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch {
      // try the next one
    }
  }
  return '';
}

// kind: 'capture', or the name of a tool that has the same package name everywhere
function installHint(kind, osRelease = readOsRelease()) {
  const family = detectFamily(osRelease);
  if (kind !== 'capture') return family ? `${family.install} ${kind}` : `install the ${kind} package`;
  return family
    ? `${family.install} ${family.capture}`
    : 'install PyGObject for Python 3, the GStreamer base and good plugins, and the PipeWire plugin for GStreamer';
}

// Compositors started from a text console leave XDG_SESSION_TYPE as "tty"
function sessionType(env = process.env) {
  if (env.XDG_SESSION_TYPE === 'wayland' || env.XDG_SESSION_TYPE === 'x11') return env.XDG_SESSION_TYPE;
  if (env.WAYLAND_DISPLAY) return 'wayland';
  return env.DISPLAY ? 'x11' : 'unknown';
}

// An AppImage points library paths at its own files, which breaks the system's Python
function systemEnv(env = process.env) {
  const clean = { ...env };
  if (!env.APPDIR) return clean;
  for (const name of ['LD_LIBRARY_PATH', 'PATH', 'XDG_DATA_DIRS', 'GSETTINGS_SCHEMA_DIR']) {
    if (!clean[name]) continue;
    const kept = clean[name].split(':').filter((dir) => dir && !dir.startsWith(env.APPDIR));
    if (kept.length) clean[name] = kept.join(':');
    else delete clean[name];
  }
  return clean;
}

function ydotoolDaemonRunning(env = process.env) {
  return [
    env.YDOTOOL_SOCKET,
    env.XDG_RUNTIME_DIR && path.join(env.XDG_RUNTIME_DIR, '.ydotool_socket'),
    '/tmp/.ydotool_socket'
  ].some((file) => file && fs.existsSync(file));
}

// Resolves to the output, or null when the command fails
function loginctl(...args) {
  return new Promise((resolve) => {
    execFile('loginctl', ['--no-ask-password', ...args], { timeout: 5000, env: systemEnv() }, (err, stdout) =>
      resolve(err ? null : stdout.trim())
    );
  });
}

// Remo usually runs under the user's service manager, outside the login session, so it has
// to look up which session owns the desktop
async function desktopSession() {
  return (await loginctl('show-user', String(process.getuid()), '-p', 'Display', '--value')) || process.env.XDG_SESSION_ID || null;
}

async function isDesktopLocked() {
  const id = await desktopSession();
  return Boolean(id) && (await loginctl('show-session', id, '-p', 'LockedHint', '--value')) === 'yes';
}

// logind lets a user lock and unlock their own session without another password
async function setDesktopLocked(locked) {
  const id = await desktopSession();
  return Boolean(id) && (await loginctl(locked ? 'lock-session' : 'unlock-session', id)) !== null;
}

module.exports = { installHint, sessionType, systemEnv, ydotoolDaemonRunning, isDesktopLocked, setDesktopLocked };
