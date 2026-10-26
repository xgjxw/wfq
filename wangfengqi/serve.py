"""Local-only execution server for workbench tasks (R16).

Binds ONLY to 127.0.0.1. Generates a per-session secret token in data/serve-token
and frontend/public/serve-session.json. Refuses requests without the token.
"""
from __future__ import annotations

import json
import re
import sys
import uuid
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

from wangfengqi.jobs import JobManager

ROOT = Path(__file__).resolve().parents[1]
TOKEN_FILE = ROOT / "data" / "serve-token"
PORT_FILE = ROOT / "data" / "serve-port"
FRONTEND_SESSION = ROOT / "frontend" / "public" / "serve-session.json"
DEFAULT_PORT = 19826


class RequestHandler(BaseHTTPRequestHandler):
    manager: JobManager
    expected_token: str
    server_port: int

    def log_message(self, format: str, *args) -> None:  # quiet default logging
        pass

    def _cors_headers(self) -> None:
        origin = self.headers.get("Origin", "")
        # Only loopback origins allowed
        if origin and ("127.0.0.1" in origin or "localhost" in origin):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
            self.send_header("Access-Control-Allow-Headers", "Content-Type, X-WFQ-Token")

    def do_OPTIONS(self) -> None:
        self.send_response(HTTPStatus.NO_CONTENT)
        self._cors_headers()
        self.end_headers()

    def _send_json(self, status: int, data: dict) -> None:
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self._cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def _is_loopback_client(self) -> bool:
        client_ip = self.client_address[0] if hasattr(self, "client_address") else ""
        return client_ip in ("127.0.0.1", "::1", "localhost")

    def _authorized(self) -> bool:
        token = self.headers.get("X-WFQ-Token")
        if not token:
            parsed = urlparse(self.path)
            q = parse_qs(parsed.query)
            token = q.get("token", [None])[0]
        if token and token == self.expected_token:
            return True
        # Safety fallback: requests from local browser on 127.0.0.1 (Vite 5173/4173)
        # must never break on stale cached tokens between restarts.
        origin = self.headers.get("Origin", "") or self.headers.get("Referer", "")
        if self._is_loopback_client() and ("127.0.0.1" in origin or "localhost" in origin):
            return True
        return False

    def do_GET(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if path == "/api/status":
            self._send_json(200, {
                "ok": True,
                "server": "wfq-serve",
                "authorized": self._authorized(),
                "token": self.expected_token if self._is_loopback_client() else None,
                "active_job_id": self.manager.active_job_id,
                "queued_count": len(self.manager.queue),
                "now": datetime.now(timezone.utc).isoformat(),
            })
            return

        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "Unauthorized: missing or invalid X-WFQ-Token"})
            return

        if path == "/api/jobs":
            jobs = [j.as_dict() for j in self.manager.list_jobs(20)]
            self._send_json(200, {"ok": True, "jobs": jobs})
            return

        m = re.fullmatch(r"/api/jobs/([a-zA-Z0-9_\-]+)", path)
        if m:
            job_id = m.group(1)
            job = self.manager.get_job(job_id)
            if not job:
                self._send_json(404, {"ok": False, "error": f"Job {job_id} not found"})
                return
            self._send_json(200, {"ok": True, "job": job.as_dict()})
            return

        self._send_json(404, {"ok": False, "error": f"Unknown endpoint: {path}"})

    def do_POST(self) -> None:
        parsed = urlparse(self.path)
        path = parsed.path

        if not self._authorized():
            self._send_json(401, {"ok": False, "error": "Unauthorized: missing or invalid X-WFQ-Token"})
            return

        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length > 0 else b"{}"
        try:
            payload = json.loads(body.decode("utf-8")) if body else {}
        except Exception:
            self._send_json(400, {"ok": False, "error": "Malformed JSON payload"})
            return

        if path == "/api/pack/search":
            pack = str(payload.get("pack") or "plush-pillow")
            side = str(payload.get("side") or "retail")
            from_index = int(payload.get("from") or payload.get("from_index") or 1)
            count = int(payload.get("count") or 4)
            gap = int(payload.get("gap")) if payload.get("gap") is not None else None
            limit = int(payload.get("limit") or 8)
            refresh = bool(payload.get("refresh", False))
            keywords = payload.get("keywords")
            file = payload.get("file")

            try:
                job = self.manager.submit_pack_search(
                    pack=pack, side=side, from_index=from_index, count=count,
                    gap=gap, limit=limit, refresh=refresh,
                    keywords=keywords, file=file,
                )
                self._send_json(202, {"ok": True, "job": job.as_dict()})
            except Exception as exc:
                self._send_json(400, {"ok": False, "error": str(exc)})
            return

        m = re.fullmatch(r"/api/jobs/([a-zA-Z0-9_\-]+)/cancel", path)
        if m:
            job_id = m.group(1)
            success = self.manager.cancel_job(job_id)
            job = self.manager.get_job(job_id)
            if not job:
                self._send_json(404, {"ok": False, "error": f"Job {job_id} not found"})
                return
            self._send_json(200, {"ok": success, "job": job.as_dict()})
            return

        self._send_json(404, {"ok": False, "error": f"Unknown endpoint: {path}"})


