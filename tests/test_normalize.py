"""Normalizer tests. Run: python -m unittest discover -s tests -v"""
from __future__ import annotations

import sys
import unittest
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi.normalize import clean_seller, clean_title, parse_price, parse_sales
from wangfengqi.status import FieldStatus, SalesKind


class TestPrice(unittest.TestCase):
    def test_plain_price(self):
        field = parse_price("¥89.9")
        self.assertEqual(field.value, Decimal("89.9"))
        self.assertIsNone(field.conditions)
        self.assertEqual(field.status, FieldStatus.OK)

    def test_range_is_not_a_single_price(self):
        field = parse_price("¥14.90-42.90")
        self.assertEqual(field.value, Decimal("14.90"))
        self.assertEqual(field.value_high, Decimal("42.90"))
        self.assertEqual(field.status, FieldStatus.PARTIAL)
        self.assertTrue(field.is_range)

    def test_conditions_are_preserved(self):
        field = parse_price("22.45元（需买2件，需用券）")
        self.assertEqual(field.value, Decimal("22.45"))
        self.assertEqual(field.conditions, "需买2件，需用券")

    def test_empty_is_unknown_not_zero(self):
        self.assertEqual(parse_price(None).status, FieldStatus.UNKNOWN)
        self.assertEqual(parse_price("").status, FieldStatus.UNKNOWN)
        self.assertIsNone(parse_price("").value)

    def test_text_without_number_is_unknown(self):
        field = parse_price("面议")
        self.assertIsNone(field.value)
        self.assertEqual(field.status, FieldStatus.UNKNOWN)

    def test_taobao_question_mark_is_unconfirmed_list_price(self):
        field = parse_price("¥3?")
        self.assertEqual(field.value, Decimal("3"))
        self.assertEqual(field.conditions, "列表未给确定价")
        self.assertEqual(field.status, FieldStatus.OK)
        self.assertIsNone(field.value_high)

    def test_from_price_marker(self):
        field = parse_price("¥9起")
        self.assertEqual(field.value, Decimal("9"))
        self.assertEqual(field.conditions, "列表未给确定价")

    def test_labeled_original_and_sale(self):
        field = parse_price("原价99 券后39.72")
        self.assertEqual(field.value, Decimal("39.72"))
        self.assertEqual(field.list_price, Decimal("99"))
        self.assertIn("券后", field.conditions or "")

    def test_promo_keeps_original_without_coupon_condition(self):
        field = parse_price("促销价39.72 原价99")
        self.assertEqual(field.value, Decimal("39.72"))
        self.assertEqual(field.list_price, Decimal("99"))
        self.assertIsNone(field.conditions)

    def test_two_yen_amounts_are_sale_and_original(self):
        field = parse_price("¥39.72¥99.00")
        self.assertEqual(field.value, Decimal("39.72"))
        self.assertEqual(field.list_price, Decimal("99.00"))
        self.assertIsNone(field.value_high)

    def test_range_is_not_a_discount(self):
        field = parse_price("¥14.90-42.90")
        self.assertTrue(field.is_range)
        self.assertIsNone(field.list_price)

    def test_coin_addon_is_not_original_price(self):
        field = parse_price("56.46元+0.44元淘金币")
        self.assertEqual(field.value, Decimal("56.46"))
        self.assertIsNone(field.list_price)


class TestSales(unittest.TestCase):
    def test_paid_buyers(self):
        field = parse_sales("20万+人付款")
        self.assertEqual(field.value, Decimal("200000"))
        self.assertEqual(field.kind, SalesKind.PAID_BUYERS)

    def test_viewed_is_not_paid(self):
        field = parse_sales("1万+人看过")
        self.assertEqual(field.kind, SalesKind.VIEWED)

    def test_bare_number_is_unknown(self):
        field = parse_sales("全网销量3.7")
        self.assertEqual(field.status, FieldStatus.UNKNOWN)
        self.assertIsNone(field.value)

    def test_sold_units(self):
        field = parse_sales("已售6200+套")
        self.assertEqual(field.value, Decimal("6200"))
        self.assertEqual(field.kind, SalesKind.SOLD_UNITS)

    def test_empty_unknown(self):
        self.assertIsNone(parse_sales(None).value)


class TestSellerClean(unittest.TestCase):
    def test_plain_seller_untouched(self):
        cleaned, changed = clean_seller("海澜之家内裤旗舰店")
        self.assertEqual(cleaned, "海澜之家内裤旗舰店")
        self.assertFalse(changed)

    def test_strips_sold_count_prefix(self):
        cleaned, changed = clean_seller("已售40万+3万+人种草浪莎京东自营")
        self.assertTrue(changed)
        self.assertIn("浪莎", cleaned)

    def test_strips_coupon_prefix(self):
        cleaned, changed = clean_seller("券后1件5折降价红豆内衣京东自营旗舰店")
        self.assertTrue(changed)
        self.assertIn("红豆", cleaned)

    def test_strips_numeric_prefix(self):
        cleaned, changed = clean_seller("8券后1件5折降价猫人京东自营旗舰店")
        self.assertTrue(changed)
        self.assertIn("猫人", cleaned)

    def test_does_not_blank_the_name(self):
        cleaned, _ = clean_seller("149")
        self.assertEqual(cleaned, "149")

    def test_real_observed_jd_seller_strings(self):
        """Strings actually returned by the JD adapter on 2026-10-16."""
        cases = {
            "8券满1享5折节日价保红豆内衣京东自营旗舰店": "红豆内衣京东自营旗舰店",
            "149券满1享5折节日价保猫人京东自营旗舰店": "猫人京东自营旗舰店",
            "5节日价保包邮恒源祥（HYX）京东自营旗舰店": "恒源祥（HYX）京东自营旗舰店",
            "已售40万+3万+人种草浪莎京东自营": "浪莎京东自营",
            "万+30天种草飙升5倍红豆内衣京东自营旗舰店": "红豆内衣京东自营旗舰店",
        }
        for raw, expected in cases.items():
            with self.subTest(raw=raw):
                self.assertEqual(clean_seller(raw)[0], expected)

    def test_plain_names_never_modified(self):
        for name in ("海澜之家内裤旗舰店", "海澜之家针织旗舰店", "南极人官方旗舰店"):
            with self.subTest(name=name):
                self.assertEqual(clean_seller(name)[0], name)

    def test_empty(self):
        self.assertEqual(clean_seller(None), (None, False))
        self.assertEqual(clean_seller("   "), (None, False))


class TestTitleClean(unittest.TestCase):
    def test_strips_ad_prefix(self):
        cleaned, changed = clean_title("广告海澜之家秋衣秋裤套装男士保暖内衣")
        self.assertFalse(cleaned.startswith("广告"))
        self.assertTrue(changed)

    def test_strips_rank_suffix(self):
        cleaned, changed = clean_title("红豆内衣纯棉套装热卖榜第1名")
        self.assertNotIn("热卖榜", cleaned)
        self.assertTrue(changed)

    def test_plain_title_untouched(self):
        cleaned, changed = clean_title("男士纯棉秋衣秋裤套装")
        self.assertEqual(cleaned, "男士纯棉秋衣秋裤套装")
        self.assertFalse(changed)


if __name__ == "__main__":
    unittest.main()
