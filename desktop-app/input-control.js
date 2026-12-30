const { spawn, execFileSync } = require('child_process');
const os = require('os');
const { installHint, sessionType, systemEnv, ydotoolDaemonRunning } = require('./linux-support');

function hasCommand(cmd) {
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const X11_KEY_MAP = {
  Enter: 'Return',
  Backspace: 'BackSpace',
  Tab: 'Tab',
  Escape: 'Escape',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'Page_Up',
  PageDown: 'Page_Down',
  Insert: 'Insert',
  Control: 'Control_L',
  Shift: 'Shift_L',
  Alt: 'Alt_L',
  Meta: 'Super_L',
  CapsLock: 'Caps_Lock',
  ' ': 'space'
};

const WIN_VK_MAP = {
  Enter: 0x0d,
  Backspace: 0x08,
  Tab: 0x09,
  Escape: 0x1b,
  ArrowLeft: 0x25,
  ArrowUp: 0x26,
  ArrowRight: 0x27,
  ArrowDown: 0x28,
  Delete: 0x2e,
  Home: 0x24,
  End: 0x23,
  PageUp: 0x21,
  PageDown: 0x22,
  Insert: 0x2d,
  Control: 0x11,
  Shift: 0x10,
  Alt: 0x12,
  Meta: 0x5b,
  CapsLock: 0x14,
  ' ': 0x20
};

// Linux evdev keycodes for ydotool
const EVDEV_KEY_MAP = {
  Escape: 1,
  '1': 2, '2': 3, '3': 4, '4': 5, '5': 6, '6': 7, '7': 8, '8': 9, '9': 10, '0': 11,
  '-': 12, '=': 13, Backspace: 14, Tab: 15,
  q: 16, w: 17, e: 18, r: 19, t: 20, y: 21, u: 22, i: 23, o: 24, p: 25,
  '[': 26, ']': 27, Enter: 28, Control: 29,
  a: 30, s: 31, d: 32, f: 33, g: 34, h: 35, j: 36, k: 37, l: 38,
  ';': 39, "'": 40, '`': 41, Shift: 42, '\\': 43,
  z: 44, x: 45, c: 46, v: 47, b: 48, n: 49, m: 50,
  ',': 51, '.': 52, '/': 53, Alt: 56, ' ': 57, CapsLock: 58,
  F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65, F8: 66, F9: 67, F10: 68,
  F11: 87, F12: 88,
  Home: 102, ArrowUp: 103, PageUp: 104, ArrowLeft: 105, ArrowRight: 106,
  End: 107, ArrowDown: 108, PageDown: 109, Insert: 110, Delete: 111,
  Meta: 125
};

// Physical keys (KeyboardEvent.code) -> evdev. Needed because "!" or "?" has no
// keycode of its own: it is Shift plus a physical key.
const EVDEV_CODE_MAP = {
  Minus: 12, Equal: 13, BracketLeft: 26, BracketRight: 27, Semicolon: 39, Quote: 40,
  Backquote: 41, Backslash: 43, Comma: 51, Period: 52, Slash: 53, Space: 57, IntlBackslash: 86,
  ControlLeft: 29, ShiftLeft: 42, ShiftRight: 54, AltLeft: 56, ControlRight: 97, AltRight: 100,
  MetaLeft: 125, MetaRight: 126, ContextMenu: 127, PrintScreen: 99, ScrollLock: 70, Pause: 119,
  NumLock: 69, NumpadMultiply: 55, NumpadSubtract: 74, NumpadAdd: 78, NumpadDecimal: 83,
  NumpadEnter: 96, NumpadDivide: 98, Numpad7: 71, Numpad8: 72, Numpad9: 73, Numpad4: 75,
  Numpad5: 76, Numpad6: 77, Numpad1: 79, Numpad2: 80, Numpad3: 81, Numpad0: 82
};

function eventToEvdev(event) {
  const code = typeof event.code === 'string' ? event.code : '';
  if (Object.hasOwn(EVDEV_CODE_MAP, code)) return EVDEV_CODE_MAP[code];
  const letterOrDigit = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code);
  if (letterOrDigit) return EVDEV_KEY_MAP[(letterOrDigit[1] || letterOrDigit[2]).toLowerCase()];
  if (Object.hasOwn(EVDEV_KEY_MAP, code)) return EVDEV_KEY_MAP[code];
  const key = typeof event.key === 'string' ? event.key : '';
  const raw = key.length === 1 ? key.toLowerCase() : key;
  return Object.hasOwn(EVDEV_KEY_MAP, raw) ? EVDEV_KEY_MAP[raw] : null;
}

