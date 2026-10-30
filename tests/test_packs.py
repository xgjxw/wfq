"""Keyword pack workflow: 20 groups, pick sources, coarse gap is not 有空间."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi import packs, policy


class TestPackLoad(unittest.TestCase):
    def test_magnetic_dressup_has_at_least_20_keywords(self):
        data = packs.load_pack("magnetic-dressup")
        self.assertGreaterEqual(len(data["keywords"]), 20)
        self.assertEqual(data["source_platforms"], ["1688"])
        # manmanbuy is the retail primary; taobao is optional, jd is never direct.
        self.assertEqual(data["retail_platforms"], ["manmanbuy"])
        self.assertNotIn("jd", data["retail_platforms"])
        self.assertIn("manmanbuy", packs.RETAIL_READ_PLATFORMS)

    def test_keywords_override_must_be_20(self):
        with self.assertRaises(packs.PackError):
            packs.resolve_keywords(pack=None, keywords="儿童磁吸拼图,公主变装", file=None)

    def test_slice_from_one(self):
        _, kws = packs.resolve_keywords(pack="magnetic-dressup", keywords=None, file=None)
        chunk = packs.slice_keywords(kws, 1, 4)
        self.assertEqual(chunk, kws[:4])
        self.assertEqual(chunk[0], "儿童磁吸拼图")

    def test_gap_cannot_go_below_platform_floor(self):
        floor = packs.gap_floor(["1688"])
        self.assertGreaterEqual(floor, policy.min_interval_seconds("1688"))
        with self.assertRaises(packs.PackError):
            packs.check_gap(["1688"], floor - 1)
        self.assertEqual(packs.check_gap(["1688"], floor), floor)

    def test_default_gap_is_per_side(self):
        spec = packs.load_pack("plush-pillow")
        # Retail is the public aggregator: faster is allowed, source stays conservative.
        self.assertEqual(packs.default_gap(spec, "retail"), 20)
        self.assertEqual(packs.default_gap(spec, "source"), 45)
        self.assertGreaterEqual(packs.default_gap(spec, "retail"), packs.gap_floor(["manmanbuy"]))


class TestPickAndGap(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.path = Path(self.temp.name) / "picked.json"
        self.patch = mock.patch.object(packs, "PICK_PATH", self.path)
        self.patch.start()
        self.addCleanup(self.patch.stop)

    def test_pick_roundtrip_and_import(self):
        packs.pick_set("1688", "111", pack="magnetic-dressup",
                       extra={"title": "基础款", "price_value": "21.81"})
        data = packs.load_picks()
        self.assertEqual(len(data["picked"]), 1)
        self.assertEqual(data["picked"][0]["item_id"], "111")
        other = Path(self.temp.name) / "in.json"
        other.write_text(json.dumps({
            "pack": "magnetic-dressup",
            "picked": [{"platform": "1688", "item_id": "222", "title": "豪华款", "price_value": "29.90"}],
        }), encoding="utf-8")
        n = packs.pick_import(other, "magnetic-dressup")
        self.assertEqual(n, 2)

    def test_ingest_reads_downloads_export(self):
        folder = Path(self.temp.name)
        export = folder / "picked-sources.json"
        export.write_text(json.dumps({
            "pack": "magnetic-dressup",
            "picked": [{"platform": "1688", "item_id": "999", "price_value": "16"}],
        }), encoding="utf-8")
        with mock.patch.object(packs, "latest_pick_export", return_value=export):
            path = packs.ingest_latest_picks("magnetic-dressup")
        self.assertEqual(path, export)
        self.assertEqual(packs.load_picks()["picked"][0]["item_id"], "999")

    def test_coarse_gap_skips_conditions_and_is_not_opportunity(self):
        src = {"price_value": "21.81"}
        retail = {"price_value": "46", "price_conditions": None}
        gap = packs.coarse_gap(src, retail)
        self.assertEqual(gap["gap"], 24.19)
        self.assertIn("未核同款", gap["note"])
        self.assertNotIn("有空间", gap["note"])
        self.assertIsNone(packs.coarse_gap(src, {"price_value": "46", "price_conditions": "券后"}))
        self.assertIsNone(packs.coarse_gap(src, {"price_value": "10", "price_high": "20"}))


class TestFailureGuidanceAndStop(unittest.TestCase):
    """R4: Failures must report distinct human causes, stop immediately without retry, and exit non-zero."""

    def test_human_error_messages_cover_four_cases(self):
        from wangfengqi.providers import human_error_message
        from wangfengqi.status import TaskStatus

        v = human_error_message("1688", TaskStatus.NEEDS_VERIFICATION, "AUTH_REQUIRED")
        self.assertIn("需要验证", v)
        self.assertIn("在日常 Chrome 完成验证", v)

        n = human_error_message("1688", TaskStatus.NO_RESULTS, None)
        self.assertIn("返回空结果", n)
        self.assertIn("不要自动重试", n)

        p = human_error_message("1688", TaskStatus.PERMISSION_DENIED, "1688 距上次调用仅 5 秒，最小间隔 15 秒。")
        self.assertIn("距上次调用仅", p)

        s = human_error_message("1688", TaskStatus.SCHEMA_CHANGED, "bad json")
        self.assertIn("页面结构可能已变化", s)

    def test_pack_search_stops_at_first_failure_and_exits_two(self):
        from io import StringIO
        from contextlib import redirect_stdout
        from wangfengqi.cli import main

        buf = StringIO()
        # Mock cmd_market_compare to fail on the second keyword
        with mock.patch("wangfengqi.cli.cmd_market_compare", side_effect=[0, 2]), \
             mock.patch("time.sleep"), \
             redirect_stdout(buf):
            code = main(["pack", "search", "--pack", "plush-pillow", "--side", "retail",
                         "--from", "1", "--count", "4", "--refresh"])

        self.assertEqual(code, 2)
        out = buf.getvalue()
        self.assertIn("已停在第 2 组", out)
        self.assertIn("不重试、不改间隔", out)

    def test_pack_payload_contract_includes_date_and_mall(self):
        with tempfile.TemporaryDirectory() as tmp:
            payload_path = Path(tmp) / "pack.json"
            with mock.patch.object(packs, "FRONTEND_PACK", payload_path):
                source = [{"platform": "1688", "item_id": "s1", "title": "货源", "price_value": "10", "observed_at": "2026-10-20T10:00:00+08:00"}]
                retail = [{"platform": "manmanbuy", "item_id": "r1", "title": "零售", "price_value": "20", "mall": "京东商城", "observed_at": "2026-10-20T10:00:00+08:00"}]
                packs.write_pack_payload("test-pack", ["词1", "词2"] * 10, source, retail, source)
                data = json.loads(payload_path.read_text(encoding="utf-8"))
                self.assertEqual(data["schema"], "wfq.pack.v1")
                self.assertEqual(data["source"][0]["observed_at"], "2026-10-20T10:00:00+08:00")
                self.assertEqual(data["retail"][0]["mall"], "京东商城")
                self.assertIn("勾选不是同款确认", data["disclaimer"])


class TestAiKeywordPackAndAnalysis(unittest.TestCase):
    """R14: Pack creation rules, generic token rejection, and clean secret-free analysis bundle."""

    def test_rejects_generic_single_tokens(self):
        kws = ["儿童拼图", "玩具"] + [f"测试词_{i}" for i in range(18)]
        with self.assertRaises(packs.PackError) as ctx:
            packs.validate_keywords(kws)
        self.assertIn("单个泛词", str(ctx.exception))

    def test_rejects_fewer_than_twenty_keywords(self):
        kws = ["儿童拼图", "益智积木"]
        with self.assertRaises(packs.PackError) as ctx:
            packs.validate_keywords(kws)
        self.assertIn("保底需要 20 组", str(ctx.exception))

    def test_rejects_high_overlap_with_existing_pack(self):
        # 15 overlapping keywords from plush-pillow (> 30% of 20)
        plush_kws = packs.load_pack("plush-pillow")["keywords"][:15]
        new_kws = plush_kws + [f"独有词_{i}" for i in range(5)]
        with self.assertRaises(packs.PackError) as ctx:
            packs.validate_keywords(new_kws, pack_id="new-clash")
        self.assertIn("重词率", str(ctx.exception))

    def test_load_keywords_from_plain_text_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            p = Path(tmp) / "ai_words.txt"
            p.write_text("# 这是一个AI产出的词表\n1. 户外折叠椅\n2. 便携露营桌\n- 双人帐篷\n", encoding="utf-8")
            loaded = packs.load_keywords_from_file(p)
            self.assertEqual(loaded, ["户外折叠椅", "便携露营桌", "双人帐篷"])

    def test_analysis_bundle_contains_no_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            analysis_path = Path(tmp) / "analysis.json"
            with mock.patch.object(packs, "ANALYSIS_DIR", Path(tmp)):
                out = packs.export_analysis_bundle("plush-pillow")
                self.assertTrue(out.exists())
                content = out.read_text(encoding="utf-8")
                # Secrets / credentials must never leak into analysis export
                for forbidden in ("token", "cookie", "contextid", "secret", "userprofile"):
                    self.assertNotIn(forbidden, content.lower())
                data = json.loads(content)
                self.assertEqual(data["schema"], "wfq.analysis.v1")
                self.assertIn("summary", data)
                self.assertIn("keywords", data)


class TestMultiSourceAndHealth(unittest.TestCase):
    """R15 & R9: Pluggable retail sources registry, source-isolated bands, and health audits."""

    def test_retail_sources_registry_has_covers_and_status(self):
        from wangfengqi.providers import RETAIL_SOURCES

        self.assertIn("manmanbuy", RETAIL_SOURCES)
        self.assertIn("smzdm", RETAIL_SOURCES)
        self.assertIn("jd", RETAIL_SOURCES)

        mmb = RETAIL_SOURCES["manmanbuy"]
        self.assertEqual(mmb.status, "available")
        self.assertIn("京东商城", mmb.covers)

        jd = RETAIL_SOURCES["jd"]
        self.assertEqual(jd.status, "blocked")

    def test_grouped_price_bands_never_mix_sources(self):
        from wangfengqi.reports import build_grouped_price_bands

        items = [
            {"platform": "manmanbuy", "price_value": "10.00"},
            {"platform": "manmanbuy", "price_value": "20.00"},
            {"platform": "taobao", "price_value": "100.00"},
            {"platform": "taobao", "price_value": "200.00"},
        ]
        bands = build_grouped_price_bands(items)
        self.assertIn("manmanbuy", bands)
        self.assertIn("taobao", bands)
        # manmanbuy band max is 20, taobao min is 100
        self.assertEqual(bands["manmanbuy"]["max"], "20.00")
        self.assertEqual(bands["taobao"]["min"], "100.00")

    def test_health_check_flags_consecutive_abnormal_tasks(self):
        with tempfile.TemporaryDirectory() as tmp:
            db_path = Path(tmp) / "data" / "local.sqlite3"
            db_path.parent.mkdir(parents=True, exist_ok=True)
            from wangfengqi.store import connect
            # 时间戳必须相对当前时间，写死日期会在窗口滑过后自动失效
            from datetime import datetime, timedelta, timezone
            now = datetime.now(timezone.utc).replace(tzinfo=None)
            t1 = (now - timedelta(minutes=10)).strftime("%Y-%m-%dT%H:%M:%S")
            t1e = (now - timedelta(minutes=9)).strftime("%Y-%m-%dT%H:%M:%S")
            t2 = (now - timedelta(minutes=5)).strftime("%Y-%m-%dT%H:%M:%S")
            t2e = (now - timedelta(minutes=4)).strftime("%Y-%m-%dT%H:%M:%S")
            with connect(db_path) as conn:
                conn.execute("INSERT INTO runs VALUES ('r1', 'cmd', '{}', ?, ?, 'done')", (t1, t1e))
                conn.execute("INSERT INTO runs VALUES ('r2', 'cmd', '{}', ?, ?, 'done')", (t2, t2e))
                conn.execute("INSERT INTO site_tasks VALUES ('r1', 'test_site', 'search', '{}', 'no_results', 0, 0, 'empty', 'ERR')")
                conn.execute("INSERT INTO site_tasks VALUES ('r2', 'test_site', 'search', '{}', 'no_results', 0, 0, 'empty', 'ERR')")

            with mock.patch("wangfengqi.packs.ROOT", Path(tmp)):
                res = packs.check_data_sources_health(days=7)
                self.assertIn("test_site", res["sources"])
                self.assertEqual(res["sources"]["test_site"]["empty_results"], 2)
                self.assertEqual(res["sources"]["test_site"]["consecutive_abnormal"], 2)
                self.assertTrue(len(res["alerts"]) >= 1)
                self.assertIn("test_site", res["alerts"][0])


class TestPackMarkAndTemplate(unittest.TestCase):
    """R7 & R13: Bidirectional human marks, matches.csv sync, and pack creation CLI."""

    def test_pack_mark_writes_matches_csv_and_syncs_store(self):
        with tempfile.TemporaryDirectory() as tmp:
            store_p = Path(tmp) / "matches.json"
            csv_p = Path(tmp) / "matches.csv"
            with mock.patch("wangfengqi.matches.STORE_PATH", store_p), \
                 mock.patch("wangfengqi.matches.MATCHES_CSV_PATH", csv_p), \
                 mock.patch("wangfengqi.cli.match_store.STORE_PATH", store_p), \
                 mock.patch("wangfengqi.cli.match_store.MATCHES_CSV_PATH", csv_p):
                from wangfengqi.cli import main
                from io import StringIO
                from contextlib import redirect_stdout

                buf = StringIO()
                with redirect_stdout(buf):
                    code = main([
                        "pack", "mark",
                        "--source-platform", "1688", "--source-item-id", "s_999",
                        "--target-platform", "taobao", "--target-item-id", "t_888",
                        "--status", "confirmed", "--reason", "核对一致",
                    ])
                self.assertEqual(code, 0)
                self.assertTrue(store_p.exists())
                self.assertTrue(csv_p.exists())
                content = csv_p.read_text(encoding="utf-8-sig")
                self.assertIn("s_999", content)
                self.assertIn("t_888", content)
                self.assertIn("confirmed", content)
                self.assertIn("核对一致", content)

    def test_pack_mark_rejects_unknown_status(self):
        from io import StringIO
        from contextlib import redirect_stderr
        from wangfengqi.cli import main

        buf = StringIO()
        with redirect_stderr(buf):
            with self.assertRaises(SystemExit) as ctx:
                main(["pack", "mark", "--source-item-id", "s1", "--target-platform", "t", "--target-item-id", "t1", "--status", "invalid_status"])
        self.assertNotEqual(ctx.exception.code, 0)

    def test_matches_import_csv_accepts_v2_schema(self):
        from wangfengqi import matches
        with tempfile.TemporaryDirectory() as tmp:
            csv_p = Path(tmp) / "in.csv"
            store_p = Path(tmp) / "store.json"
            csv_p.write_text(
                "source_platform,source_item_id,target_platform,target_item_id,status,reason\n"
                "1688,s_1,taobao,t_1,confirmed,一致\n"
                "1688,s_1,manmanbuy,m_2,rejected,冲突\n",
                encoding="utf-8-sig"
            )
            imported, skipped = matches.import_csv(csv_p, store_path=store_p)
            self.assertEqual(imported, 2)
            self.assertEqual(skipped, 0)
            store = matches.load(store_p)
            res = matches.lookup(store, "1688", "s_1", "taobao", "t_1")
            self.assertIsNotNone(res)
            self.assertEqual(res["status"], "confirmed")

    def test_pack_new_and_list_cli(self):
        with tempfile.TemporaryDirectory() as tmp:
            with mock.patch("wangfengqi.packs.PACK_DIR", Path(tmp)):
                from wangfengqi.cli import main
                from io import StringIO
                from contextlib import redirect_stdout

                kws = ",".join([f"户外露营装备_{i}" for i in range(20)])
                buf = StringIO()
                with redirect_stdout(buf):
                    code = main(["pack", "new", "--id", "camping", "--theme", "露营装备", "--keywords", kws])
                self.assertEqual(code, 0)
                pack_file = Path(tmp) / "camping.json"
                self.assertTrue(pack_file.exists())

                buf_list = StringIO()
                with redirect_stdout(buf_list):
                    code_list = main(["pack", "list"])
                self.assertEqual(code_list, 0)
                self.assertIn("camping", buf_list.getvalue())




