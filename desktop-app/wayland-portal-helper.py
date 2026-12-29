#!/usr/bin/env python3
"""
Remo GNOME Wayland Portal Helper
Uses org.freedesktop.portal.RemoteDesktop + org.freedesktop.portal.ScreenCast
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


def make_token(prefix="remo"):
    return f"{prefix}_{int(time.time() * 1000)}_{random.randint(1000, 99999)}"


class WaylandPortalHelper:
    def __init__(self, restore_token=None, max_width=1280, fps=12, quality=62):
        self.restore_token = restore_token or None
        self.max_width = max_width
        self.fps = fps
        self.quality = quality
        self.min_frame_interval = 1.0 / max(1, fps)
        self.last_frame_ts = 0.0

        self.loop = GLib.MainLoop()
        self.bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
        self.sender_name = self.bus.get_unique_name()[1:].replace(".", "_")

        self.rd_version = self._get_iface_version(REMOTE_DESKTOP_IFACE)
        self.sc_version = self._get_iface_version(SCREEN_CAST_IFACE)

        self.session_handle = None
        self.pipewire_fd = None
        self.streams = []  # list of dicts: {node_id, width, height, index, label}
        self.active_stream_idx = 0
        self.pipeline = None
        self.stopping = False
        self._stdin_buf = ""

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
            return 1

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
        token = make_token("req")
        sess_token = make_token("sess")
        options = {
            "handle_token": GLib.Variant("s", token),
            "session_handle_token": GLib.Variant("s", sess_token),
        }
        self._call_portal_request(
            REMOTE_DESKTOP_IFACE,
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

        self._select_devices()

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
        if self.sc_version >= 2:
            options["cursor_mode"] = GLib.Variant("u", 2)  # embedded cursor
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
            REMOTE_DESKTOP_IFACE,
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
        for idx, item in enumerate(raw_streams):
            node_id, props = item
            size = props.get("size") or (1920, 1080)
            w, h = int(size[0]), int(size[1])
            self.streams.append(
                {
                    "id": f"wayland:{node_id}",
                    "node_id": int(node_id),
                    "width": w,
                    "height": h,
                    "index": idx + 1,
                    "isPrimary": idx == 0,
                    "label": f"Screen {idx + 1} (Primary)" if idx == 0 else f"Screen {idx + 1}",
                }
            )

        if not self.streams:
            emit({"type": "error", "message": "Portal returned no screen streams."})
            self.shutdown()
            return

        # Open PipeWire remote FD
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
        except Exception as exc:
            emit({"type": "error", "message": f"OpenPipeWireRemote failed: {exc}"})
            self.shutdown()
            return

        devices = int(results.get("devices") or 0)
        emit(
            {
                "type": "ready",
                "restoreToken": self.restore_token,
                "devices": devices,
                "streams": self.streams,
                "activeStreamIndex": self.active_stream_idx,
            }
        )

        self._start_pipeline(self.active_stream_idx)

    def _stop_pipeline(self):
        if self.pipeline is not None:
            try:
                self.pipeline.set_state(Gst.State.NULL)
            except Exception:
                pass
            self.pipeline = None

    def _start_pipeline(self, stream_idx):
        self._stop_pipeline()
        if not self.streams or self.pipewire_fd is None:
            return
        if stream_idx < 0 or stream_idx >= len(self.streams):
            stream_idx = 0
        self.active_stream_idx = stream_idx
        stream = self.streams[stream_idx]
        node_id = stream["node_id"]
        src_w = max(1, stream["width"])
        src_h = max(1, stream["height"])

        scale = min(1.0, float(self.max_width) / float(src_w))
        out_w = max(2, int(round(src_w * scale / 2.0) * 2))
        out_h = max(2, int(round(src_h * scale / 2.0) * 2))

        pipe_str = (
            f"pipewiresrc fd={self.pipewire_fd} path={node_id} do-timestamp=true keepalive-time=1000 "
            f"! videoconvert "
            f"! videoscale "
            f"! video/x-raw,width={out_w},height={out_h} "
            f"! jpegenc quality={self.quality} "
            f"! appsink name=sink emit-signals=true max-buffers=1 drop=true sync=false"
        )
        try:
            self.pipeline = Gst.parse_launch(pipe_str)
            sink = self.pipeline.get_by_name("sink")
            sink.connect("new-sample", self._on_new_sample, stream_idx, out_w, out_h)
            self.pipeline.set_state(Gst.State.PLAYING)
        except Exception as exc:
            emit({"type": "error", "message": f"GStreamer pipeline error: {exc}"})

    def _on_new_sample(self, sink, stream_idx, out_w, out_h):
        sample = sink.emit("pull-sample")
        if sample is None:
            return Gst.FlowReturn.OK

        now = time.monotonic()
        if (now - self.last_frame_ts) < self.min_frame_interval:
            return Gst.FlowReturn.OK
        self.last_frame_ts = now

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
                    "width": out_w,
                    "height": out_h,
                }
            )
        finally:
            buf.unmap(map_info)
        return Gst.FlowReturn.OK

    def _handle_input(self, ev):
        if not self.session_handle or not self.streams or not isinstance(ev, dict):
            return
        kind = ev.get("kind")
        stream = self.streams[self.active_stream_idx]
        node_id = int(stream["node_id"])
        w = max(1, int(stream["width"]))
        h = max(1, int(stream["height"]))

        try:
            if kind == "mousemove":
                nx = max(0.0, min(1.0, float(ev.get("nx", 0.0))))
                ny = max(0.0, min(1.0, float(ev.get("ny", 0.0))))
                self.bus.call_sync(
                    PORTAL_BUS_NAME,
                    PORTAL_OBJ_PATH,
                    REMOTE_DESKTOP_IFACE,
                    "NotifyPointerMotionAbsolute",
                    GLib.Variant("(oa{sv}udd)", (self.session_handle, {}, node_id, nx * w, ny * h)),
                    None,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    None,
                )
            elif kind in ("mousedown", "mouseup"):
                nx = max(0.0, min(1.0, float(ev.get("nx", 0.0))))
                ny = max(0.0, min(1.0, float(ev.get("ny", 0.0))))
                if kind == "mousedown":
                    self.bus.call_sync(
                        PORTAL_BUS_NAME,
                        PORTAL_OBJ_PATH,
                        REMOTE_DESKTOP_IFACE,
                        "NotifyPointerMotionAbsolute",
                        GLib.Variant("(oa{sv}udd)", (self.session_handle, {}, node_id, nx * w, ny * h)),
                        None,
                        Gio.DBusCallFlags.NONE,
                        -1,
                        None,
                    )
                btn_idx = int(ev.get("button", 0))
                btn_code = BTN_RIGHT if btn_idx == 2 else (BTN_MIDDLE if btn_idx == 1 else BTN_LEFT)
                state = 1 if kind == "mousedown" else 0
                self.bus.call_sync(
                    PORTAL_BUS_NAME,
                    PORTAL_OBJ_PATH,
                    REMOTE_DESKTOP_IFACE,
                    "NotifyPointerButton",
                    GLib.Variant("(oa{sv}iu)", (self.session_handle, {}, btn_code, state)),
                    None,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    None,
                )
            elif kind == "wheel":
                delta_y = float(ev.get("deltaY", 0.0))
                steps = -1 if delta_y > 0 else 1
                self.bus.call_sync(
                    PORTAL_BUS_NAME,
                    PORTAL_OBJ_PATH,
                    REMOTE_DESKTOP_IFACE,
                    "NotifyPointerAxisDiscrete",
                    GLib.Variant("(oa{sv}ui)", (self.session_handle, {}, 0, steps)),
                    None,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    None,
                )
            elif kind in ("keydown", "keyup"):
                key = ev.get("key")
                if not isinstance(key, str):
                    return
                raw = key.lower() if len(key) == 1 else key
                evcode = EVDEV_KEY_MAP.get(raw) or EVDEV_KEY_MAP.get(key)
                if not evcode:
                    return
                state = 1 if kind == "keydown" else 0
                self.bus.call_sync(
                    PORTAL_BUS_NAME,
                    PORTAL_OBJ_PATH,
                    REMOTE_DESKTOP_IFACE,
                    "NotifyKeyboardKeycode",
                    GLib.Variant("(oa{sv}iu)", (self.session_handle, {}, evcode, state)),
                    None,
                    Gio.DBusCallFlags.NONE,
                    -1,
                    None,
                )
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
        while "\n" in self._stdin_buf:
            line, self._stdin_buf = self._stdin_buf.split("\n", 1)
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except Exception:
                continue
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
                if self.streams and self.pipewire_fd is not None:
                    emit(
                        {
                            "type": "ready",
                            "restoreToken": self.restore_token,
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
        if self.pipewire_fd is not None:
            try:
                os.close(self.pipewire_fd)
            except Exception:
                pass
            self.pipewire_fd = None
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
