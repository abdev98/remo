# Remo

<p align="center">
  <img src="desktop-app/assets/icon.png" alt="Remo Icon" width="110" height="110" />
</p>

**Remo** is a lightweight, cross-platform remote desktop alternative to AnyDesk built with **Electron + WebRTC + Node.js**.
It is specifically designed to work smoothly on **Ubuntu (Wayland & X11)** and **Windows 10/11**, without AnyDesk's Wayland black-screen or connection-timeout issues.

---

## Features

- **Ubuntu Wayland & X11 Ready**: Enables `WebRTCPipeWireCapturer` automatically on Wayland sessions.
- **Cross-Platform (Ubuntu & Windows)**: One lightweight codebase with automated **GitHub Actions** builds for Windows `.exe` (Installer & Portable) and Linux (`.AppImage` & `.deb`).
- **Any-Network Connectivity (No Network Issues)**:
  - Direct **WebRTC P2P** streaming with STUN/TURN support.
  - Automatic **WebSocket Relay Fallback** when symmetric NAT or strict firewalls block direct P2P.
  - Built-in **LAN Relay Server** toggle for instant zero-config local network use.
  - Ready-to-deploy **Cloud Relay Server** (`relay-server/`) with Docker & one-click Render blueprint.
- **Granular Permissions Control**:
  - When a remote device requests access, choose **exact permissions** before accepting:
    - View Screen
    - Mouse & Keyboard Control
    - Clipboard Sync
    - File Transfer (up to 25 MB)
    - System Audio
    - System Actions (Lock / Restart / Shut Down)
  - Live **permission toggles** in the top banner during an active session (revoke any permission instantly).
- **Unattended Access (Password Login)**:
  - Set a password in Settings (stored securely using `crypto.scrypt` + salt).
  - If a remote device sends the correct password, Remo connects **automatically without manual approval** using your configured Unattended Permissions.
- **Auto-Run on PC Boot**:
  - One toggle enables auto-start on boot and minimize-to-tray on **both Ubuntu (`~/.config/autostart/remo.desktop`) and Windows (Startup / Login Items)**.

---

## Project Structure

```text
.
├── desktop-app/              # Electron desktop app (Ubuntu & Windows)
│   ├── assets/icon.png       # Remo 512x512 app icon
│   ├── main.js               # Main process, tray, autostart, IPC, crypto
│   ├── preload.js            # Secure contextBridge API
│   ├── input-control.js      # Cross-platform mouse/keyboard controller
│   └── renderer/             # Lightweight HTML/CSS/JS UI & WebRTC client
├── relay-server/             # Lightweight WebSocket signaling & relay server
│   ├── server.js
│   ├── Dockerfile
│   └── render.yaml           # Free-tier Render.com deployment blueprint
├── scripts/
│   ├── start-all.sh          # Start local relay + Remo app on Linux
│   └── start-relay.sh        # Start relay server only
└── .github/workflows/
    └── build.yml             # Automated Windows .exe & Linux builds
```

---

## Quick Start (Local / Development)

### 1. Install Dependencies

```bash
npm run install:all
```

### 2. Run on Ubuntu (Relay + App together)

```bash
chmod +x scripts/*.sh
./scripts/start-all.sh
```

Or run them separately:

```bash
# Terminal 1 (Relay Server)
npm run relay

# Terminal 2 (Remo App)
npm run app
```

### 3. Enable Full Remote Mouse/Keyboard Control on Ubuntu

Remo automatically checks your display server in **Settings → System Diagnostics**.

- **Wayland on GNOME or KDE**: the desktop portal handles both screen and input. The `.deb` and `.rpm` pull in
  what they need. For the AppImage or development, open **System** in Remo: it shows the install command for your
  distribution (apt, dnf, pacman or zypper).
- **Wayland on Sway, Hyprland and similar**: install the matching portal (`xdg-desktop-portal-wlr` or
  `xdg-desktop-portal-hyprland`) and `ydotool` 1.0 or newer with its `ydotoold` service running. These desktops have
  no portal for remote control, so Remo sends input through ydotool. Turn off pointer acceleration for accurate clicks.
- **X11 on any distribution**: install `xdotool`.

On Wayland, open **System → Choose shared displays** once, select every display, and allow remote interaction.
Later connections reuse that permission.

### Several displays

The controlling PC switches displays with the buttons in the session toolbar or with `Ctrl+Alt+1` to `Ctrl+Alt+9`.
On Wayland only displays selected in the system dialog can be shown. If one is missing, **Add display** opens that
dialog on the remote PC while the current display stays shared.

> **Windows**: No extra tools needed! Remo uses built-in Win32 `user32.dll` input control out of the box.

---