const WIN_CODE_MAP = {
  Semicolon: 0xba, Equal: 0xbb, Comma: 0xbc, Minus: 0xbd, Period: 0xbe, Slash: 0xbf,
  Backquote: 0xc0, BracketLeft: 0xdb, Backslash: 0xdc, BracketRight: 0xdd, Quote: 0xde,
  PrintScreen: 0x2c, ContextMenu: 0x5d
};

function wheelSteps(delta) {
  const d = Number(delta) || 0;
  return d ? Math.max(1, Math.min(10, Math.round(Math.abs(d) / 100))) : 0;
}

class InputController {
  constructor() {
    this.platform = process.platform;
    this.sessionType = this.platform === 'linux' ? sessionType() : this.platform === 'win32' ? 'windows' : 'unknown';
    this.backend = this.detectBackend();
    this.psProc = null;
    this.queue = [];
    this.toolRunning = false;
  }

  // Run xdotool/ydotool one at a time: parallel processes finish out of order, which made
  // the pointer jump back. Waiting moves collapse into the newest position.
  runTool(tool, args, isMove = false) {
    const last = this.queue[this.queue.length - 1];
    if (isMove && last && last.isMove) this.queue.pop();
    this.queue.push({ tool, args, isMove });
    this.drainToolQueue();
  }

