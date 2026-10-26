"""Tests for job manager and background subprocess lifecycle (R16)."""
from __future__ import annotations

import collections
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi.jobs import Job, JobManager


class TestJobManager(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.manager = JobManager(root_dir=Path(self.temp.name))
        self.addCleanup(self.manager.stop)

    def test_submit_creates_job_with_id_and_queued_state(self):
        job = self.manager.submit_pack_search(pack="test", side="source", from_index=1, count=2)
        self.assertTrue(job.id.startswith("job-"))
        self.assertIn("pack", job.command)
        self.assertIn(job.status, ("queued", "running"))
        found = self.manager.get_job(job.id)
        self.assertIsNotNone(found)
        self.assertEqual(found.id, job.id)

    def test_cancel_queued_job_stops_immediately(self):
        job = Job(id="test-queued", command=["dummy"], description="test")
        self.manager.jobs[job.id] = job
        self.manager.queue.append(job.id)
        self.assertTrue(self.manager.cancel_job(job.id))
        self.assertEqual(job.status, "stopped")
        self.assertNotIn(job.id, self.manager.queue)

    def test_cancel_running_process_terminates_and_marks_stopped(self):
        # Create a mock process
        proc = mock.Mock(spec=subprocess.Popen)
        proc.pid = 99999
        job = Job(id="test-running", command=["dummy"], description="test", status="running", process=proc)
        self.manager.jobs[job.id] = job
        with mock.patch.object(self.manager, "_terminate_proc") as term_mock:
            self.assertTrue(self.manager.cancel_job(job.id))
            term_mock.assert_called_once_with(proc)
        self.assertEqual(job.status, "stopped")

    def test_job_as_dict_has_required_keys(self):
        job = Job(id="test-dict", command=["python", "-m"], description="test desc")
        job.log_tail.append("line 1")
        d = job.as_dict()
        self.assertEqual(d["id"], "test-dict")
        self.assertEqual(d["status"], "queued")
        self.assertEqual(d["log_tail"], ["line 1"])
        self.assertIn("total", d)
        self.assertIn("done", d)
