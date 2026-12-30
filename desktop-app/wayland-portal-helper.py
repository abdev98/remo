#!/usr/bin/env python3
"""
Remo Wayland Portal Helper
Uses org.freedesktop.portal.RemoteDesktop + org.freedesktop.portal.ScreenCast (GNOME, KDE).
Desktops without a RemoteDesktop portal (Sway, Hyprland and other wlroots compositors) get
a ScreenCast-only session; Remo then sends input through ydotool.
with persist_mode=2 (restore_token) so the user only approves screen sharing once.
Frames are captured via PipeWire + GStreamer (JPEG) and streamed as JSON lines on stdout.
Control commands (mouse, keyboard, switch_stream, stop) are read as JSON lines on stdin.
"""

import base64
import json
import os
import random
import signal
import sys
import threading
import time

import gi

gi.require_version("Gst", "1.0")
from gi.repository import Gio, GLib, Gst

APP_ID = "remo-desktop"  # name of the installed .desktop file
PORTAL_BUS_NAME = "org.freedesktop.portal.Desktop"
PORTAL_OBJ_PATH = "/org/freedesktop/portal/desktop"
REMOTE_DESKTOP_IFACE = "org.freedesktop.portal.RemoteDesktop"
SCREEN_CAST_IFACE = "org.freedesktop.portal.ScreenCast"
REQUEST_IFACE = "org.freedesktop.portal.Request"
PROPS_IFACE = "org.freedesktop.DBus.Properties"

# Linux evdev keycodes matching desktop-app/input-control.js
EVDEV_KEY_MAP = {
    "Escape": 1,
    "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
    "-": 12, "=": 13, "Backspace": 14, "Tab": 15,
    "q": 16, "w": 17, "e": 18, "r": 19, "t": 20, "y": 21, "u": 22, "i": 23, "o": 24, "p": 25,
    "[": 26, "]": 27, "Enter": 28, "Control": 29,
    "a": 30, "s": 31, "d": 32, "f": 33, "g": 34, "h": 35, "j": 36, "k": 37, "l": 38,
    ";": 39, "'": 40, "`": 41, "Shift": 42, "\\": 43,
    "z": 44, "x": 45, "c": 46, "v": 47, "b": 48, "n": 49, "m": 50,
    ",": 51, ".": 52, "/": 53, "Alt": 56, " ": 57, "CapsLock": 58,
    "F1": 59, "F2": 60, "F3": 61, "F4": 62, "F5": 63, "F6": 64,
    "F7": 65, "F8": 66, "F9": 67, "F10": 68, "F11": 87, "F12": 88,
    "Home": 102, "ArrowUp": 103, "PageUp": 104, "ArrowLeft": 105, "ArrowRight": 106,
    "End": 107, "ArrowDown": 108, "PageDown": 109, "Insert": 110, "Delete": 111,
    "Meta": 125,
}

# Physical keys (KeyboardEvent.code). Preferred over the typed character, because
# "!" or "?" has no keycode of its own: it is Shift plus a physical key.
EVDEV_CODE_MAP = {
    "Minus": 12, "Equal": 13, "BracketLeft": 26, "BracketRight": 27, "Semicolon": 39,
    "Quote": 40, "Backquote": 41, "Backslash": 43, "Comma": 51, "Period": 52, "Slash": 53,
    "Space": 57, "IntlBackslash": 86, "ControlLeft": 29, "ShiftLeft": 42, "ShiftRight": 54,
    "AltLeft": 56, "ControlRight": 97, "AltRight": 100, "MetaLeft": 125, "MetaRight": 126,
    "ContextMenu": 127, "PrintScreen": 99, "ScrollLock": 70, "Pause": 119, "NumLock": 69,
    "NumpadMultiply": 55, "NumpadSubtract": 74, "NumpadAdd": 78, "NumpadDecimal": 83,
    "NumpadEnter": 96, "NumpadDivide": 98,
    "Numpad7": 71, "Numpad8": 72, "Numpad9": 73, "Numpad4": 75, "Numpad5": 76,
    "Numpad6": 77, "Numpad1": 79, "Numpad2": 80, "Numpad3": 81, "Numpad0": 82,
}


