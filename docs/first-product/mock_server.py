#!/usr/bin/env python3
"""A tiny stand-in for the Falcore API, so you can run the tutorial offline and for free.

    python3 mock_server.py                 # listens on http://127.0.0.1:8099
    MOCK_FAIL=quota python3 mock_server.py   # every compose call answers 402 QUOTA_EXCEEDED
    MOCK_FAIL=ratelimit python3 mock_server.py

It answers the routes the tutorial uses (usage, wave, composer, background requests, download links, files, chat and client tools) with the
same envelope as the real API. Generated audio is one second of silence. This is NOT the real service: use a fal_test_ key against
https://api.falcorelabs.com to see the real thing (also free).
"""
from __future__ import annotations

import io
import json
import os
import struct
import sys
import threading
import uuid
import wave
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, urlparse

PORT = int(os.environ.get("MOCK_PORT", "8099"))
FAIL = os.environ.get("MOCK_FAIL", "")
JOBS: dict[str, dict] = {}   # request_id -> {"polls": int, "envelope": {...}}
LOCK = threading.Lock()
SPENT = 0
TOOLS: dict[str, dict[str, dict]] = {}   # client_id -> tool name -> definition (what the gateway keeps for GET /v1/tools)
MOCK_REFUSED = {"wave", "composer", "chat"}   # stand-in for the real server's rule that a client tool may not shadow a server tool


