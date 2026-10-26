"""Unit tests for heuristic candidate pre-screening (R5)."""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi.prescreen import prescreen


class TestPrescreen(unittest.TestCase):
    def test_category_conflict_classified_as_other(self):
        source = {"title": "304不锈钢保温杯500ml", "price_value": "20.00"}
        retail = {"title": "加厚食品真空袋熟食包装袋", "price_value": "30.00"}
        group, reasons = prescreen(source, retail)
        self.assertEqual(group, "other")
        self.assertTrue(any("类目不同" in r for r in reasons))

    def test_piece_conflict_classified_as_other(self):
        source = {"title": "男士纯棉秋衣秋裤套装两件套", "price_value": "30.00"}
        retail = {"title": "男士纯棉秋裤单件打底裤", "price_value": "35.00"}
        group, reasons = prescreen(source, retail)
        self.assertEqual(group, "other")
        self.assertTrue(any("件数规格不同" in r for r in reasons))

    def test_extreme_low_price_ratio_classified_as_other(self):
        # retail 1.00 vs source 20.00 -> ratio 0.05 < 0.7 (accessory / parts)
        source = {"title": "儿童磁力拼图玩具女孩", "price_value": "20.00"}
        retail = {"title": "儿童磁力拼图贴纸散件配件", "price_value": "1.00"}
        group, reasons = prescreen(source, retail)
        self.assertEqual(group, "other")
        self.assertTrue(any("零售单价远低于货源价" in r for r in reasons))

    def test_extreme_high_price_ratio_classified_as_other(self):
        # retail 300.00 vs source 20.00 -> ratio 15x > 8x (huge bulk / wholesale case)
        source = {"title": "儿童磁力拼图玩具女孩", "price_value": "20.00"}
        retail = {"title": "儿童磁力拼图整箱大礼盒套装", "price_value": "300.00"}
        group, reasons = prescreen(source, retail)
        self.assertEqual(group, "other")
        self.assertTrue(any("高于货源价8倍" in r for r in reasons))

    def test_reasonable_compatible_listing_classified_as_likely(self):
        source = {"title": "儿童磁力拼图书3到6岁益智早教", "price_value": "15.00"}
        retail = {"title": "儿童磁力拼图书大开本益智进阶玩具", "price_value": "35.00"}
        group, reasons = prescreen(source, retail)
        self.assertEqual(group, "likely")
        self.assertNotIn("confirmed", group)
        self.assertTrue(any("价格倍率合理" in r or "类目相符" in r for r in reasons))
