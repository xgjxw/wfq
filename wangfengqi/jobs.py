"""Job lifecycle and single-worker execution for local workbench commands (R16).

No web framework dependency: runs CLI subcommands as supervised subprocesses,
tracks progress (N/total + current keyword), keeps a bounded log tail, and
allows cancellation within 3 seconds.
"""
from __future__ import annotations

import collections
import os
import re
import subprocess
import sys
import threading
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PROGRESS_RE = re.compile(r">>>\s*\[(\d+)/(\d+)\]\s*(.+)")
STEP_RE = re.compile(r"---\s*(\d+)\.\s*(.+?)\s*---")


@dataclass
class Job:
    id: str
    command: list[str]
    description: str
    status: str = "queued"  # queued, running, done, stopped, error
    created_at: str = field(default_factory=lambda: datetime.now(timezone.utc).isoformat())
    started_at: str | None = None
    finished_at: str | None = None
    exit_code: int | None = None
    total: int = 0
    done: int = 0
    current_keyword: str | None = None
    log_tail: collections.deque = field(default_factory=lambda: collections.deque(maxlen=200))
    error_message: str | None = None
    process: subprocess.Popen | None = field(default=None, repr=False)

    def as_dict(self) -> dict:
        return {
            "id": self.id,
            "description": self.description,
            "status": self.status,
            "created_at": self.created_at,
            "started_at": self.started_at,
            "finished_at": self.finished_at,
            "exit_code": self.exit_code,
            "total": self.total,
            "done": self.done,
            "current_keyword": self.current_keyword,
            "log_tail": list(self.log_tail),
            "error_message": self.error_message,
        }


class JobManager:
    def __init__(self, python_executable: str = sys.executable, root_dir: Path = ROOT):
        self.python_executable = python_executable
        self.root_dir = root_dir
        self.jobs: dict[str, Job] = {}
        self.queue: collections.deque[str] = collections.deque()
        self.active_job_id: str | None = None
        self.lock = threading.RLock()
        self._stop_event = threading.Event()
        self._worker_thread: threading.Thread | None = None

    def start(self) -> None:
        with self.lock:
            if self._worker_thread is None or not self._worker_thread.is_alive():
                self._stop_event.clear()
                self._worker_thread = threading.Thread(target=self._run_loop, daemon=True, name="wfq-job-worker")
                self._worker_thread.start()

    def stop(self) -> None:
        self._stop_event.set()
        with self.lock:
            if self.active_job_id:
                self.cancel_job(self.active_job_id)

    def submit(self, args: list[str], description: str) -> Job:
        job_id = f"job-{datetime.now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
        command = [self.python_executable, "-m", "wangfengqi", *args]
        job = Job(id=job_id, command=command, description=description)
        with self.lock:
            self.jobs[job_id] = job
            self.queue.append(job_id)
        self.start()
        return job

    def submit_pack_search(self, *, pack: str = "plush-pillow", side: str = "retail",
                           from_index: int = 1, count: int = 4, gap: int | None = None,
                           limit: int = 8, refresh: bool = False,
                           keywords: str | None = None, file: str | None = None) -> Job:
        args = ["pack", "search", "--pack", pack, "--side", side,
                "--from", str(from_index), "--count", str(count),
                "--limit", str(limit)]
        if gap is not None:
            args.extend(["--gap", str(gap)])
        if refresh:
            args.append("--refresh")
        if keywords:
            args.extend(["--keywords", keywords])
        if file:
            args.extend(["--file", file])
        desc = f"词包 {pack} · {side} · 组 {from_index}–{from_index + count - 1}"
        return self.submit(args, desc)

    def get_job(self, job_id: str) -> Job | None:
        with self.lock:
            return self.jobs.get(job_id)

    def list_jobs(self, limit: int = 15) -> list[Job]:
        with self.lock:
            return [self.jobs[k] for k in list(self.jobs.keys())[-limit:]][::-1]

    def cancel_job(self, job_id: str) -> bool:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job:
                return False
            if job.status == "queued":
                job.status = "stopped"
                job.finished_at = datetime.now(timezone.utc).isoformat()
                job.error_message = "已由用户取消"
                try:
                    self.queue.remove(job_id)
                except ValueError:
                    pass
                return True
            if job.status == "running" and job.process:
                self._terminate_proc(job.process)
                job.status = "stopped"
                job.finished_at = datetime.now(timezone.utc).isoformat()
                job.error_message = "已由用户中断进程"
                return True
            return False

    def _terminate_proc(self, proc: subprocess.Popen) -> None:
        try:
            if sys.platform == "win32":
                subprocess.run(
                    ["taskkill", "/F", "/T", "/PID", str(proc.pid)],
                    capture_output=True, timeout=3, check=False,
                )
            else:
                proc.terminate()
                try:
                    proc.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    proc.kill()
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass

    def _run_loop(self) -> None:
        while not self._stop_event.is_set():
            job_id = None
            with self.lock:
                if self.queue:
                    job_id = self.queue.popleft()
                    self.active_job_id = job_id
                else:
                    self.active_job_id = None
            if not job_id:
                time.sleep(0.5)
                continue
            self._execute_one(job_id)

    def _execute_one(self, job_id: str) -> None:
        with self.lock:
            job = self.jobs.get(job_id)
            if not job or job.status != "queued":
                return
            job.status = "running"
            job.started_at = datetime.now(timezone.utc).isoformat()

        env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"}
        try:
            proc = subprocess.Popen(
                job.command,
                cwd=str(self.root_dir),
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                env=env,
                text=True,
                encoding="utf-8",
                errors="replace",
                bufsize=1,
            )
            with self.lock:
                job.process = proc

            if proc.stdout:
                for line in iter(proc.stdout.readline, ""):
                    cleaned = line.rstrip()
                    with self.lock:
                        job.log_tail.append(cleaned)
                        m1 = PROGRESS_RE.search(cleaned)
                        if m1:
                            job.done = int(m1.group(1))
                            job.total = int(m1.group(2))
                            job.current_keyword = m1.group(3).strip()
                        m2 = STEP_RE.search(cleaned)
                        if m2:
                            job.done = int(m2.group(1))
                            job.current_keyword = m2.group(2).strip()
                proc.stdout.close()

            code = proc.wait()
            with self.lock:
                if job.status == "running":
                    job.exit_code = code
                    job.finished_at = datetime.now(timezone.utc).isoformat()
                    job.status = "done" if code == 0 else "error"
                    if code != 0:
                        job.error_message = f"执行退出码 {code}，已按策略停止。"
        except Exception as exc:
            with self.lock:
                job.status = "error"
                job.finished_at = datetime.now(timezone.utc).isoformat()
                job.error_message = str(exc)
        finally:
            with self.lock:
                job.process = None
                if self.active_job_id == job_id:
                    self.active_job_id = None
