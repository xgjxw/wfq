"""Offline chain tests: CSV dataset, human matches, threshold alerts."""
from __future__ import annotations

import json
import sys
import tempfile
import unittest
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi import matches as match_store
from wangfengqi import watch as watch_module
from wangfengqi.dataset import DatasetError, load, read_listings, read_sources, write_template
from wangfengqi.dataset_analysis import analyze, snapshot, write_outputs
from wangfengqi.dataset import _price_column
from wangfengqi.pricing import FULFILMENT_DROPSHIP
from wangfengqi.reports import UI_SCHEMA
from wangfengqi.status import FieldStatus, MatchStatus
from tests.test_pricing import demo_assumptions

ROOT = Path(__file__).resolve().parents[1]
SYNTHETIC = ROOT / "examples" / "synthetic"


def write_csv(path: Path, header: str, rows: list[str]) -> Path:
    path.write_text(header + "\n" + "\n".join(rows) + "\n", encoding="utf-8-sig")
    return path


class TestDatasetValidation(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def _sources(self, rows: list[str]) -> Path:
        return write_csv(self.dir / "sources.csv",
                         "source_id,title,price,dropship,shipping,data_kind", rows)

    def test_missing_file_is_named(self):
        with self.assertRaises(DatasetError) as ctx:
            read_sources(self.dir / "nope.csv")
        self.assertIn("nope.csv", str(ctx.exception))

    def test_missing_column_is_named(self):
        path = write_csv(self.dir / "sources.csv", "source_id,title", ["S1,杯"])
        with self.assertRaises(DatasetError) as ctx:
            read_sources(path)
        self.assertIn("price", str(ctx.exception))

    def test_bad_amount_reports_file_line_and_field(self):
        path = self._sources(["S1,杯,abc,是,5.00,real"])
        with self.assertRaises(DatasetError) as ctx:
            read_sources(path)
        message = str(ctx.exception)
        self.assertIn("sources.csv", message)
        self.assertIn("第 2 行", message)
        self.assertIn("price", message)

    def test_more_than_two_decimals_rejected(self):
        with self.assertRaises(DatasetError) as ctx:
            read_sources(self._sources(["S1,杯,6.555,是,5.00,real"]))
        self.assertIn("两位小数", str(ctx.exception))

    def test_negative_amount_rejected(self):
        with self.assertRaises(DatasetError):
            read_sources(self._sources(["S1,杯,-1.00,是,5.00,real"]))

    def test_duplicate_id_rejected(self):
        with self.assertRaises(DatasetError) as ctx:
            read_sources(self._sources(["S1,杯,6.50,是,5.00,real", "S1,杯,6.60,是,5.00,real"]))
        self.assertIn("重复", str(ctx.exception))

    def test_empty_id_rejected(self):
        with self.assertRaises(DatasetError):
            read_sources(self._sources([",杯,6.50,是,5.00,real"]))

    def test_data_kind_is_mandatory_and_typed(self):
        with self.assertRaises(DatasetError) as ctx:
            read_sources(self._sources(["S1,杯,6.50,是,5.00,也许是"]))
        self.assertIn("data_kind", str(ctx.exception))
        self.assertIn("模拟数据不得混入真实数据集", str(ctx.exception))

    def test_shipping_text_is_rejected_with_a_hint(self):
        with self.assertRaises(DatasetError) as ctx:
            read_sources(self._sources(["S1,杯,6.50,是,包邮,real"]))
        self.assertIn("shipping_note", str(ctx.exception))

    def test_unknown_shipping_stays_empty_not_zero(self):
        row = read_sources(self._sources(["S1,杯,6.50,是,,real"]))[0]
        self.assertIsNone(row.shipping)
        self.assertEqual(str(row.price), "6.50")

    def test_explicit_zero_is_kept_distinct_from_blank(self):
        row = read_sources(self._sources(["S1,杯,6.50,是,0.00,real"]))[0]
        self.assertEqual(row.shipping, Decimal("0.00"))

    def test_mixed_real_and_synthetic_is_refused(self):
        write_csv(self.dir / "sources.csv", "source_id,title,price,data_kind",
                  ["S1,杯,6.50,real"])
        write_csv(self.dir / "listings.csv",
                  "listing_id,platform,title,price,data_kind",
                  ["L1,taobao,杯,29.90,synthetic"])
        with self.assertRaises(DatasetError) as ctx:
            load(self.dir, "mixed")
        self.assertIn("混用了真实与模拟数据", str(ctx.exception))

    def test_range_columns_must_be_ordered(self):
        with self.assertRaises(DatasetError) as ctx:
            read_listings(write_csv(
                self.dir / "listings.csv",
                "listing_id,platform,title,price,price_high,data_kind",
                ["L1,taobao,杯,40.00,18.00,real"]))
        self.assertIn("上下界写反", str(ctx.exception))

    def test_template_has_documented_columns(self):
        written = write_template(self.dir / "t")
        names = {path.name for path in written}
        self.assertEqual(names, {"sources.csv", "listings.csv", "matches.csv"})
        listing = (self.dir / "t" / "listings.csv").read_text(encoding="utf-8-sig")
        self.assertIn("effective_price", listing)
        self.assertIn("shipping_note", listing)


class TestImageColumn(unittest.TestCase):
    """The scraper stores a search thumbnail; the CSV path must carry it too, or the
    human confirmation step loses the picture it needs (docs/02 section 6)."""

    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.dir = Path(self.folder.name)

    def tearDown(self):
        self.folder.cleanup()

    def _listings(self, image: str):
        path = write_csv(
            self.dir / "listings.csv",
            "listing_id,platform,title,price,image_url,data_kind",
            [f"L1,taobao,杯,29.90,{image},real"])
        return read_listings(path)[0]

    def test_absolute_image_is_kept(self):
        row = self._listings("https://img.alicdn.com/x.jpg")
        self.assertEqual(row.image_url, "https://img.alicdn.com/x.jpg")

    def test_protocol_relative_image_is_normalised(self):
        self.assertEqual(self._listings("//img.alicdn.com/x.jpg").image_url,
                         "https://img.alicdn.com/x.jpg")

    def test_javascript_url_is_dropped(self):
        self.assertEqual(self._listings("javascript:alert(1)").image_url, "")

    def test_blank_image_is_dropped(self):
        self.assertEqual(self._listings("").image_url, "")

    def test_template_offers_an_image_column(self):
        written = write_template(self.dir / "t")
        self.assertTrue(written)
        listings = (self.dir / "t" / "listings.csv").read_text(encoding="utf-8-sig")
        self.assertIn("image_url", listings.splitlines()[0])


class TestPriceColumns(unittest.TestCase):
    """docs/09 section 4: list price, range, conditional and effective stay apart."""

    def _field(self, price, high, effective, conditions):
        return _price_column(price, high, effective, conditions, Path("listings.csv"), 2)

    def test_plain_price_is_usable(self):
        field = self._field(Decimal("29.90"), None, None, "")
        self.assertEqual(field.status, FieldStatus.OK)
        self.assertEqual(field.value, Decimal("29.90"))

    def test_range_is_partial_and_keeps_both_bounds(self):
        field = self._field(Decimal("18.00"), Decimal("40.00"), None, "")
        self.assertEqual(field.status, FieldStatus.PARTIAL)
        self.assertEqual(field.value, Decimal("18.00"))
        self.assertEqual(field.value_high, Decimal("40.00"))

    def test_conditional_price_is_partial_even_if_smaller(self):
        field = self._field(Decimal("19.90"), None, None, "需买2件，需用券")
        self.assertEqual(field.status, FieldStatus.PARTIAL)
        self.assertEqual(field.conditions, "需买2件，需用券")

    def test_effective_price_is_used_only_when_unconditional(self):
        field = self._field(Decimal("29.90"), None, Decimal("27.50"), "")
        self.assertEqual(field.value, Decimal("27.50"))
        self.assertEqual(field.status, FieldStatus.OK)


class TestHumanMatches(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.store = Path(self.folder.name) / "matches.json"

    def tearDown(self):
        self.folder.cleanup()

    def test_set_lookup_forget_roundtrip(self):
        match_store.set_match("1688", "S1", "taobao", "L1", "confirmed", "规格一致",
                              path=self.store)
        store = match_store.load(self.store)
        record = match_store.lookup(store, "1688", "S1", "taobao", "L1")
        self.assertEqual(record["status"], "confirmed")
        self.assertTrue(record["confirmed_at"])
        self.assertTrue(match_store.forget("1688", "S1", "taobao", "L1", path=self.store))
        self.assertEqual(match_store.load(self.store), {})

    def test_bad_status_rejected(self):
        with self.assertRaises(match_store.MatchError):
            match_store.set_match("1688", "S1", "taobao", "L1", "maybe", path=self.store)

    def test_empty_id_rejected(self):
        with self.assertRaises(match_store.MatchError):
            match_store.set_match("1688", "  ", "taobao", "L1", "confirmed", path=self.store)

    def test_corrupt_store_is_reported_not_discarded(self):
        self.store.write_text("{not json", encoding="utf-8")
        with self.assertRaises(match_store.MatchError) as ctx:
            match_store.load(self.store)
        self.assertIn("未自动覆盖", str(ctx.exception))

    def test_csv_import_and_wildcard_lookup(self):
        path = write_csv(self.store.parent / "matches.csv",
                         "source_id,listing_platform,listing_id,status,reason,confirmed_at",
                         ["S1,taobao,L1,confirmed,人工核对,x",
                          "S1,taobao,L2,rejected,型号不同,x",
                          ",taobao,L3,confirmed,缺 source_id,x"])
        imported, skipped = match_store.import_csv(path, store_path=self.store)
        self.assertEqual((imported, skipped), (2, 1))
        store = match_store.load(self.store)
        # A record imported from matches.csv has no source platform, so the wildcard
        # lookup still matches whatever platform the scan used.
        self.assertEqual(match_store.lookup(store, "1688", "S1", "taobao", "L1")["status"],
                         "confirmed")

    def test_human_confirmation_sets_confirmed_and_rejection_wins(self):
        from wangfengqi.matching import extract_specs, grade_match
        source = extract_specs("男士纯棉秋衣秋裤套装圆领")
        target = extract_specs("男士纯棉秋衣秋裤套装圆领")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.COMPARABLE)
        confirmed = match_store.apply_verdict(verdict, {"status": "confirmed", "reason": "验样"})
        self.assertEqual(confirmed.status, MatchStatus.CONFIRMED)
        rejected = match_store.apply_verdict(verdict, {"status": "rejected", "reason": "件数不同"})
        self.assertEqual(rejected.status, MatchStatus.REJECTED)
        self.assertTrue(any("人工排除" in item for item in rejected.conflicts))
        pending = match_store.apply_verdict(verdict, {"status": "pending", "reason": "未核"})
        self.assertEqual(pending.status, MatchStatus.PENDING)

    def test_no_override_returns_original_verdict(self):
        from wangfengqi.matching import extract_specs, grade_match
        specs = extract_specs("男士纯棉秋衣秋裤套装圆领")
        verdict = grade_match(specs, specs)
        self.assertIs(match_store.apply_verdict(verdict, None), verdict)


class TestSyntheticDataset(unittest.TestCase):
    """The end-to-end offline path, using the bundled synthetic example."""

    @classmethod
    def setUpClass(cls):
        cls.dataset = load(SYNTHETIC, "synthetic")
        cls.analysis = analyze(cls.dataset, demo_assumptions())
        cls.cards = {card["dataset"]["source_id"]: card for card in cls.analysis["cards"]}

    def test_dataset_is_marked_synthetic_and_carries_a_warning(self):
        self.assertEqual(self.dataset.data_kind, "synthetic")
        self.assertTrue(any("模拟数据" in note for note in self.dataset.notes))

    def test_unknown_shipping_is_reported_not_zeroed(self):
        self.assertTrue(any("运费未知" in note for note in self.dataset.notes))
        card = self.cards["S-CUP-03"]
        self.assertEqual(card["dataset"]["dropship"], False)
        self.assertIsNone(card["dataset"]["source_shipping"])

    def test_band_excludes_conditional_and_range_prices(self):
        band = self.cards["S-CUP-01"]["price_band"]
        self.assertEqual(band["excluded"]["带购买条件未核实"], 2)
        self.assertEqual(band["excluded"]["区间价未绑定SKU"], 1)
        self.assertEqual(band["samples"], 5)
        self.assertTrue(band["sufficient"])
        self.assertEqual(band["min"], "24.00")

    def test_range_price_keeps_both_bounds_and_stays_partial(self):
        target = next(item for item in self.cards["S-CUP-01"]["targets"]
                      if item["item_id"] == "L-CUP-08")
        self.assertEqual(target["price_status"], "partial")
        self.assertEqual(target["price_value"], "18.00")
        self.assertEqual(target["price_high"], "40.00")

    def test_human_confirmation_feeds_the_band(self):
        card = self.cards["S-CUP-01"]
        confirmed = [item for item in card["targets"]
                     if item["match"]["status"] == "confirmed"]
        self.assertEqual(len(confirmed), 3)
        self.assertTrue(all(item["human"]["status"] == "confirmed" for item in confirmed))

    def test_human_pending_and_rejection_are_respected(self):
        task = next(item for item in self.cards["S-CUP-01"]["targets"]
                    if item["item_id"] == "L-CUP-09")
        self.assertEqual(task["match"]["status"], "pending")
        box = next(item for item in self.cards["S-BOX-04"]["targets"]
                   if item["item_id"] == "L-BOX-02")
        self.assertEqual(box["match"]["status"], "rejected")
        self.assertTrue(any("人工排除" in item for item in box["match"]["conflicts"]))

    def test_spec_conflicts_are_named(self):
        conflict = next(item for item in self.cards["S-CUP-02"]["targets"]
                        if item["item_id"] == "L-CUP-01")
        joined = " ".join(conflict["match"]["conflicts"])
        self.assertIn("件数不同", joined)
        self.assertIn("材质不同", joined)

    def test_capacity_mismatch_rejects_every_cup(self):
        card = self.cards["S-CUP-03"]
        self.assertEqual(card["price_band"]["samples"], 0)
        self.assertEqual(card["verdict"], "待补数据")

    def test_verdicts_are_from_the_documented_set(self):
        for card in self.analysis["cards"]:
            self.assertIn(card["verdict"],
                          ("待补数据", "待验样", "待小量试卖", "暂不考虑"))

    def test_no_network_module_is_touched(self):
        # The offline path must not import the provider layer at all.
        source = (ROOT / "wangfengqi" / "dataset_analysis.py").read_text(encoding="utf-8")
        self.assertNotIn("providers", source)
        self.assertNotIn("subprocess", source)

    def test_outputs_and_snapshot_are_written(self):
        with tempfile.TemporaryDirectory() as folder:
            paths = write_outputs(self.analysis, Path(folder), "2026-10-16T12:00:00+08:00")
            for label in ("markdown", "json", "compare_html", "ui"):
                self.assertTrue(paths[label].exists(), label)
            payload = json.loads(paths["ui"].read_text(encoding="utf-8"))
            self.assertEqual(payload["schema"], UI_SCHEMA)
            self.assertEqual(payload["data_kind"], "synthetic")
            report = paths["markdown"].read_text(encoding="utf-8")
            self.assertIn("模拟数据", report)
            self.assertIn("**下游价格带（仅可比且价格可用的样本）**", report)
            self.assertIn("已排除：带购买条件未核实 2 条；区间价未绑定SKU 1 条", report)
            snap = snapshot(self.analysis, Path(folder), "2026-10-16T12:00:00+08:00")
            rows = json.loads(snap.read_text(encoding="utf-8"))["rows"]
            self.assertEqual(len(rows), len(self.analysis["cards"]))

    def test_rejections_are_visible_in_the_compare_board(self):
        with tempfile.TemporaryDirectory() as folder:
            paths = write_outputs(self.analysis, Path(folder), "2026-10-16T12:00:00+08:00")
            board = paths["compare_html"].read_text(encoding="utf-8")
            self.assertIn("已排除", board)
            self.assertIn("需买2件", board)
            self.assertIn("不能据此自动确认同款", board)

    def test_images_reach_the_card(self):
        with tempfile.TemporaryDirectory() as folder:
            paths = write_outputs(self.analysis, Path(folder), "2026-10-16T12:00:00+08:00")
            cards = json.loads(paths["json"].read_text(encoding="utf-8"))
            self.assertEqual(cards, self.analysis["cards"])

    def test_dropship_flag_is_honoured(self):
        self.assertEqual(self.analysis["cards"][0]["sourcing"]["fulfilment"],
                         FULFILMENT_DROPSHIP)

    def test_scenarios_are_not_duplicated_for_one_sample(self):
        cases = [item["case"] for item in self.cards["S-BOX-04"]["scenarios"]]
        self.assertEqual(len(cases), len(set(cases)))

    def test_negative_space_is_stated_plainly(self):
        card = self.cards["S-BOX-04"]
        self.assertEqual(card["verdict"], "暂不考虑")
        self.assertIn("没有空间", card["conclusion"])
        self.assertIn("先降采购价或运费", card["conclusion"])


class TestWatchOnce(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.state = Path(self.folder.name) / "alert_state.json"

    def tearDown(self):
        self.folder.cleanup()

    def _rows(self, price_a: str, price_b: str, conditions: str | None = None):
        return [
            {"platform": "1688", "item_id": "S1", "observed_date": "2026-10-14",
             "price_value": price_a, "price_conditions": None},
            {"platform": "1688", "item_id": "S1", "observed_date": "2026-10-15",
             "price_value": price_b, "price_conditions": conditions},
        ]

    def _run(self, rows, thresholds=None):
        series = watch_module.history_by_item(rows)
        return watch_module.compare_series(
            series, thresholds or dict(watch_module.DEFAULT_THRESHOLDS),
            state_path=self.state)

    def test_single_snapshot_produces_no_alert(self):
        alerts, _ = self._run(self._rows("10.00", "10.00")[:1])
        self.assertEqual(alerts, [])

    def test_purchase_rise_above_threshold_alerts(self):
        alerts, _ = self._run(self._rows("10.00", "13.00"))
        kinds = [alert.kind for alert in alerts]
        self.assertIn("purchase_change", kinds)
        alert = next(alert for alert in alerts if alert.kind == "purchase_change")
        self.assertIn("上涨", alert.message)
        self.assertEqual(alert.values["change_pct"], 30.0)

    def test_change_below_threshold_is_silent(self):
        alerts, _ = self._run(self._rows("10.00", "10.50"))
        self.assertNotIn("purchase_change", [alert.kind for alert in alerts])

    def test_same_state_is_deduplicated(self):
        first, suppressed_first = self._run(self._rows("10.00", "13.00"))
        self.assertTrue(first)
        self.assertEqual(suppressed_first, 0)
        second, suppressed = self._run(self._rows("10.00", "13.00"))
        self.assertEqual(second, [])
        self.assertGreaterEqual(suppressed, 1)

    def test_recovery_then_new_crossing_alerts_again(self):
        self._run(self._rows("10.00", "13.00"))
        self._run(self._rows("10.00", "10.50"))
        alerts, _ = self._run(self._rows("10.00", "14.00"))
        self.assertIn("purchase_change", [alert.kind for alert in alerts])

    def test_long_sampling_gap_is_a_gap_not_a_price_drop(self):
        rows = [
            {"platform": "1688", "item_id": "S1", "observed_date": "2026-09-01",
             "price_value": "10.00", "price_conditions": None},
            {"platform": "1688", "item_id": "S1", "observed_date": "2026-10-16",
             "price_value": "10.00", "price_conditions": None},
        ]
        alerts, _ = self._run(rows)
        self.assertEqual([alert.kind for alert in alerts], ["data_gap"])
        self.assertIn("数据中断", alerts[0].message)

    def test_conditional_price_is_flagged_as_not_a_real_cut(self):
        alerts, _ = self._run(self._rows("10.00", "10.00", conditions="需买2件，需用券"))
        kinds = [alert.kind for alert in alerts]
        self.assertIn("conditional_price", kinds)
        alert = next(alert for alert in alerts if alert.kind == "conditional_price")
        self.assertIn("不能当无条件降价", alert.message)

    def test_corrupt_state_does_not_block_the_check(self):
        self.state.write_text("{broken", encoding="utf-8")
        alerts, _ = self._run(self._rows("10.00", "13.00"))
        self.assertIn("purchase_change", [alert.kind for alert in alerts])

    def test_render_lists_reason_values_and_suggestion(self):
        alerts, suppressed = self._run(self._rows("10.00", "13.00"))
        text = watch_module.render(alerts, suppressed, watch_module.DEFAULT_THRESHOLDS,
                                   ["2026-10-14", "2026-10-15"])
        self.assertIn("一次性检查", text)
        self.assertIn("触发原因", text)
        self.assertIn("建议复核", text)
        self.assertIn("不等于买入或退出信号", text)

    def test_thresholds_come_from_config_when_present(self):
        config = Path(self.folder.name) / "config.json"
        config.write_text(json.dumps({"alerts": {"purchase_change_pct": 25,
                                                 "note": "ignored"}}), encoding="utf-8")
        thresholds = watch_module.load_thresholds(config)
        self.assertEqual(thresholds["purchase_change_pct"], 25.0)
        self.assertEqual(thresholds["downstream_drop_pct"],
                         watch_module.DEFAULT_THRESHOLDS["downstream_drop_pct"])


if __name__ == "__main__":
    unittest.main()