def key_event_to_evdev(ev):
    code = ev.get("code")
    if isinstance(code, str) and code:
        if code in EVDEV_CODE_MAP:
            return EVDEV_CODE_MAP[code]
        if len(code) == 4 and code.startswith("Key"):
            return EVDEV_KEY_MAP.get(code[3].lower())
        if len(code) == 6 and code.startswith("Digit"):
            return EVDEV_KEY_MAP.get(code[5])
        if code in EVDEV_KEY_MAP:
            return EVDEV_KEY_MAP[code]
    key = ev.get("key")
    if not isinstance(key, str):
        return None
    return EVDEV_KEY_MAP.get(key.lower() if len(key) == 1 else key)


# evdev mouse button codes
BTN_LEFT = 272
BTN_RIGHT = 273
BTN_MIDDLE = 274

stdout_lock = threading.Lock()


def emit(obj):
    line = json.dumps(obj, separators=(",", ":"))
    with stdout_lock:
        try:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
        except BrokenPipeError:
            os._exit(0)


def log_err(msg):
    try:
        sys.stderr.write(f"[wayland-portal] {msg}\n")
        sys.stderr.flush()
    except Exception:
        pass


def is_pointer_move(msg):
    event = msg.get("event")
    return msg.get("cmd") == "input" and isinstance(event, dict) and event.get("kind") == "mousemove"


def make_token(prefix="remo"):
    return f"{prefix}_{int(time.time() * 1000)}_{random.randint(1000, 99999)}"