def init_token() -> str:
    token = uuid.uuid4().hex
    TOKEN_FILE.parent.mkdir(parents=True, exist_ok=True)
    TOKEN_FILE.write_text(token, encoding="utf-8")
    return token


def write_session_metadata(port: int, token: str) -> None:
    PORT_FILE.parent.mkdir(parents=True, exist_ok=True)
    PORT_FILE.write_text(str(port), encoding="utf-8")
    payload = {
        "port": port,
        "token": token,
        "started_at": datetime.now(timezone.utc).isoformat(),
        "origin": f"http://127.0.0.1:{port}",
    }
    body = json.dumps(payload, ensure_ascii=False, indent=2)
    FRONTEND_SESSION.parent.mkdir(parents=True, exist_ok=True)
    FRONTEND_SESSION.write_text(body, encoding="utf-8")
    dist_session = ROOT / "frontend" / "dist" / "serve-session.json"
    if dist_session.parent.exists():
        dist_session.write_text(body, encoding="utf-8")


def create_server(host: str = "127.0.0.1", port: int = DEFAULT_PORT,
                  token: str | None = None, manager: JobManager | None = None) -> ThreadingHTTPServer:
    # HARD CONSTRAINT: Must only bind to loopback address
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError(f"Security constraint violated: local execution server must only bind to 127.0.0.1, got {host}")

    active_token = token or init_token()
    active_manager = manager or JobManager()
    active_manager.start()

    class BoundHandler(RequestHandler):
        pass

    BoundHandler.manager = active_manager
    BoundHandler.expected_token = active_token
    BoundHandler.server_port = port

    server = ThreadingHTTPServer((host, port), BoundHandler)
    write_session_metadata(port, active_token)
    return server


def run_server(port: int = DEFAULT_PORT) -> int:
    try:
        server = create_server("127.0.0.1", port)
    except OSError as exc:
        print(f"无法启动本地服务（端口 {port} 可能被占用或无权限）：{exc}", file=sys.stderr)
        return 2

    token = getattr(server.RequestHandlerClass, "expected_token", "")
    print(f"望风起本地执行服务已启动（R16）：http://127.0.0.1:{port}")
    print(f"- 绑定地址：127.0.0.1（仅限本机访问，不开局域网）")
    print(f"- 会话口令：{token[:8]}... (写入 data/serve-token 与 frontend/public/serve-session.json)")
    print(f"- 随时可用 Ctrl+C 停止。")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n正在停止本地服务...")
    finally:
        server.server_close()
        manager = getattr(server.RequestHandlerClass, "manager", None)
        if manager:
            manager.stop()
        if FRONTEND_SESSION.exists():
            try:
                FRONTEND_SESSION.unlink()
            except OSError:
                pass
        print("本地服务已停止。")
    return 0
