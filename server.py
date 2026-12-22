"""Sideband: static files and in-memory WebRTC signaling. No file uploads."""

import argparse
import json
import os
import re
import secrets
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
from urllib.parse import urlsplit

PUBLIC = Path(__file__).with_name("public")
ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"
ROOMS = {}
ATTEMPTS = {}
LOCK = threading.Lock()
STUN = [url.strip() for url in os.environ.get(
    "SIDEBAND_STUN", "stun:stun.l.google.com:19302"
).split(",") if url.strip().startswith("stun:")]
STATIC = {"/": ("index.html", "text/html"), "/app.js": ("app.js", "text/javascript"),
          "/style.css": ("style.css", "text/css"), "/mark.svg": ("mark.svg", "image/svg+xml"),
          "/globe.js": ("globe.js", "text/javascript"), "/coastline.json": ("coastline.json", "application/json"),
          "/vendor/zip-core.min.js": ("vendor/zip-core.min.js", "text/javascript")}
PRIVATE_LANS = tuple(IPv4Network(net) for net in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def expire_rooms(now):
    for code, room in list(ROOMS.items()):
        if now >= room["expires"] or (room["guest"] and min(room["seen"].values()) + 90 < now):
            del ROOMS[code]


class Server(ThreadingHTTPServer):
    next_cleanup = 0

    def service_actions(self):
        now = time.monotonic()
        if now >= self.next_cleanup:
            with LOCK:
                expire_rooms(now)
                for key, (until, _) in list(ATTEMPTS.items()):
                    if until <= now:
                        del ATTEMPTS[key]
            self.next_cleanup = now + 10


class Handler(BaseHTTPRequestHandler):
    def on_lan(self):
        lan = self.server.lan
        return lan is not None and IPv4Address(self.client_address[0]) in lan

    def log_message(self, *_):
        # Keep invite credentials and connection metadata out of access logs.
        pass

    def reply(self, status, payload, content_type="application/json"):
        if isinstance(payload, dict):
            payload = json.dumps(payload, separators=(",", ":")).encode()
        self.send_response(status)
        self.send_header("Content-Type", f"{content_type}; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Content-Security-Policy",
                         "default-src 'self'; style-src 'self'; script-src 'self'; "
                         "connect-src 'self' blob:; object-src 'none'; base-uri 'none'; "
                         "frame-ancestors 'none'; form-action 'self'")
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        path = urlsplit(self.path).path
        if path == "/api/config":
            return self.reply(200, {"iceServers": [{"urls": STUN}] if STUN else [], "nearby": self.on_lan()})
        if path in STATIC:
            filename, mime = STATIC[path]
            return self.reply(200, (PUBLIC / filename).read_bytes(), mime)
        self.reply(404, {"error": "Not found."})

    def do_POST(self):
        path = urlsplit(self.path).path
        if path not in {"/api/room", "/api/join", "/api/poll", "/api/signal", "/api/leave"}:
            return self.reply(404, {"error": "Not found."})
        if self.headers.get_content_type() != "application/json" or self.headers.get("Sec-Fetch-Site") == "cross-site":
            return self.reply(415, {"error": "Expected a same-site JSON request."})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= 24576:
                return self.reply(413, {"error": "Invalid request size."})
            self.connection.settimeout(10)
            data = json.loads(self.rfile.read(size))
            if not isinstance(data, dict):
                raise ValueError()
        except (ValueError, OSError, RecursionError):
            return self.reply(400, {"error": "Invalid request."})
        with LOCK:
            status, result = self.dispatch(path, data, time.monotonic())
        self.reply(status, result)

    def dispatch(self, path, data, now):
        expire_rooms(now)
        if path in ("/api/room", "/api/join"):
            key = self.client_address[0], path
            until, count = ATTEMPTS.get(key, (now + 60, 0))
            if until <= now:
                until, count = now + 60, 0
            if count >= 30:
                return 429, {"error": "Too many attempts. Try again in a minute."}
            ATTEMPTS[key] = (until, count + 1)
        if path == "/api/room":
            if len(ROOMS) >= 500:
                return 503, {"error": "Pairing server is busy. Try again shortly."}
            code = "".join(secrets.choice(ALPHABET) for _ in range(10))
            while code in ROOMS:
                code = "".join(secrets.choice(ALPHABET) for _ in range(10))
            token = secrets.token_urlsafe(32)
            ROOMS[code] = {"host": token, "guest": None, "expires": now + 600, "host_lan": self.on_lan(),
                           "seen": {"host": now}, "queue": {"host": [], "guest": []}}
            return 201, {"code": code, "token": token}
        code = data.get("code")
        discovery = data.get("nearbyId")
        if path == "/api/join" and isinstance(discovery, str) and self.on_lan():
            code = next((key for key, candidate in ROOMS.items()
                         if candidate.get("visible") == discovery and not candidate["guest"]
                         and candidate["seen"]["host"] + 12 >= now), None)
        if not isinstance(code, str) or not re.fullmatch(f"[{ALPHABET}]{{10}}", code) or code not in ROOMS:
            return 404, {"error": "Pairing code not found or expired. Ask for a new one."}
        room = ROOMS[code]
        if path == "/api/join":
            if room["guest"]:
                return 409, {"error": "That code already has a second device."}
            if room["seen"]["host"] + 30 < now:
                return 409, {"error": "Open Sideband on the sending device first."}
            room["guest"] = token = secrets.token_urlsafe(32)
            room["same_lan"] = room["host_lan"] and self.on_lan()
            room.pop("visible", None)
            room["seen"]["guest"] = now
            room["expires"] = now + 21600
            return 200, {"code": code, "token": token, "sameLan": room["same_lan"]}
        token = data.get("token")
        role = next((r for r in ("host", "guest") if isinstance(token, str)
                     and token.isascii() and room[r] and secrets.compare_digest(room[r], token)), None)
        if not role:
            return 403, {"error": "This device is not paired."}
        room["seen"][role] = now
        if path == "/api/leave":
            del ROOMS[code]
            return 200, {}
        if path == "/api/poll":
            messages = room["queue"][role]
            room["queue"][role] = []
            nearby = []
            if role == "host" and not room["guest"]:
                if self.on_lan() and data.get("discover") is True:
                    if "visible" not in room:
                        room["visible"] = secrets.token_hex(12)
                    nearby = [{"id": other["visible"], "name": "Device " + other["visible"][-5:].upper()}
                              for key, other in ROOMS.items() if key != code and "visible" in other
                              and not other["guest"] and other["seen"]["host"] + 12 >= now][:16]
                else:
                    room.pop("visible", None)
            visibility = room.get("visible")
            return 200, {"paired": bool(room["guest"]), "messages": messages, "nearby": nearby,
                         "nearbyName": "Device " + visibility[-5:].upper() if visibility else None,
                         "sameLan": room.get("same_lan", False)}
        other = "guest" if role == "host" else "host"
        signal = data.get("signal")
        if not room[other] or not isinstance(signal, dict):
            return 400, {"error": "No device to signal."}
        kind = signal.get("kind")
        value = signal.get("value")
        expected = "offer" if role == "host" else "answer"
        if kind == expected and isinstance(value, dict) and value.get("type") == expected \
                and isinstance(value.get("sdp"), str) and len(value["sdp"]) <= 16000:
            clean = {"type": expected, "sdp": value["sdp"]}
        elif kind == "ice" and isinstance(value, dict) and isinstance(value.get("candidate"), str) \
                and len(value["candidate"]) <= 2048 and " typ relay" not in value["candidate"]:
            clean = {"candidate": value["candidate"]}
            if isinstance(value.get("sdpMid"), str):
                clean["sdpMid"] = value["sdpMid"][:32]
            if isinstance(value.get("sdpMLineIndex"), int) and 0 <= value["sdpMLineIndex"] < 16:
                clean["sdpMLineIndex"] = value["sdpMLineIndex"]
        else:
            return 400, {"error": "Invalid connection message."}
        queue = room["queue"][other]
        if len(queue) >= 100:
            return 429, {"error": "Pairing message limit reached."}
        queue.append({"kind": kind, "value": clean})
        return 200, {}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--host", default="0.0.0.0")
    parser.add_argument("--port", type=int, default=int(os.environ.get("PORT", "8000")))
    parser.add_argument("--lan-cidr", default=os.environ.get("SIDEBAND_LAN_CIDR"),
                        help="Private IPv4 subnet for opt-in discovery (direct LAN access only)")
    args = parser.parse_args()
    lan = None
    if args.lan_cidr:
        try:
            lan = IPv4Network(args.lan_cidr, strict=True)
        except ValueError as error:
            parser.error(str(error))
        if not any(lan.subnet_of(private) for private in PRIVATE_LANS):
            parser.error("--lan-cidr must be inside a private IPv4 range")
    with Server((args.host, args.port), Handler) as server:
        server.lan = lan
        print(f"Sideband is listening on http://{args.host}:{args.port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
