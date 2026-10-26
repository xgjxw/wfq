"""Tests for local HTTP execution server and security guards (R16)."""
from __future__ import annotations

import json
import sys
import tempfile
import threading
import time
import unittest
from unittest import mock
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi.jobs import JobManager
from wangfengqi.serve import create_server


class TestServeSecurity(unittest.TestCase):
    def test_refuses_non_loopback_host(self):
        with self.assertRaises(ValueError):
            create_server(host="0.0.0.0", port=19999)
        with self.assertRaises(ValueError):
            create_server(host="192.168.1.100", port=19999)


class TestServeApi(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.token = "test-secret-token-12345"
        cls.port = 19927
        cls.session_patch = mock.patch("wangfengqi.serve.FRONTEND_SESSION", Path(cls.temp.name) / "serve-session.json")
        cls.token_patch = mock.patch("wangfengqi.serve.TOKEN_FILE", Path(cls.temp.name) / "serve-token")
        cls.port_patch = mock.patch("wangfengqi.serve.PORT_FILE", Path(cls.temp.name) / "serve-port")
        cls.session_patch.start()
        cls.token_patch.start()
        cls.port_patch.start()

        cls.manager = JobManager(root_dir=Path(cls.temp.name))
        cls.server = create_server(host="127.0.0.1", port=cls.port, token=cls.token, manager=cls.manager)
        cls.thread = threading.Thread(target=cls.server.serve_forever, daemon=True)
        cls.thread.start()
        time.sleep(0.2)

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.server.server_close()
        cls.manager.stop()
        cls.session_patch.stop()
        cls.token_patch.stop()
        cls.port_patch.stop()
        cls.temp.cleanup()

    def _req(self, path: str, method: str = "GET", body: dict | None = None, token: str | None = None):
        url = f"http://127.0.0.1:{self.port}{path}"
        data = json.dumps(body).encode("utf-8") if body is not None else None
        headers = {"Content-Type": "application/json"}
        if token is not None:
            headers["X-WFQ-Token"] = token
        req = Request(url, data=data, headers=headers, method=method)
        return urlopen(req, timeout=5)

    def test_status_endpoint_is_public_and_reports_unauthorized(self):
        with self._req("/api/status") as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertFalse(data["authorized"])

    def test_jobs_endpoint_without_token_returns_401(self):
        with self.assertRaises(HTTPError) as ctx:
            self._req("/api/jobs")
        self.assertEqual(ctx.exception.code, 401)

    def test_submit_job_and_poll_status_with_token(self):
        # 1. Submit search job
        payload = {"pack": "test-pack", "side": "retail", "from": 1, "count": 2, "refresh": True}
        with self._req("/api/pack/search", method="POST", body=payload, token=self.token) as resp:
            self.assertEqual(resp.status, 202)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            job_id = data["job"]["id"]
            self.assertTrue(job_id.startswith("job-"))

        # 2. Get job status
        with self._req(f"/api/jobs/{job_id}", token=self.token) as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertEqual(data["job"]["id"], job_id)

        # 3. Cancel job
        with self._req(f"/api/jobs/{job_id}/cancel", method="POST", token=self.token) as resp:
            self.assertEqual(resp.status, 200)
            data = json.loads(resp.read().decode("utf-8"))
            self.assertTrue(data["ok"])
            self.assertEqual(data["job"]["status"], "stopped")