### Locked screen
Linux desktops on Wayland stop all screen sharing while locked. Remo keeps the session open, tells the viewer that the
PC is locked, and brings the picture back after the unlock.

To unlock from the other side, turn on **Access → Unlock this PC remotely** on the PC you want to reach. It is off by
default, because anyone connected with control can then get past the lock screen. The PC locks again when the session
ends. This works on desktops that follow `loginctl lock-session` and `unlock-session`, such as GNOME and KDE.

It cannot help after a restart, before you sign in for the first time, or while the PC is suspended. Windows has to be
unlocked at the PC itself.

## Connect from ANY Network (Internet)

To connect between different networks (for example, office Wi-Fi to home PC or mobile hotspot):

### Your own PCs: Tailscale (Recommended)

Tailscale gives each PC an address that stays the same on every network, so no public relay is needed.

1. On the PC that stays on, open **Remo → Settings** and click **Set up**. Remo installs Tailscale, opens its sign-in
   page, allows the relay port on Tailscale only, and becomes the relay. Linux asks for your password once.
2. Do the same on the other PC and sign in with the same account. Remo finds the first PC by itself.

By hand: install [Tailscale](https://tailscale.com/download) on both PCs, click **Use this PC as the relay** on one, run
`sudo ufw allow in on tailscale0 to any port 8080 proto tcp` there if it uses `ufw`, and enter the shown address as
**Relay server** on the other.

Sessions survive a network change: the picture returns once the PC is online again, if that takes less than about
30 seconds. After a longer gap, connect again.

### Option A: Deploy Relay Server Free on Render.com

1. Push this repo to your GitHub.
2. Go to [Render](https://render.com) → **New** → **Blueprint** (or **Web Service** pointing to `relay-server/`).
3. Render automatically reads `relay-server/render.yaml` and deploys your server.
4. Copy your public WebSocket URL, e.g.:
   ```text
   wss://remo-relay.onrender.com
   ```
5. On **both** your Ubuntu PC and Windows PC, open **Remo → Settings → Identity & Network**, paste that URL into **Relay Server URL**, and click **Save Network Settings**.

### Option B: Self-Host with Docker (VPS / Home Server)

```bash
cd relay-server
docker build -t remo-relay .
docker run -d --name remo-relay --restart unless-stopped -p 8080:8080 remo-relay
```

Put a reverse proxy (Caddy / Nginx / Cloudflare Tunnel) in front of port `8080` so clients can connect securely via `wss://your-domain.com`.

### Option C: LAN Only (Same Wi-Fi / Office Network)

1. On one PC, open **Remo → Settings → Start Built-in LAN Relay**.
2. It will show your LAN URL like `ws://192.168.1.15:8080`.
3. Paste that URL into **Relay Server URL** on the other PC(s).

---

## Build Windows `.exe` & Linux Packages

### Automatic Build via GitHub Actions (Recommended)

1. Push this project to GitHub.
2. Open the **Actions** tab on GitHub.
3. Wait for **Build Remo (Windows & Linux)** to finish.
4. Download the artifacts:
   - `Remo-Windows`: `Remo-1.0.0-x64-nsis.exe` (Installer) & `Remo-1.0.0-x64-portable.exe` (No install needed!)
   - `Remo-Linux`: `.AppImage`, `.deb` & `.rpm`

To publish a GitHub Release automatically:

```bash
git tag v1.0.0
git push origin v1.0.0
```

### Local Build

```bash
# Linux (.AppImage & .deb)
npm run build:linux

# Windows (run on a Windows machine)
npm run build:win
```

A push builds one uncompressed test package per system (portable `.exe` and `.deb`). Tags and manual runs
(**Actions → Run workflow**) build every package with full compression.

For the fastest Linux test build, build on your own machine:

```bash
cd desktop-app && npx electron-builder --linux deb --publish never -c.compression=store
```

---

## Auto-Run on PC Boot

1. Open **Remo → Settings → Unattended Access & Startup**.
2. Turn **ON**:
   - **Auto-run when PC turns on**
   - **Minimize to tray on close**
3. (Optional) Set an **Unattended Password** so you can connect anytime without clicking Accept.

---

## Push to GitHub

```bash
git init
git add .
git commit -m "Initial commit: Remo remote desktop"
git branch -M main
git remote add origin https://github.com/<YOUR_USERNAME>/<YOUR_REPO>.git
git push -u origin main
```

---

## Security Notes

- Passwords are **never** stored in plain text — Remo stores a random salt + `scrypt` hash.
- Always use `wss://` (TLS) for public internet relay servers so traffic and passwords are encrypted in transit.
- You can revoke any permission live during a session from the top banner, or click **Disconnect** anytime.

## License

MIT