class WaylandPortalHelper:
    def __init__(self, restore_token=None, max_width=1920, fps=24, quality=80):
        self.restore_token = restore_token or None
        self.max_width = max_width
        self.fps = fps
        self.quality = quality

        self.loop = GLib.MainLoop()
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.sender_name = self.bus.get_unique_name()[1:].replace(".", "_")

        self._register_app_id()  # must be the first portal call on this connection
        self.rd_version = self._get_iface_version(REMOTE_DESKTOP_IFACE)
        self.sc_version = self._get_iface_version(SCREEN_CAST_IFACE)
        self.has_remote_desktop = self.rd_version > 0
        self.devices = 0  # granted input devices: 1 = keyboard, 2 = pointer

        self.session_handle = None
        self.pipewire_fd = None
        self.streams = []  # list of dicts: {node_id, width, height, index, label}
        self.active_stream_idx = 0
        self.pipeline = None
        self.stopping = False
        self._stdin_buf = ""

    def _register_app_id(self):
        """Saved permissions belong to an app id. Without this the id depends on how Remo
        was launched (menu, autostart, terminal), and a different id prompts again."""
        try:
            self.bus.call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJ_PATH,
                "org.freedesktop.host.portal.Registry",
                "Register",
                GLib.Variant("(sa{sv})", (APP_ID, {})),
                None,
                Gio.DBusCallFlags.NONE,
                3000,
                None,
            )
        except Exception as exc:
            log_err(f"app id not registered (portal will detect it): {exc}")

    def _get_iface_version(self, iface):
        try:
            res = self.bus.call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJ_PATH,
                PROPS_IFACE,
                "Get",
                GLib.Variant("(ss)", (iface, "version")),
                None,
                Gio.DBusCallFlags.NONE,
                -1,
                None,
            )
            return int(res.unpack()[0])
        except Exception:
            return 0  # this desktop does not offer the interface

    def _embedded_cursor_available(self):
        try:
            res = self.bus.call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJ_PATH,
                PROPS_IFACE,
                "Get",
                GLib.Variant("(ss)", (SCREEN_CAST_IFACE, "AvailableCursorModes")),
                None,
                Gio.DBusCallFlags.NONE,
                -1,
                None,
            )
            return bool(res.unpack()[0] & 2)
        except Exception:
            return False

    def _request_path(self, token):
        return f"/org/freedesktop/portal/desktop/request/{self.sender_name}/{token}"

    def _call_portal_request(self, iface, method, args_variant, token, callback):
        req_path = self._request_path(token)
        sub_id = [None]

        def on_response(_conn, _sender, _path, _iface, _signal, params):
            if sub_id[0] is not None:
                self.bus.signal_unsubscribe(sub_id[0])
                sub_id[0] = None
            code, results = params.unpack()
            callback(code, results)

        sub_id[0] = self.bus.signal_subscribe(
            PORTAL_BUS_NAME,
            REQUEST_IFACE,
            "Response",
            req_path,
            None,
            Gio.DBusSignalFlags.NO_MATCH_RULE,
            on_response,
        )

        try:
            self.bus.call_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJ_PATH,
                iface,
                method,
                args_variant,
                None,
                Gio.DBusCallFlags.NONE,
                -1,
                None,
            )
        except Exception as exc:
            if sub_id[0] is not None:
                self.bus.signal_unsubscribe(sub_id[0])
            emit({"type": "error", "message": f"{iface}.{method} failed: {exc}"})
            self.shutdown()

    def start(self):
        emit({"type": "status", "status": "creating-session", "rdVersion": self.rd_version, "scVersion": self.sc_version})
        if self.sc_version == 0:
            emit(
                {
                    "type": "error",
                    "message": "This desktop has no screen sharing portal. Install the xdg-desktop-portal "
                    "package for it (for example -gnome, -kde, -wlr or -hyprland) and sign in again.",
                }
            )
            self.shutdown()
            return
        token = make_token("req")
        sess_token = make_token("sess")
        options = {
            "handle_token": GLib.Variant("s", token),
            "session_handle_token": GLib.Variant("s", sess_token),
        }
        self._call_portal_request(
            REMOTE_DESKTOP_IFACE if self.has_remote_desktop else SCREEN_CAST_IFACE,
            "CreateSession",
            GLib.Variant("(a{sv})", (options,)),
            token,
            self._on_session_created,
        )

    def _on_session_created(self, code, results):
        if code != 0:
            emit({"type": "error", "message": f"CreateSession denied (code={code})"})
            self.shutdown()
            return

        self.session_handle = results.get("session_handle")
        if not self.session_handle:
            emit({"type": "error", "message": "CreateSession did not return session_handle"})
            self.shutdown()
            return

        # Locking the screen ends every share. Without this the helper kept the dead session
        # and the next connection got no picture.
        self.bus.signal_subscribe(
            PORTAL_BUS_NAME,
            "org.freedesktop.portal.Session",
            "Closed",
            self.session_handle,
            None,
            Gio.DBusSignalFlags.NONE,
            self._on_session_closed,
        )

        if self.has_remote_desktop:
            self._select_devices()
        else:
            self._select_sources()

    def _on_session_closed(self, *_args):
        self.session_handle = None
        self.shutdown()

    def _select_devices(self):
        token = make_token("dev")
        options = {
            "handle_token": GLib.Variant("s", token),
            # 1=keyboard, 2=pointer -> 3=both
            "types": GLib.Variant("u", 3),
        }
        if self.rd_version >= 2:
            # 2 = persist until explicitly revoked by the user
            options["persist_mode"] = GLib.Variant("u", 2)
            if self.restore_token:
                options["restore_token"] = GLib.Variant("s", self.restore_token)

        self._call_portal_request(
            REMOTE_DESKTOP_IFACE,
            "SelectDevices",
            GLib.Variant("(oa{sv})", (self.session_handle, options)),
            token,
            self._on_devices_selected,
        )

    def _on_devices_selected(self, code, _results):
        if code != 0:
            emit({"type": "error", "message": f"SelectDevices denied (code={code})"})
            self.shutdown()
            return

        self._select_sources()

    def _select_sources(self):
        token = make_token("src")
        options = {
            "handle_token": GLib.Variant("s", token),
            # 1 = MONITOR
            "types": GLib.Variant("u", 1),
            # allow selecting multiple monitors so remote switching works without re-prompting
            "multiple": GLib.Variant("b", True),
        }
        if self._embedded_cursor_available():
            options["cursor_mode"] = GLib.Variant("u", 2)
        if not self.has_remote_desktop and self.sc_version >= 4:
            options["persist_mode"] = GLib.Variant("u", 2)
            if self.restore_token:
                options["restore_token"] = GLib.Variant("s", self.restore_token)
        # Note: Do NOT pass persist_mode/restore_token to ScreenCast.SelectSources
        # on a RemoteDesktop session — xdg-desktop-portal rejects it with
        # "Remote desktop sessions cannot persist". Persistence is set in
        # RemoteDesktop.SelectDevices instead.

        self._call_portal_request(
            SCREEN_CAST_IFACE,
            "SelectSources",
            GLib.Variant("(oa{sv})", (self.session_handle, options)),
            token,
            self._on_sources_selected,
        )

    def _on_sources_selected(self, code, _results):
        if code != 0:
            emit({"type": "error", "message": f"SelectSources denied (code={code})"})
            self.shutdown()
            return

        self._start_session()

    def _start_session(self):
        token = make_token("start")
        options = {
            "handle_token": GLib.Variant("s", token),
        }
        self._call_portal_request(
            REMOTE_DESKTOP_IFACE if self.has_remote_desktop else SCREEN_CAST_IFACE,
            "Start",
            GLib.Variant("(osa{sv})", (self.session_handle, "", options)),
            token,
            self._on_session_started,
        )

    def _on_session_started(self, code, results):
        if code != 0:
            emit({"type": "error", "message": f"ScreenCast/RemoteDesktop Start cancelled (code={code})"})
            self.shutdown()
            return

        new_token = results.get("restore_token")
        if new_token:
            self.restore_token = new_token

        raw_streams = results.get("streams") or []
        self.streams = []
        # Number displays left to right, the way they stand on the desk
        raw_streams = sorted(raw_streams, key=lambda item: tuple(item[1].get("position") or (0, 0)))
        for idx, (node_id, props) in enumerate(raw_streams):
            size = props.get("size") or (1920, 1080)  # wlroots may leave this out
            position = props.get("position")
            w, h = int(size[0]), int(size[1])
            self.streams.append(
                {
                    "id": f"wayland:{node_id}",
                    "node_id": int(node_id),
                    "width": w,
                    "height": h,
                    "position": list(position) if position else None,
                    "index": idx + 1,
                    "isPrimary": False,  # the portal does not say which display is primary
                    "label": f"Display {idx + 1}",
                }
            )

        if not self.streams:
            emit({"type": "error", "message": "Portal returned no screen streams."})
            self.shutdown()
            return

        if not self._open_pipewire_remote():
            self.shutdown()
            return

        self.devices = int(results.get("devices") or 0)
        emit(
            {
                "type": "ready",
                "restoreToken": self.restore_token,
                "devices": self.devices,
                "streams": self.streams,
                "activeStreamIndex": self.active_stream_idx,
            }
        )

        self._start_pipeline(self.active_stream_idx)

    def _open_pipewire_remote(self):
        self._close_pipewire_remote()
        try:
            res, fd_list = self.bus.call_with_unix_fd_list_sync(
                PORTAL_BUS_NAME,
                PORTAL_OBJ_PATH,
                SCREEN_CAST_IFACE,
                "OpenPipeWireRemote",
                GLib.Variant("(oa{sv})", (self.session_handle, {})),
                None,
                Gio.DBusCallFlags.NONE,
                -1,
                None,
                None,
            )
            fd_index = res.unpack()[0]
            self.pipewire_fd = fd_list.get(fd_index)
            return True
        except Exception as exc:
            emit({"type": "error", "message": f"OpenPipeWireRemote failed: {exc}"})
            return False

    def _close_pipewire_remote(self):
        if self.pipewire_fd is not None:
            try:
                os.close(self.pipewire_fd)
            except OSError:
                pass
            self.pipewire_fd = None

    def _on_pipeline_error(self, _bus, message):
        err, _debug = message.parse_error()
        emit({"type": "error", "message": f"Screen capture failed: {err.message}"})

    def _stop_pipeline(self):
        if self.pipeline is not None:
            try:
                self.pipeline.get_bus().remove_signal_watch()
                self.pipeline.set_state(Gst.State.NULL)
            except Exception:
                pass
            self.pipeline = None

    def _start_pipeline(self, stream_idx):
        self._stop_pipeline()
        # A PipeWire connection cannot be reused once its pipeline has closed it
        if not self.streams or not self._open_pipewire_remote():
            return
        if stream_idx < 0 or stream_idx >= len(self.streams):
            stream_idx = 0
        self.active_stream_idx = stream_idx
        stream = self.streams[stream_idx]
        node_id = stream["node_id"]
        # A range lets GStreamer shrink large screens and keep their real shape, also when
        # the portal did not report a size
        limit = f"(int)[2,{self.max_width}]"

        pipe_str = (
            f"pipewiresrc fd={self.pipewire_fd} path={node_id} do-timestamp=true keepalive-time=1000 "
            f"! videorate drop-only=true max-rate={self.fps} "
            f"! videoconvert "
            f"! videoscale "
            f"! video/x-raw,width={limit},height={limit},pixel-aspect-ratio=1/1 "
            f"! jpegenc quality={self.quality} "
            f"! appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false"
        )
        try:
            self.pipeline = Gst.parse_launch(pipe_str)
            sink = self.pipeline.get_by_name("sink")
            sink.connect("new-sample", self._on_new_sample, stream_idx)
            bus = self.pipeline.get_bus()
            bus.add_signal_watch()
            bus.connect("message::error", self._on_pipeline_error)
            self.pipeline.set_state(Gst.State.PLAYING)
        except Exception as exc:
            emit({"type": "error", "message": f"GStreamer pipeline error: {exc}"})

    def _on_new_sample(self, sink, stream_idx):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK

        buf = sample.get_buffer()
        ok, map_info = buf.map(Gst.MapFlags.READ)
        if not ok:
            return Gst.FlowReturn.OK
        try:
            b64 = base64.b64encode(map_info.data).decode("ascii")
            emit(
                {
                    "type": "frame",
                    "dataUrl": f"data:image/jpeg;base64,{b64}",
                    "streamIndex": stream_idx,
                }
            )
        finally:
            buf.unmap(map_info)
        return Gst.FlowReturn.OK

    def _notify(self, method, signature, *args):
        # Fire-and-forget: calls on one connection stay in order, and not waiting for a
        # reply keeps the pointer responsive while frames are being captured.
        self.bus.call(
            PORTAL_BUS_NAME,
            PORTAL_OBJ_PATH,
            REMOTE_DESKTOP_IFACE,
            method,
            GLib.Variant(signature, (self.session_handle, {}, *args)),
            None,
            Gio.DBusCallFlags.NONE,
            -1,
            None,
            self._on_notify_done,
            method,
        )

    def _on_notify_done(self, bus, result, method):
        try:
            bus.call_finish(result)
        except Exception as exc:
            log_err(f"{method} failed: {exc}")

    def _move_pointer(self, ev):
        if "nx" not in ev or "ny" not in ev:
            return
        stream = self.streams[self.active_stream_idx]
        nx = max(0.0, min(1.0, float(ev["nx"])))
        ny = max(0.0, min(1.0, float(ev["ny"])))
        # Stay inside the stream: x == width is outside and gets rejected.
        x = min(nx * stream["width"], stream["width"] - 1)
        y = min(ny * stream["height"], stream["height"] - 1)
        self._notify("NotifyPointerMotionAbsolute", "(oa{sv}udd)", stream["node_id"], x, y)

    def _handle_input(self, ev):
        if not self.has_remote_desktop or not self.session_handle or not self.streams or not isinstance(ev, dict):
            return
        kind = ev.get("kind")
        try:
            if kind == "mousemove":
                self._move_pointer(ev)
            elif kind in ("mousedown", "mouseup"):
                self._move_pointer(ev)
                btn_code = {1: BTN_MIDDLE, 2: BTN_RIGHT}.get(int(ev.get("button", 0)), BTN_LEFT)
                self._notify("NotifyPointerButton", "(oa{sv}iu)", btn_code, 1 if kind == "mousedown" else 0)
            elif kind == "wheel":
                # Portal axis 0 = vertical (positive scrolls down), 1 = horizontal
                for axis, name in ((0, "deltaY"), (1, "deltaX")):
                    delta = float(ev.get(name) or 0.0)
                    if delta:
                        steps = max(1, min(10, round(abs(delta) / 100)))
                        self._notify(
                            "NotifyPointerAxisDiscrete", "(oa{sv}ui)", axis, steps if delta > 0 else -steps
                        )
            elif kind in ("keydown", "keyup"):
                evcode = key_event_to_evdev(ev)
                if evcode:
                    self._notify("NotifyKeyboardKeycode", "(oa{sv}iu)", evcode, 1 if kind == "keydown" else 0)
        except Exception as exc:
            log_err(f"input error ({kind}): {exc}")

    def _on_stdin_data(self, source, condition):
        if condition & (GLib.IO_HUP | GLib.IO_ERR):
            self.shutdown()
            return False
        try:
            chunk = os.read(source.unix_get_fd(), 65536).decode("utf-8", errors="ignore")
        except Exception:
            self.shutdown()
            return False
        if not chunk:
            self.shutdown()
            return False

        self._stdin_buf += chunk
        *lines, self._stdin_buf = self._stdin_buf.split("\n")
        messages = []
        for line in lines:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if not isinstance(msg, dict):
                continue
            # If moves piled up, only the newest position matters
            if messages and is_pointer_move(msg) and is_pointer_move(messages[-1]):
                messages[-1] = msg
            else:
                messages.append(msg)

        for msg in messages:
            cmd = msg.get("cmd")
            if cmd == "input":
                self._handle_input(msg.get("event"))
            elif cmd == "switch_stream":
                idx = int(msg.get("streamIndex", 0))
                self._start_pipeline(idx)
                emit({"type": "stream-changed", "activeStreamIndex": self.active_stream_idx})
            elif cmd == "pause":
                self._stop_pipeline()
                emit({"type": "paused"})
            elif cmd == "resume":
                if self.streams:
                    emit(
                        {
                            "type": "ready",
                            "restoreToken": self.restore_token,
                            "devices": self.devices,
                            "streams": self.streams,
                            "activeStreamIndex": self.active_stream_idx,
                            "resumed": True,
                        }
                    )
                    self._start_pipeline(self.active_stream_idx)
                else:
                    self.start()
            elif cmd == "stop":
                self.shutdown()
                return False
        return True

    def shutdown(self):
        if self.stopping:
            return
        self.stopping = True
        self._stop_pipeline()
        if self.session_handle:
            try:
                self.bus.call_sync(
                    PORTAL_BUS_NAME,
                    self.session_handle,
                    "org.freedesktop.portal.Session",
                    "Close",
                    None,
                    None,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    None,
                )
            except Exception:
                pass
            self.session_handle = None
        self._close_pipewire_remote()
        if self.loop.is_running():
            self.loop.quit()

    def run(self):
        Gst.init(None)
        channel = GLib.IOChannel.unix_new(sys.stdin.fileno())
        channel.set_encoding(None)
        channel.set_buffered(False)
        GLib.io_add_watch(channel, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, self._on_stdin_data)

        def on_sig(_sig, _frame):
            GLib.idle_add(self.shutdown)

        signal.signal(signal.SIGTERM, on_sig)
        signal.signal(signal.SIGINT, on_sig)

        GLib.idle_add(self.start)
        self.loop.run()


def main():
    restore_token = None
    for arg in sys.argv[1:]:
        if arg.startswith("--restore-token="):
            restore_token = arg.split("=", 1)[1].strip() or None

    helper = WaylandPortalHelper(restore_token=restore_token)
    helper.run()


if __name__ == "__main__":
    main()
