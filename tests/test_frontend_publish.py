"""Frontend publish guards.

`write_ui_run` used to mirror every run into `frontend/public/`, which let a test
run appear in the page's run list. The mirror is now explicit, and the sync tool is
the only thing that rebuilds the frontend run folder.
"""
from __future__ import annotations

import importlib.util
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from wangfengqi import reports  # noqa: E402
from wangfengqi.reports import UI_SCHEMA, build_ui_run, write_ui_run  # noqa: E402

TOOL = ROOT / "tools" / "export_frontend_runs.py"


def load_tool():
    spec = importlib.util.spec_from_file_location("export_frontend_runs", TOOL)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def payload(run_id: str, created: str, kind: str = "opportunity", data_kind: str | None = None) -> dict:
    body = build_ui_run(kind=kind, run_id=run_id, keyword="保温杯", collected_at=created,
                        cards=[{"label": "候选", "targets": []}], artifacts={})
    if data_kind:
        body["data_kind"] = data_kind
    return body


class TestUiRunWrite(unittest.TestCase):
    def test_writing_a_run_does_not_touch_the_frontend_folder_by_default(self):
        runs_dir, latest = ROOT / "output" / "runs", ROOT / "frontend" / "public" / "latest-run.json"
        frontend_runs = ROOT / "frontend" / "public" / "runs"
        before = {path.name for path in frontend_runs.glob("*.json")} if frontend_runs.exists() else set()
        before_latest = latest.read_text(encoding="utf-8") if latest.exists() else None
        with tempfile.TemporaryDirectory() as folder:
            write_ui_run(payload("opportunity-tmp-guard", "2026-10-16T09:00:00+08:00"),
                         runs_dir=Path(folder) / "runs",
                         frontend_latest=Path(folder) / "latest-run.json")
        after = {path.name for path in frontend_runs.glob("*.json")} if frontend_runs.exists() else set()
        self.assertEqual(before, after, "默认写入不得污染前端运行目录")
        self.assertNotIn("opportunity-tmp-guard.json", after)
        self.assertEqual(before_latest, latest.read_text(encoding="utf-8") if latest.exists() else None)
        self.assertFalse((runs_dir / "opportunity-tmp-guard.json").exists())

    def test_mirror_flag_writes_run_index_and_latest(self):
        with tempfile.TemporaryDirectory() as folder:
            runs_dir = Path(folder) / "runs"
            latest = Path(folder) / "latest-run.json"
            # Mirror target is injected so this test cannot touch the real frontend folder.
            with patch.object(reports, "frontend_paths", return_value=(runs_dir, latest)):
                write_ui_run(payload("run-a", "2026-10-16T10:00:00+08:00"), runs_dir=runs_dir,
                             mirror_frontend=True)
            self.assertTrue((runs_dir / "run-a.json").exists())
            self.assertTrue(latest.exists())
            index = json.loads((runs_dir / "index.json").read_text(encoding="utf-8"))
            self.assertEqual(index[0]["id"], "run-a")
            self.assertEqual(index[0]["file"], "run-a.json")
            self.assertEqual(index[0]["data_kind"], "scraped")
            self.assertEqual(index[0]["cards"], 1)

    def test_index_is_newest_first_and_deduplicated(self):
        with tempfile.TemporaryDirectory() as folder:
            runs_dir = Path(folder) / "runs"
            latest = Path(folder) / "latest-run.json"
            with patch.object(reports, "frontend_paths", return_value=(runs_dir, latest)):
                for run_id, created in (("run-a", "2026-10-16T10:00:00+08:00"),
                                        ("run-b", "2026-10-16T11:00:00+08:00")):
                    write_ui_run(payload(run_id, created), runs_dir=runs_dir,
                                 mirror_frontend=True)
                write_ui_run(payload("run-a", "2026-10-16T12:00:00+08:00"), runs_dir=runs_dir,
                             mirror_frontend=True)
            index = json.loads((runs_dir / "index.json").read_text(encoding="utf-8"))
            self.assertEqual([row["id"] for row in index], ["run-a", "run-b"])

    def test_an_explicit_frontend_path_is_written_but_globals_are_not(self):
        global_runs = ROOT / "frontend" / "public" / "runs"
        before = {path.name for path in global_runs.glob("*.json")} if global_runs.exists() else set()
        with tempfile.TemporaryDirectory() as folder:
            explicit = Path(folder) / "ui.json"
            write_ui_run(payload("run-explicit", "2026-10-16T10:00:00+08:00"),
                         runs_dir=Path(folder) / "runs", frontend_latest=explicit)
            self.assertTrue(explicit.exists())
            self.assertEqual(json.loads(explicit.read_text(encoding="utf-8"))["id"], "run-explicit")
        after = {path.name for path in global_runs.glob("*.json")} if global_runs.exists() else set()
        self.assertEqual(before, after)
        self.assertNotIn("run-explicit.json", after)

    def test_no_test_run_reaches_the_real_frontend_folder(self):
        """Regression: test payloads used to be mirrored into frontend/public/runs."""
        frontend_runs = ROOT / "frontend" / "public" / "runs"
        before = {path.name for path in frontend_runs.glob("*.json")}
        with tempfile.TemporaryDirectory() as folder:
            with patch.object(reports, "frontend_paths",
                              return_value=(Path(folder) / "runs", Path(folder) / "latest.json")):
                write_ui_run(payload("run-guard", "2026-10-16T10:00:00+08:00"),
                             runs_dir=Path(folder) / "runs", mirror_frontend=True)
        after = {path.name for path in frontend_runs.glob("*.json")}
        self.assertEqual(before, after)
        self.assertNotIn("run-guard.json", after)

    def test_wrong_schema_is_refused(self):
        with tempfile.TemporaryDirectory() as folder:
            with self.assertRaises(ValueError):
                write_ui_run({"schema": "something-else"}, runs_dir=Path(folder) / "runs")