def silence() -> bytes:
    buf = io.BytesIO()
    with wave.open(buf, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(22050)
        w.writeframes(struct.pack("<h", 0) * 22050)
    return buf.getvalue()


def file(kind: str, role: str, fmt: str, plumes: int, session: str) -> dict:
    return {"file_id": f"fil_{uuid.uuid4().hex[:24]}", "kind": kind, "role": role, "format": fmt, "duration": 1.0, "size_bytes": 44144,
            "plumes": plumes, "expires_at": "2027-01-01T00:00:00Z"}


def envelope(session: str | None, status: str, data, files, plumes: int, request_id: str | None = None) -> dict:
    return {"success": True, "request_id": request_id or f"req_{uuid.uuid4().hex[:20]}", "service": "mock", "session_id": session, "status": status,
            "data": data, "files": files, "usage": {"plumes": plumes}, "error": None}


def error(status: int, code: str, message: str, details=None) -> tuple[int, dict, dict]:
    body = {"success": False, "request_id": f"req_{uuid.uuid4().hex[:20]}", "service": "gateway", "session_id": None, "status": "failed", "data": None,
            "files": [], "usage": {"plumes": 0}, "error": {"code": code, "message": message, "retryable": code == "RATE_LIMITED", **({"details": details} if details else {})}}
    return status, body, ({"Retry-After": "1"} if code == "RATE_LIMITED" else {})


def sse(*frames: tuple[str, dict], session: str = "mock-session") -> bytes:
    out = ""
    for event, data in frames:
        out += f"event: {event}\ndata: " + json.dumps({"event": event, "service": "mock", "session_id": session, "request_id": "req_mock", "data": data}) + "\n\n"
    return out.encode()


def register_tools(body: dict) -> dict:
    """Catalyst's answer to POST /v1/tools ({accepted, rejected}); the copy GET /v1/tools reads follows the same rules as the gateway."""
    client, mode, tools = body["client_id"], body.get("mode", "upsert"), body.get("tools", [])
    names = [t["name"] for t in tools]
    if mode == "delete":
        with LOCK:
            for n in names:
                TOOLS.get(client, {}).pop(n, None)
        return {"success": True, "accepted": names, "rejected": []}
    rejected = [{"name": n, "reason": "collides with a server tool"} for n in names if n in MOCK_REFUSED]
    accepted = [t for t in tools if t["name"] not in MOCK_REFUSED]
    with LOCK:
        if accepted and mode == "replace":
            TOOLS[client] = {}
        for t in accepted:
            TOOLS.setdefault(client, {})[t["name"]] = {"name": t["name"], "description": t.get("description", ""), "input_schema": t.get("input_schema", {})}
    return {"success": True, "accepted": [t["name"] for t in accepted], "rejected": rejected}


def compose_files(session: str) -> list[dict]:
    return [file("audio", "master", "mp3", 40, session)] + [file("stem", r, "mid", 0, session) for r in ("Grand Piano", "Solo Contrabass", "Vibraphone")]


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # one quiet line per request
        sys.stderr.write(f"  mock: {self.command} {self.path.split('?')[0]} -> {args[1] if len(args) > 1 else ''}\n")

    def send(self, status: int, body, headers: dict | None = None, raw: bytes | None = None, ctype="application/json") -> None:
        data = raw if raw is not None else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        for k, v in (headers or {}).items():
            self.send_header(k, v)
        self.end_headers()
        self.wfile.write(data)

    def authed(self) -> bool:
        if self.headers.get("Authorization", "").startswith("Bearer fal_"):
            return True
        self.send(*error(401, "UNAUTHORIZED", "Invalid or revoked API key.")[:2])
        return False

    def do_GET(self) -> None:
        global SPENT
        path = self.path.split("?")[0]
        if path.startswith("/v1/files/"):   # a signed link: no key needed
            return self.send(200, None, raw=silence(), ctype="audio/wav")
        if not self.authed():
            return
        if path == "/v1/usage":
            with LOCK:
                return self.send(200, envelope(None, "completed", {"key": {"mode": "test"}, "plumes": {"remaining": 1000 - SPENT, "used": SPENT, "exhausted": False, "exhausted_at": None},
                                                                  "requests": 0, "limits": {"requests_per_minute": 60}, "webhook_configured": False}, [], 0))
        if path == "/v1/tools":   # answered by the gateway from its copy of what Catalyst accepted
            wanted = parse_qs(urlparse(self.path).query).get("client_id", [None])[0]
            with LOCK:
                rows = [{"client_id": c, "name": n, "description": t["description"], "input_schema": t["input_schema"], "updated_at": 1790000000}
                        for c, tools in sorted(TOOLS.items()) if wanted in (None, c) for n, t in sorted(tools.items())]
            clients: dict[str, list[str]] = {}
            for r in rows:
                clients.setdefault(r["client_id"], []).append(r["name"])
            return self.send(200, envelope(None, "completed", {"count": len(rows), "tools": rows, "clients": clients}, [], 0), {"x-plumes-charged": "0"})
        if path.startswith("/v1/requests/"):
            rid = path.rsplit("/", 1)[1]
            with LOCK:
                job = JOBS.get(rid)
                if not job:
                    return self.send(*error(404, "NOT_FOUND", "No such request.")[:2])
                job["polls"] += 1
                done = job["polls"] >= 2
            env = job["envelope"]
            state = {"id": rid, "kind": "composer", "session_id": env["session_id"], "status": "completed" if done else "running", "async": True, "progress": {}}
            body = envelope(env["session_id"], "completed" if done else "running", {"request": state, "result": env["data"] if done else None, "poll_after_seconds": None if done else 1},
                            env["files"] if done else [], env["usage"]["plumes"] if done else 0, rid)
            return self.send(200, body)
        self.send(*error(404, "NOT_FOUND", f"No route {path}.")[:2])

    def do_POST(self) -> None:
        global SPENT
        if not self.authed():
            return
        length = int(self.headers.get("Content-Length") or 0)
        try:
            body = json.loads(self.rfile.read(length) or b"{}")
        except ValueError:
            return self.send(*error(422, "INVALID_REQUEST", "Body is not JSON.")[:2])
        path = self.path.split("?")[0]
        session = body.get("session_id") or "mock-session"
        if path == "/v1/wave":
            inp = body.get("input", {})
            prompts = inp.get("prompts") or [inp.get("prompt")]
            files = [file("audio", "sound", "wav", 5, session) for _ in prompts]
            with LOCK:
                SPENT += 5 * len(files)
            return self.send(200, envelope(session, "completed", {"count": len(files), "requested": len(files), "failed": 0}, files, 5 * len(files)))
        if path == "/v1/composer/compose":
            if FAIL == "quota":
                return self.send(*error(402, "QUOTA_EXCEEDED", "This API user has run out of PLUMES.", {"balance": 0, "required": 40, "unit": "PLUMES"})[:2])
            if FAIL == "ratelimit":
                s, b, h = error(429, "RATE_LIMITED", "Too many requests.")
                return self.send(s, b, h)
            files = compose_files(session)
            data = {"genre": "Ambient", "mood": "calm", "bpm": 70, "key": "D minor", "effort": body.get("options", {}).get("effort", "low"), "message": "Here is your track."}
            with LOCK:
                SPENT += 40
            if body.get("options", {}).get("async"):
                rid = f"req_{uuid.uuid4().hex[:20]}"
                with LOCK:
                    JOBS[rid] = {"polls": 0, "envelope": envelope(session, "completed", data, files, 40, rid)}
                state = {"id": rid, "kind": "composer", "session_id": session, "status": "queued", "async": True, "progress": {}}
                return self.send(202, envelope(session, "queued", {"request": state, "result": None, "poll_after_seconds": 1}, [], 0, rid))
            return self.send(200, envelope(session, "completed", data, files, 40))
        if path == "/v1/tools":
            if "client_id" not in body or not isinstance(body.get("tools"), list):
                return self.send(*error(422, "INVALID_REQUEST", "client_id and tools are required.")[:2])
            return self.send(200, register_tools(body))
        if path == "/v1/chat":
            client = body.get("client_id")
            with LOCK:
                tools = list(TOOLS.get(client, {}).values()) if client else []
            if "text/event-stream" in self.headers.get("Accept", "") or (body.get("options") or {}).get("stream"):
                if body.get("client_tool_result"):
                    ok = body["client_tool_result"].get("result", {}).get("success")
                    reply = "Done, it is on the timeline." if ok else "That did not work."
                    return self.send(200, None, raw=sse(("started", {}), ("done", {"summary": {"reply": reply, "status": "completed"}, "files": [], "usage": {"plumes": 0}}), session=session), ctype="text/event-stream")
                if tools:
                    call = {"tool_call_id": "tc_1", "tool_name": tools[0]["name"], "arguments": {"file_id": "fil_demo", "start": 2.5}, "files": []}
                    return self.send(200, None, raw=sse(("started", {}), ("tool_call", call), session=session), ctype="text/event-stream")
                return self.send(200, None, raw=sse(("started", {}), ("done", {"summary": {"reply": "Hello! What sound do you need?", "status": "completed"}, "files": [], "usage": {"plumes": 0}}), session=session), ctype="text/event-stream")
            return self.send(200, envelope(session, "completed", {"reply": "Hello! What sound do you need?"}, [], 0))
        if path == "/v1/download":
            host = self.headers.get("Host", f"127.0.0.1:{PORT}")
            return self.send(200, envelope(session, "completed", {"url": f"http://{host}/v1/files/{uuid.uuid4().hex}", "expires_at": "2027-01-01T00:00:00Z", "file_id": body.get("file_id")}, [], 0))
        self.send(*error(404, "NOT_FOUND", f"No route {path}.")[:2])


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    print(f"Mock Falcore API on http://127.0.0.1:{PORT}  (MOCK_FAIL={FAIL or 'off'}). Ctrl+C to stop.", file=sys.stderr)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
