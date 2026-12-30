const test = require('node:test');
const assert = require('node:assert');
const { installHint, sessionType, systemEnv } = require('../linux-support');

test('install commands match the distribution', () => {
  assert.match(installHint('capture', 'ID=ubuntu\nID_LIKE=debian\n'), /^sudo apt install python3-gi/);
  assert.match(installHint('capture', 'NAME="Linux Mint"\nID=linuxmint\nID_LIKE="ubuntu debian"\n'), /^sudo apt/);
  assert.match(installHint('capture', 'ID=fedora\n'), /^sudo dnf install/);
  assert.match(installHint('capture', 'ID="rocky"\nID_LIKE="rhel centos fedora"\n'), /^sudo dnf/);
  assert.match(installHint('capture', 'ID=manjaro\nID_LIKE=arch\n'), /^sudo pacman -S/);
  assert.match(installHint('capture', 'ID="opensuse-tumbleweed"\nID_LIKE="opensuse suse"\n'), /^sudo zypper/);
  assert.equal(installHint('xdotool', 'ID=nixos\n'), 'install the xdotool package');
});

test('session type is found for compositors started from a console', () => {
  assert.equal(sessionType({ XDG_SESSION_TYPE: 'tty', WAYLAND_DISPLAY: 'wayland-1', DISPLAY: ':0' }), 'wayland');
  assert.equal(sessionType({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0' }), 'x11');
  assert.equal(sessionType({ DISPLAY: ':0' }), 'x11');
});

test('AppImage library paths are hidden from system tools', () => {
  const env = systemEnv({ APPDIR: '/tmp/.mount_x', LD_LIBRARY_PATH: '/tmp/.mount_x/usr/lib', PATH: '/tmp/.mount_x:/usr/bin' });
  assert.equal(env.LD_LIBRARY_PATH, undefined);
  assert.equal(env.PATH, '/usr/bin');
});