class TestRunSyncTool(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.source = Path(self.folder.name) / "output-runs"
        self.dest = Path(self.folder.name) / "public-runs"
        self.latest = Path(self.folder.name) / "latest-run.json"
        self.source.mkdir(parents=True)
        self.tool = load_tool()
        self.tool.SOURCE = self.source
        self.tool.frontend_paths = lambda: (self.dest, self.latest)

    def tearDown(self):
        self.folder.cleanup()

    def _write(self, run_id: str, created: str, data_kind: str | None = None) -> None:
        body = payload(run_id, created, kind="dataset", data_kind=data_kind)
        (self.source / f"{run_id}.json").write_text(json.dumps(body, ensure_ascii=False),
                                                    encoding="utf-8")

    def test_sync_copies_runs_and_picks_the_newest_as_latest(self):
        self._write("run-old", "2026-10-15T10:00:00+08:00", "real")
        self._write("run-new", "2026-10-16T10:00:00+08:00", "real")
        result = self.tool.sync()
        self.assertEqual(result["runs"], 2)
        self.assertEqual(result["latest"], "run-new")
        self.assertTrue((self.dest / "run-old.json").exists())
        self.assertEqual(json.loads(self.latest.read_text(encoding="utf-8"))["id"], "run-new")
        index = json.loads((self.dest / "index.json").read_text(encoding="utf-8"))
        self.assertEqual([row["id"] for row in index], ["run-new", "run-old"])

    def test_sync_removes_a_stale_frontend_copy(self):
        (self.dest).mkdir(parents=True, exist_ok=True)
        (self.dest / "opportunity-test.json").write_text("{}", encoding="utf-8")
        self._write("run-real", "2026-10-16T10:00:00+08:00", "real")
        result = self.tool.sync()
        self.assertEqual(result["removed"], ["opportunity-test.json"])
        self.assertFalse((self.dest / "opportunity-test.json").exists())
        self.assertTrue((self.dest / "run-real.json").exists())

    def test_sync_skips_files_that_are_not_ui_runs(self):
        (self.source / "broken.json").write_text("{not json", encoding="utf-8")
        (self.source / "other.json").write_text(json.dumps({"schema": "wfq.changes.v1"}),
                                                encoding="utf-8")
        self._write("run-real", "2026-10-16T10:00:00+08:00", "real")
        result = self.tool.sync()
        self.assertEqual(result["runs"], 1)
        self.assertEqual(json.loads((self.dest / "index.json").read_text(encoding="utf-8"))[0]["id"],
                         "run-real")

    def test_empty_history_leaves_no_broken_latest(self):
        result = self.tool.sync()
        self.assertEqual(result["runs"], 0)
        self.assertIsNone(result["latest"])
        self.assertFalse(self.latest.exists())

    def test_sync_makes_no_platform_calls(self):
        text = TOOL.read_text(encoding="utf-8")
        for forbidden in ("import subprocess", "import requests", "import urllib",
                          "opencli", "from wangfengqi import providers"):
            self.assertNotIn(forbidden, text)


if __name__ == "__main__":
    unittest.main()
