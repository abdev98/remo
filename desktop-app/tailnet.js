const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { execFile, spawn } = require('child_process');
const { systemEnv } = require('./linux-support');

const isWindows = process.platform === 'win32';
const WINDOWS_CLI = path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Tailscale', 'tailscale.exe');

// The only steps that need administrator rights, so the system asks for the password once.
// $1 is the user who may then control Tailscale, $2 the relay port.
const ROOT_SCRIPT = `
set -e
if ! command -v tailscale >/dev/null; then
  dir=$(mktemp -d)
  trap 'rm -rf "$dir"' EXIT
  if command -v curl >/dev/null; then curl -fsSL https://tailscale.com/install.sh -o "$dir/install.sh"
  else wget -qO "$dir/install.sh" https://tailscale.com/install.sh; fi
  if ! sh "$dir/install.sh"; then
    # The installer stops when any other apt source on this PC is broken, such as a PPA without
    # packages for this release. By then it has added its own source, so refresh only that one.
    list=/etc/apt/sources.list.d/tailscale.list
    [ -s "$list" ] && command -v apt-get >/dev/null || exit 1
    apt-get update -o Dir::Etc::sourcelist="$list" -o Dir::Etc::sourceparts=- -o APT::Get::List-Cleanup=0
    DEBIAN_FRONTEND=noninteractive apt-get install -y tailscale tailscale-archive-keyring
  fi
fi
if command -v systemctl >/dev/null; then systemctl enable --now tailscaled; fi
tailscale set --operator="$1"
if command -v ufw >/dev/null; then ufw allow in on tailscale0 to any port "$2" proto tcp; fi
`;

function run(command, args, timeout) {
  return new Promise((resolve) => {
    execFile(command, args, { timeout, env: systemEnv(), windowsHide: true, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, code: err ? err.code : 0, stdout: String(stdout), stderr: String(stderr) })
    );
  });
}

const cli = () => (isWindows ? WINDOWS_CLI : 'tailscale');

function parseStatus(json) {
  const status = JSON.parse(json);
  const ipv4 = (node) => (node?.TailscaleIPs || []).find((ip) => ip.includes('.')) || null;
  return {
    running: status.BackendState === 'Running',
    ip: ipv4(status.Self),
    // Only the user's own devices; a shared or colleague's PC must not become the relay
    peers: Object.values(status.Peer || {})
      .filter((peer) => peer.Online && peer.UserID === status.Self?.UserID)
      .map(ipv4)
      .filter(Boolean)
  };
}

// null when Tailscale is missing or its service is not running
async function getStatus() {
  const res = await run(cli(), ['status', '--json'], 10000);
  try {
    return parseStatus(res.stdout);
  } catch {
    return null;
  }
}

async function prepareSystem(port) {
  if (isWindows) {
    if (fs.existsSync(WINDOWS_CLI)) return;
    const args = ['install', '--id', 'Tailscale.Tailscale', '-e', '--accept-source-agreements', '--accept-package-agreements'];
    await run('winget', args, 600000);
    if (!fs.existsSync(WINDOWS_CLI)) throw new Error('Tailscale could not be installed. Install it from tailscale.com/download, then try again.');
    return;
  }
  const res = await run('pkexec', ['/bin/sh', '-c', ROOT_SCRIPT, 'remo-setup', os.userInfo().username, String(port)], 600000);
  if (res.ok) return;
  if (res.code === 126) throw new Error('The administrator password was not entered. Nothing was changed.');
  if (res.code === 'ENOENT' || res.code === 127) throw new Error('This system cannot ask for the administrator password. Install Tailscale from tailscale.com/download, then try again.');
  const reason = res.stderr.trim().split('\n').pop() || 'unknown error';
  throw new Error(`Setup failed: ${reason.slice(0, 200)}`);
}

// Tailscale prints a sign-in address and waits until the user has finished there
function signIn(openUrl) {
  return new Promise((resolve, reject) => {
    const args = isWindows ? ['up'] : ['up', `--operator=${os.userInfo().username}`];
    const proc = spawn(cli(), args, { env: systemEnv(), windowsHide: true });
    let output = '';
    let opened = false;
    const timer = setTimeout(() => proc.kill(), 300000);
    const read = (chunk) => {
      output += chunk;
      const url = /https:\/\/login\.tailscale\.com\/\S+/.exec(output);
      if (url && !opened && /\s/.test(output[url.index + url[0].length] || '')) {
        opened = true;
        openUrl(url[0]);
      }
    };
    proc.stdout.on('data', read);
    proc.stderr.on('data', read);
    proc.on('error', reject);
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else if (opened) reject(new Error('The Tailscale sign-in was not finished. Try again.'));
      else reject(new Error(`Tailscale could not connect: ${output.trim().split('\n').pop().slice(0, 200) || 'unknown error'}`));
    });
  });
}

function isRemoRelay(ip, port) {
  return new Promise((resolve) => {
    const req = http.get({ host: ip, port, path: '/health', timeout: 4000 }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      res.on('end', () => resolve(body.includes('"remo-relay"')));
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(false));
    req.on('close', () => resolve(false));
  });
}

async function findRelay(peers, port) {
  const found = await Promise.all(peers.map((ip) => isRemoRelay(ip, port)));
  return peers.filter((_ip, i) => found[i]).sort()[0] || null;
}

// Installs and signs in to Tailscale where needed. Returns this PC's address and the address
// of the user's other PC that already runs a relay, if there is one.
async function setUpTailnet({ port, prepared, onStep, openUrl }) {
  let status = await getStatus();
  if (!status || !prepared) {
    onStep('Installing Tailscale and opening the firewall for it. Enter the password of this PC when asked…');
    await prepareSystem(port);
    for (let i = 0; i < 10 && !(status = await getStatus()); i++) await new Promise((r) => setTimeout(r, 1000));
  }
  if (!status) throw new Error('Tailscale is installed but not running. Restart this PC, then try again.');
  if (!status.running) {
    onStep('Sign in to Tailscale in your browser. Use the same account on both PCs…');
    await signIn(openUrl);
    status = await getStatus();
    if (!status?.running) throw new Error('Tailscale is not connected yet. Try again.');
  }
  onStep('Looking for your other PC…');
  return { ip: status.ip, relayIp: await findRelay(status.peers, port) };
}

module.exports = { setUpTailnet, parseStatus, ROOT_SCRIPT };