  drainToolQueue() {
    if (this.toolRunning || !this.queue.length) return;
    const { tool, args } = this.queue.shift();
    this.toolRunning = true;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      this.toolRunning = false;
      this.drainToolQueue();
    };
    const child = spawn(tool, args, { stdio: 'ignore', timeout: 2000, env: systemEnv() });
    child.on('error', done);
    child.on('exit', done);
  }

  detectBackend() {
    if (this.platform === 'win32') {
      return 'windows-powershell';
    }
    if (this.platform === 'linux') {
      if (this.sessionType === 'wayland') {
        if (hasCommand('ydotool')) return 'ydotool';
        if (hasCommand('xdotool')) return 'xdotool-xwayland';
        return 'none';
      }
      if (hasCommand('xdotool')) return 'xdotool';
      if (hasCommand('ydotool')) return 'ydotool';
      return 'none';
    }
    return 'none';
  }

  getDiagnostics() {
    const hints = [];
    if (this.platform === 'linux') {
      if (this.sessionType === 'wayland') {
        if (this.backend !== 'ydotool') {
          hints.push(`Mouse and keyboard control needs ydotool 1.0 or newer on this desktop: ${installHint('ydotool')}`);
        } else if (!ydotoolDaemonRunning()) {
          hints.push('ydotool is installed but its background service, ydotoold, is not running. Start it to allow mouse and keyboard control.');
        }
      } else if (this.backend === 'none') {
        hints.push(`Mouse and keyboard control needs xdotool: ${installHint('xdotool')}`);
      }
    }
    return {
      platform: this.platform,
      arch: os.arch(),
      release: os.release(),
      hostname: os.hostname(),
      sessionType: this.sessionType,
      inputBackend: this.backend,
      inputReady: this.backend === 'ydotool' ? ydotoolDaemonRunning() : this.backend !== 'none',
      hints
    };
  }

  ensureWindowsHelper() {
    if (this.psProc && !this.psProc.killed) return this.psProc;
    const initScript = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class DeskLinkInput {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint dwFlags, int dx, int dy, int dwData, UIntPtr dwExtraInfo);
    [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
}
"@
`;
    this.psProc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '-'], {
      stdio: ['pipe', 'ignore', 'ignore'],
      windowsHide: true
    });
    this.psProc.on('exit', () => {
      this.psProc = null;
    });
    this.psProc.stdin.write(initScript + '\n');
    return this.psProc;
  }

  runWindowsCommand(cmd) {
    try {
      const proc = this.ensureWindowsHelper();
      proc.stdin.write(cmd + '\n');
    } catch {
      // ignore transient errors
    }
  }

  handleEvent(event, screenBounds = { width: 1920, height: 1080, x: 0, y: 0 }) {
    if (!event || typeof event.kind !== 'string') return;
    if (this.backend === 'none') return;

    const absX = Math.round((screenBounds.x || 0) + Math.max(0, Math.min(1, Number(event.nx || 0))) * screenBounds.width);
    const absY = Math.round((screenBounds.y || 0) + Math.max(0, Math.min(1, Number(event.ny || 0))) * screenBounds.height);

    if (this.backend === 'windows-powershell') {
      this.handleWindows(event, absX, absY);
      return;
    }

    if (this.backend === 'xdotool' || this.backend === 'xdotool-xwayland') {
      this.handleXdotool(event, absX, absY);
      return;
    }

    if (this.backend === 'ydotool') {
      this.handleYdotool(event, absX, absY);
    }
  }

  handleWindows(event, absX, absY) {
    switch (event.kind) {
      case 'mousemove':
        this.runWindowsCommand(`[DeskLinkInput]::SetCursorPos(${absX}, ${absY}) | Out-Null`);
        break;
      case 'mousedown': {
        const flag = event.button === 2 ? '0x0008' : event.button === 1 ? '0x0020' : '0x0002';
        this.runWindowsCommand(`[DeskLinkInput]::SetCursorPos(${absX}, ${absY}) | Out-Null; [DeskLinkInput]::mouse_event(${flag}, 0, 0, 0, [UIntPtr]::Zero)`);
        break;
      }
      case 'mouseup': {
        const flag = event.button === 2 ? '0x0010' : event.button === 1 ? '0x0040' : '0x0004';
        this.runWindowsCommand(`[DeskLinkInput]::SetCursorPos(${absX}, ${absY}) | Out-Null; [DeskLinkInput]::mouse_event(${flag}, 0, 0, 0, [UIntPtr]::Zero)`);
        break;
      }
      case 'wheel': {
        const dy = Math.round(-(Number(event.deltaY) || 0) * 1.2);
        const dx = Math.round((Number(event.deltaX) || 0) * 1.2);
        if (dy) this.runWindowsCommand(`[DeskLinkInput]::mouse_event(0x0800, 0, 0, ${dy}, [UIntPtr]::Zero)`);
        if (dx) this.runWindowsCommand(`[DeskLinkInput]::mouse_event(0x01000, 0, 0, ${dx}, [UIntPtr]::Zero)`);
        break;
      }
      case 'keydown':
      case 'keyup': {
        const vk = this.keyToWinVK(event.key) || this.codeToWinVK(event.code);
        if (!vk) return;
        const flag = event.kind === 'keyup' ? '0x0002' : '0x0000';
        this.runWindowsCommand(`[DeskLinkInput]::keybd_event(${vk}, 0, ${flag}, [UIntPtr]::Zero)`);
        break;
      }
      default:
        break;
    }
  }

  codeToWinVK(code) {
    if (typeof code !== 'string') return null;
    const m = /^(?:Key([A-Z])|Digit([0-9]))$/.exec(code);
    if (m) return (m[1] || m[2]).charCodeAt(0);
    return Object.hasOwn(WIN_CODE_MAP, code) ? WIN_CODE_MAP[code] : null;
  }

  keyToWinVK(key) {
    if (!key) return null;
    if (Object.hasOwn(WIN_VK_MAP, key)) return WIN_VK_MAP[key];
    if (typeof key === 'string' && key.length === 1) {
      const code = key.toUpperCase().charCodeAt(0);
      if ((code >= 0x30 && code <= 0x39) || (code >= 0x41 && code <= 0x5a)) {
        return code;
      }
      const punctuation = {
        ';': 0xba, '=': 0xbb, ',': 0xbc, '-': 0xbd, '.': 0xbe, '/': 0xbf,
        '`': 0xc0, '[': 0xdb, '\\': 0xdc, ']': 0xdd, "'": 0xde
      };
      return punctuation[key] || null;
    }
    if (/^F([1-9]|1[0-2])$/.test(key)) {
      return 0x6f + Number(key.slice(1));
    }
    return null;
  }

  handleXdotool(event, absX, absY) {
    const run = (args, isMove) => this.runTool('xdotool', args, isMove);

    switch (event.kind) {
      case 'mousemove':
        run(['mousemove', String(absX), String(absY)], true);
        break;
      case 'mousedown': {
        const btn = event.button === 2 ? '3' : event.button === 1 ? '2' : '1';
        run(['mousemove', String(absX), String(absY), 'mousedown', btn]);
        break;
      }
      case 'mouseup': {
        const btn = event.button === 2 ? '3' : event.button === 1 ? '2' : '1';
        run(['mousemove', String(absX), String(absY), 'mouseup', btn]);
        break;
      }
      case 'wheel': {
        const v = wheelSteps(event.deltaY);
        const h = wheelSteps(event.deltaX);
        if (v) run(['click', '--repeat', String(v), '--delay', '0', event.deltaY > 0 ? '5' : '4']);
        if (h) run(['click', '--repeat', String(h), '--delay', '0', event.deltaX > 0 ? '7' : '6']);
        break;
      }
      case 'keydown':
      case 'keyup': {
        // X11 keycode = evdev keycode + 8; a single digit would be read as the digit key
        const evCode = eventToEvdev(event);
        const keysym = Object.hasOwn(X11_KEY_MAP, event.key)
          ? X11_KEY_MAP[event.key]
          : evCode > 1
            ? String(evCode + 8)
            : event.key;
        if (!keysym) return;
        run([event.kind === 'keydown' ? 'keydown' : 'keyup', keysym]);
        break;
      }
      default:
        break;
    }
  }

  handleYdotool(event, absX, absY) {
    const run = (args, isMove) => this.runTool('ydotool', args, isMove);

    switch (event.kind) {
      case 'mousemove':
        run(['mousemove', '--absolute', '-x', String(absX), '-y', String(absY)], true);
        break;
      case 'mousedown':
      case 'mouseup': {
        const base = event.button === 2 ? 0x01 : event.button === 1 ? 0x02 : 0x00;
        const code = event.kind === 'mousedown' ? 0x40 + base : 0x80 + base;
        run(['mousemove', '--absolute', '-x', String(absX), '-y', String(absY)]);
        run(['click', `0x${code.toString(16)}`]);
        break;
      }
      case 'wheel': {
        const v = wheelSteps(event.deltaY);
        const h = wheelSteps(event.deltaX);
        if (v) run(['mousemove', '--wheel', '-x', '0', '-y', String(event.deltaY > 0 ? -v : v)]);
        if (h) run(['mousemove', '--wheel', '-x', String(event.deltaX > 0 ? h : -h), '-y', '0']);
        break;
      }
      case 'keydown':
      case 'keyup': {
        const evCode = eventToEvdev(event);
        if (!evCode) return;
        run(['key', `${evCode}:${event.kind === 'keydown' ? 1 : 0}`]);
        break;
      }
      default:
        break;
    }
  }

  dispose() {
    this.queue = [];
    if (this.psProc) {
      try {
        this.psProc.kill();
      } catch {
        // ignore
      }
      this.psProc = null;
    }
  }
}

module.exports = { InputController, eventToEvdev };
