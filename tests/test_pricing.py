"""Pricing and matching tests."""
from __future__ import annotations

import json
import sys
import unittest
from decimal import Decimal
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi.cli import _build_candidate
from wangfengqi.reports import (UI_SCHEMA, attach_listing_samples, build_compare_html,
                                build_price_band, build_summary_table, build_ui_run,
                                listing_sample, price_view, write_ui_run)
from wangfengqi.matching import (NO_QUOTE_BASIS, NO_QUOTE_CONCLUSION, extract_specs,
                                 grade_match, price_band_targets, price_evidence,
                                 quote_targets, refine_downstream_keyword)
from wangfengqi.normalize import CleanItem, PriceField, SalesField, parse_price
from wangfengqi.pricing import (FULFILMENT_DROPSHIP, FULFILMENT_SELF_STOCK, Assumptions,
                                money, scenario)
from wangfengqi.status import BrandStatus, FieldStatus, MatchStatus


def demo_assumptions() -> Assumptions:
    return Assumptions.from_dict({
        "platform_fee_rate": 0.06, "packaging_cost": 1.0,
        "after_sales_reserve_rate": 0.07, "other_variable_cost": 1.5,
        "target_contribution": 5.0,
    })


class TestScenario(unittest.TestCase):
    def test_fixed_baseline(self):
        """39.90 - 13 - 4 - 2.39(6%) - 1.00 - 2.79(7%) - 1.50 = 15.22 before CAC."""
        result = scenario(Decimal("39.90"), Decimal("13"), Decimal("4"), demo_assumptions())
        self.assertEqual(money(result.contribution_before_cac), "15.22")
        self.assertEqual(money(result.max_cac), "10.22")

    def test_negative_contribution_allowed(self):
        result = scenario(Decimal("39.90"), Decimal("40"), Decimal("4"), demo_assumptions())
        self.assertTrue(result.contribution_before_cac < 0)

    def test_money_is_decimal_not_float(self):
        result = scenario(Decimal("10.10"), Decimal("1.01"), Decimal("0.10"), demo_assumptions())
        self.assertIsInstance(result.contribution_before_cac, Decimal)

    def test_higher_purchase_reduces_space(self):
        low = scenario(Decimal("59"), Decimal("14.90"), Decimal("5.5"), demo_assumptions())
        high = scenario(Decimal("59"), Decimal("42.90"), Decimal("5.5"), demo_assumptions())
        self.assertGreater(low.max_cac, high.max_cac)
        self.assertTrue(high.max_cac < 0)


class TestFulfilment(unittest.TestCase):
    def test_dropship_has_no_reship(self):
        result = scenario(Decimal("59"), Decimal("20"), Decimal("5"),
                          demo_assumptions(), fulfilment=FULFILMENT_DROPSHIP)
        self.assertEqual(result.reship, Decimal("0"))
        self.assertEqual(result.total_fulfilment, Decimal("5"))

    def test_self_stock_adds_reship_cost(self):
        result = scenario(Decimal("59"), Decimal("20"), Decimal("5"),
                          demo_assumptions(), fulfilment=FULFILMENT_SELF_STOCK)
        self.assertEqual(result.reship, Decimal("6.0"))
        self.assertEqual(result.total_fulfilment, Decimal("11.0"))

    def test_self_stock_reduces_contribution_by_reship(self):
        drop = scenario(Decimal("59"), Decimal("20"), Decimal("5"),
                        demo_assumptions(), fulfilment=FULFILMENT_DROPSHIP)
        stock = scenario(Decimal("59"), Decimal("20"), Decimal("5"),
                         demo_assumptions(), fulfilment=FULFILMENT_SELF_STOCK)
        self.assertEqual(drop.contribution_before_cac - stock.contribution_before_cac,
                         Decimal("6.0"))

    def test_retail_sourcing_often_has_no_space(self):
        """A retail price is already the buyer price; reselling it rarely leaves room."""
        result = scenario(Decimal("59"), Decimal("55"), Decimal("0"),
                          demo_assumptions(), fulfilment=FULFILMENT_SELF_STOCK)
        self.assertTrue(result.max_cac < 0)

    def test_unknown_mode_rejected(self):
        with self.assertRaises(ValueError):
            scenario(Decimal("59"), Decimal("20"), Decimal("5"),
                     demo_assumptions(), fulfilment="teleport")


class TestSpecs(unittest.TestCase):
    def test_set_vs_single_piece_conflict(self):
        source = extract_specs("男士纯棉秋衣秋裤套装")
        target = extract_specs("男士纯棉秋裤单件打底保暖裤")
        self.assertEqual(source.piece, "套装")
        self.assertEqual(target.piece, "单件")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)

    def test_material_conflict(self):
        source = extract_specs("男士秋衣秋裤套装纯棉")
        target = extract_specs("男士秋衣秋裤套装德绒")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)

    def test_brand_on_one_side_is_rejected(self):
        source = extract_specs("男士纯棉秋衣秋裤套装半高领")
        target = extract_specs("海澜之家男士纯棉秋衣秋裤套装半高领")
        self.assertEqual(target.brand_status, BrandStatus.RECOGNIZED)
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)
        self.assertTrue(verdict.conflicts)

    def test_same_specs_is_comparable_not_confirmed(self):
        source = extract_specs("男士纯棉秋衣秋裤套装圆领")
        target = extract_specs("男士纯棉秋衣秋裤套装圆领")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.COMPARABLE)

    def test_human_confirmation_required_for_confirmed(self):
        source = extract_specs("男士纯棉秋衣秋裤套装圆领")
        target = extract_specs("男士纯棉秋衣秋裤套装圆领")
        verdict = grade_match(source, target, human_confirmed=True)
        self.assertEqual(verdict.status, MatchStatus.CONFIRMED)

    def test_missing_specs_is_pending(self):
        source = extract_specs("保暖内衣")
        target = extract_specs("保暖内衣")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.PENDING)

    def test_gender_conflict(self):
        source = extract_specs("男士纯棉秋衣秋裤套装")
        target = extract_specs("女士纯棉秋衣秋裤套装")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)

    def test_food_bag_vs_quilt_bag_rejected(self):
        source = extract_specs("真空袋现货家用熟食保鲜密封压缩塑封袋网纹路真空食品包装袋")
        target = extract_specs("真空压缩袋衣服棉被专用行李箱抽气")
        self.assertEqual(source.category, "食品真空袋")
        self.assertEqual(target.category, "棉被压缩袋")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)
        self.assertTrue(any("类目不同" in item for item in verdict.conflicts))

    def test_charge_warmer_vs_heat_patch_rejected(self):
        source = extract_specs("外贸跨境充电式暖水袋暖宝宝电热宝暖手宝")
        target = extract_specs("穿戴式暖手宝 生姜艾草海绵宝宝款 20贴")
        self.assertEqual(source.category, "充电暖手宝")
        self.assertEqual(target.category, "暖贴")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)

    def test_steel_grade_conflict(self):
        source = extract_specs("304不锈钢迷你保温杯500ml")
        target = extract_specs("316不锈钢保温杯500ml")
        self.assertEqual(source.materials, ("304",))
        self.assertEqual(target.materials, ("316",))
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)
        self.assertTrue(any("材质不同" in item for item in verdict.conflicts))

    def test_pack_count_conflict(self):
        source = extract_specs("硅胶眼镜防滑套6件套")
        target = extract_specs("硅胶眼镜防滑套单只")
        self.assertEqual(source.pack_count, 6)
        self.assertEqual(target.pack_count, 1)
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)

    def test_capacity_conflict(self):
        source = extract_specs("304不锈钢保温杯350ml")
        target = extract_specs("304不锈钢保温杯500ml")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)
        self.assertTrue(any("容量不同" in item for item in verdict.conflicts))

    def test_unbranded_vs_known_brand_cup_rejected(self):
        source = extract_specs("迷你胶囊304不锈钢保温杯500ml")
        target = extract_specs("贝亲宝宝保温杯儿童水杯500ml 304不锈钢")
        self.assertEqual(target.brand, "贝亲")
        verdict = grade_match(source, target)
        self.assertEqual(verdict.status, MatchStatus.REJECTED)

    def test_same_daily_specs_comparable(self):
        title = "304不锈钢保温杯500ml单只"
        verdict = grade_match(extract_specs(title), extract_specs(title))
        self.assertEqual(verdict.status, MatchStatus.COMPARABLE)


def _item(title: str, price: str, item_id: str = "1", platform: str = "taobao") -> CleanItem:
    return CleanItem(
        platform=platform,
        item_id=item_id,
        title=title,
        title_raw=title,
        title_cleaned=False,
        url="https://example.test/item",
        price=PriceField(raw=f"¥{price}", value=Decimal(price), status=FieldStatus.OK),
        seller="x",
        seller_raw="x",
        seller_cleaned=False,
        sales=SalesField(raw=None),
    )


class TestQuoteGate(unittest.TestCase):
    def test_quote_targets_drops_pending_and_rejected(self):
        comparable = extract_specs("男士纯棉秋衣秋裤套装圆领")
        pending = extract_specs("保暖内衣")
        rejected_set = extract_specs("男士纯棉秋衣秋裤套装")
        rejected_single = extract_specs("男士纯棉秋裤单件打底保暖裤")
        graded = [
            ("ok", grade_match(comparable, comparable)),
            ("pending", grade_match(pending, pending)),
            ("rejected", grade_match(rejected_set, rejected_single)),
        ]
        self.assertEqual(quote_targets(graded), ["ok"])

    def test_pending_only_does_not_enter_price_source(self):
        offer = _item("真空袋现货家用熟食保鲜密封压缩塑封袋", "0.12", "s", "1688")
        targets = [
            _item("真空压缩袋衣服棉被专用", "18.90", "t1"),
            _item("抽真空压缩袋家用衣物", "2.88", "t2"),
        ]
        card = _build_candidate(
            "真空压缩袋", offer, targets, demo_assumptions(), None,
            "1688", FULFILMENT_DROPSHIP,
            {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""},
        )
        self.assertEqual(card["source_offer"]["price_samples"], {"samples": 0})
        self.assertEqual(card["assumptions"]["sell_price_basis"], NO_QUOTE_BASIS)
        self.assertEqual(card["scenarios"], [])
        self.assertEqual(card["conclusion"], NO_QUOTE_CONCLUSION)
        self.assertTrue(all(t["match"]["status"] == MatchStatus.REJECTED.value
                            for t in card["targets"]))

    def test_comparable_prices_used_pending_ignored(self):
        title = "男士纯棉秋衣秋裤套装圆领"
        offer = _item(title, "36", "s", "1688")
        targets = [
            _item(title, "50", "ok"),
            _item("保暖内衣", "200", "pending"),
        ]
        card = _build_candidate(
            "秋衣", offer, targets, demo_assumptions(), None,
            "1688", FULFILMENT_DROPSHIP,
            {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""},
        )
        stats = card["source_offer"]["price_samples"]
        self.assertEqual(stats["samples"], 1)
        self.assertEqual(stats["median"], "50.00")
        self.assertNotIn("200", str(stats))
        # The comparable sample set the sell price; the pending row did not.
        self.assertTrue(card["scenarios"])
        self.assertIn("50.00", card["scenarios"][0]["case"])
        self.assertNotIn("200", str(card["scenarios"]))
        # 36 purchase against a 50 sale leaves negative space even before ads.
        self.assertEqual(card["verdict"], "暂不考虑")
        self.assertIn("没有空间", card["conclusion"])

    def test_command_sell_price_without_comparable_is_explicit_only(self):
        offer = _item("保暖内衣", "13", "s", "1688")
        targets = [_item("保暖内衣", "39.90", "t1")]
        card = _build_candidate(
            "保暖内衣", offer, targets, demo_assumptions(), Decimal("39.90"),
            "1688", FULFILMENT_DROPSHIP,
            {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""},
        )
        self.assertEqual(card["assumptions"]["sell_price_basis"], "命令指定")
        self.assertTrue(card["scenarios"])
        self.assertIn("命令指定", card["conclusion"])
        self.assertEqual(card["source_offer"]["price_samples"], {"samples": 0})


class TestRefineKeyword(unittest.TestCase):
    def test_food_bag_does_not_keep_quilt_keyword(self):
        title = "真空袋现货家用熟食保鲜密封压缩塑封袋网纹路真空食品包装袋定制"
        specs = extract_specs(title)
        query = refine_downstream_keyword(title, specs, "真空压缩袋")
        self.assertIn("食品真空袋", query)
        self.assertNotIn("真空压缩袋", query)
        self.assertNotIn("棉被", query)

    def test_capsule_cup_keeps_distinctive_tokens(self):
        title = "批发便携小巧口袋胶囊ins水杯学生出差旅行304不锈钢迷你保温杯"
        specs = extract_specs(title)
        query = refine_downstream_keyword(title, specs, "保温杯")
        self.assertIn("保温杯", query)
        self.assertIn("304", query)
        self.assertIn("胶囊", query)
        self.assertIn("迷你", query)
        self.assertNotEqual(query, "保温杯")

    def test_empty_falls_back(self):
        specs = extract_specs("")
        self.assertEqual(refine_downstream_keyword("", specs, "收纳盒"), "收纳盒")

    def test_age_only_falls_back_to_original_keyword(self):
        title = "儿童宝宝益智玩具礼物"
        query = refine_downstream_keyword(title, extract_specs(title), "儿童磁吸拼图书")
        self.assertEqual(query, "儿童磁吸拼图书")
        self.assertNotEqual(query, "儿童")
        self.assertNotEqual(query, "儿童 宝宝")

    def test_magnetic_puzzle_keeps_product_nouns_not_women(self):
        title = "磁力拼图公主变装女孩儿童玩具早教益智换装三合一磁吸宝宝多造型"
        query = refine_downstream_keyword(title, extract_specs(title), "儿童公主变装磁力拼图")
        self.assertIn("磁力拼图", query)
        self.assertIn("变装", query)
        self.assertIn("女童", query)
        self.assertNotIn("女士", query)
        self.assertNotEqual(query, "女士 儿童 宝宝")
        self.assertNotEqual(query, "儿童")

    def test_source_title_magnetic_book_not_just_child(self):
        title = "儿童进阶磁力拼图0-3岁磁性拼图3-6岁幼儿拼图亲子互动益智早教书"
        query = refine_downstream_keyword(title, extract_specs(title), "儿童磁吸拼图书")
        self.assertIn("磁力拼图", query)
        self.assertNotEqual(query, "儿童")

    def test_build_candidate_records_downstream_keyword(self):
        title = "男士纯棉秋衣秋裤套装圆领"
        offer = _item(title, "36", "s", "1688")
        card = _build_candidate(
            "秋衣", offer, [_item(title, "50", "ok")], demo_assumptions(), None,
            "1688", FULFILMENT_DROPSHIP,
            {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""},
            downstream_keyword="保暖内衣 纯棉",
        )
        self.assertEqual(card["downstream_keyword"], "保暖内衣 纯棉")

    def test_compare_html_embeds_images_not_confirm(self):
        html_doc = build_compare_html("保温杯", "2026-10-16", [{
            "label": "胶囊杯",
            "source_offer": {
                "title": "货源杯",
                "price_raw": "¥6.5",
                "url": "https://detail.1688.com/offer/1.html",
                "image_url": "https://cbu01.alicdn.com/img/src.jpg",
            },
            "targets": [{
                "title": "对照杯",
                "price_raw": "¥18.9",
                "url": "https://item.taobao.com/item.htm?id=1",
                "image_url": "https://img.alicdn.com/img/dst.jpg",
                "match": {"status": "pending"},
            }],
        }])
        self.assertIn("https://cbu01.alicdn.com/img/src.jpg", html_doc)
        self.assertIn("https://img.alicdn.com/img/dst.jpg", html_doc)
        self.assertIn("pending", html_doc)
        self.assertIn("不能据此自动确认同款", html_doc)
        self.assertNotIn("javascript:", html_doc)
        self.assertIn('class="summary"', html_doc)
        self.assertIn('class="grid"', html_doc)
        self.assertNotIn('class="row"', html_doc)

    def test_compare_html_marks_cheapest_usable_sample(self):
        html_doc = build_compare_html("拼图", "2026-10-19", [{
            "label": "公主变装",
            "verdict": "待补数据",
            "source_offer": {"title": "货源拼图", "price_raw": "¥3.3"},
            "targets": [
                {"platform": "taobao", "item_id": "cheap",
                 "title": "公主变装磁力拼图", "price_raw": "¥12.8",
                 "price_value": "12.8", "price_status": "ok",
                 "match": {"status": "pending"}},
                {"platform": "taobao", "item_id": "reject",
                 "title": "润肤乳", "price_raw": "¥1",
                 "price_value": "1", "price_status": "ok",
                 "match": {"status": "rejected"}},
            ],
        }])
        self.assertIn("本次推荐样品", html_doc)
        self.assertIn("待核看图", html_doc)
        self.assertIn('class="item pending pick"', html_doc)
        self.assertIn("不能铺货", html_doc)
        self.assertIn("润肤乳", html_doc)

    def test_compare_html_shows_original_and_sale(self):
        html_doc = build_compare_html("拼图", "2026-10-20", [{
            "label": "折扣款",
            "source_offer": {"title": "货源", "price_raw": "¥3.3", "price_value": "3.30"},
            "targets": [{
                "platform": "taobao", "item_id": "1", "title": "公主变装",
                "price_raw": "原价99 券后39.72", "price_value": "39.72",
                "price_list": "99.00", "price_conditions": "券后",
                "match": {"status": "pending"},
            }],
        }])
        self.assertIn(">¥39.72<", html_doc)
        self.assertIn("<s>¥99.00</s>", html_doc)
        self.assertIn("原价", html_doc)
        view = price_view({
            "price_value": "39.72", "price_list": "99.00", "price_conditions": "券后",
            "price_raw": "原价99 券后39.72",
        })
        self.assertTrue(view["dual"])
        self.assertIn("现价", view["text"])

    def test_ui_run_file_is_frontend_contract(self):
        import tempfile
        cards = [{
            "label": "胶囊杯", "conclusion": "无可比同款，不出差价。",
            "scenarios": [],
            "targets": [
                {"match": {"status": "pending"}},
                {"match": {"status": "rejected"}},
            ],
        }]
        payload = build_ui_run(
            kind="opportunity", run_id="opportunity-test",
            keyword="保温杯", collected_at="2026-10-16T17:00:00",
            cards=cards, artifacts={"compare_html": "x.html"},
            source="1688", platforms=["taobao"],
            downstream_keyword="保温杯 304",
        )
        self.assertEqual(payload["schema"], UI_SCHEMA)
        self.assertEqual(payload["match_counts"]["pending"], 1)
        self.assertEqual(payload["match_counts"]["rejected"], 1)
        self.assertFalse(payload["quoted"])
        with tempfile.TemporaryDirectory() as folder:
            runs = Path(folder) / "runs"
            latest = Path(folder) / "public" / "latest-run.json"
            path = write_ui_run(payload, runs_dir=runs, frontend_latest=latest)
            self.assertTrue(path.exists())
            self.assertTrue((runs / "latest.json").exists())
            self.assertTrue(latest.exists())
            index = json.loads((runs / "index.json").read_text(encoding="utf-8"))
            self.assertEqual(index[0]["id"], "opportunity-test")
        self.assertEqual(len(payload["summary"]), 1)


class TestListingSample(unittest.TestCase):
    def test_cheapest_confirmed_can_list(self):
        card = {
            "targets": [
                {"platform": "taobao", "item_id": "a", "title": "贵",
                 "price_value": "40", "price_raw": "¥40", "price_status": "ok",
                 "match": {"status": "confirmed"}},
                {"platform": "taobao", "item_id": "b", "title": "便宜",
                 "price_value": "13", "price_raw": "¥13", "price_status": "ok",
                 "match": {"status": "confirmed"}},
            ]
        }
        sample = listing_sample(card)
        self.assertEqual(sample["item_id"], "b")
        self.assertEqual(sample["role"], "confirmed_sample")
        self.assertTrue(sample["can_list"])

    def test_comparable_is_watch_not_listing(self):
        card = {
            "targets": [{
                "platform": "manmanbuy", "item_id": "jd13", "title": "京东侧公开价",
                "price_value": "13", "price_raw": "13元", "price_status": "ok",
                "match": {"status": "comparable"},
            }]
        }
        sample = listing_sample(card)
        self.assertEqual(sample["role"], "quote_sample")
        self.assertFalse(sample["can_list"])
        self.assertIn("不能铺货", sample["note"])

    def test_pending_visual_only_and_rejected_ignored(self):
        card = {
            "targets": [
                {"platform": "taobao", "item_id": "rej", "title": "冲突款",
                 "price_value": "1", "price_raw": "¥1", "price_status": "ok",
                 "match": {"status": "rejected"}},
                {"platform": "taobao", "item_id": "pend", "title": "待核拼图",
                 "price_value": "12.8", "price_raw": "¥12.8", "price_status": "ok",
                 "match": {"status": "pending"}},
            ]
        }
        sample = listing_sample(card)
        self.assertEqual(sample["item_id"], "pend")
        self.assertEqual(sample["role"], "visual_sample")
        self.assertFalse(sample["can_list"])

    def test_conditional_price_not_sampled(self):
        card = {
            "targets": [{
                "platform": "taobao", "item_id": "c", "title": "条件价",
                "price_value": "3", "price_raw": "¥3?", "price_status": "ok",
                "price_conditions": "?",
                "match": {"status": "pending"},
            }]
        }
        self.assertIsNone(listing_sample(card))

    def test_summary_table_has_header_and_sample(self):
        cards = attach_listing_samples([{
            "label": "货源A", "verdict": "待补数据",
            "source_offer": {"title": "儿童磁力拼图", "price_raw": "¥3.3"},
            "price_band": {"samples": 0},
            "targets": [{
                "platform": "taobao", "item_id": "1", "title": "公主变装磁力拼图",
                "price_value": "12.8", "price_raw": "¥12.8", "price_status": "ok",
                "match": {"status": "pending"},
            }],
        }])
        table = build_summary_table(cards)
        self.assertIn("| 货源 |", table)
        self.assertIn("待补数据", table)
        self.assertIn("¥3.3", table)
        self.assertIn("待核看图", table)


class TestPriceEvidenceGate(unittest.TestCase):
    """docs/09 section 4 + docs/04 section 2/10: a conditional or unbound-range
    price is not an effective price and must not set the market band."""

    def test_conditional_price_rejected(self):
        ok, reason = price_evidence(parse_price("22.45元（需买2件，需用券）"))
        self.assertFalse(ok)
        self.assertEqual(reason, "带购买条件未核实")

    def test_range_price_rejected(self):
        ok, reason = price_evidence(parse_price("18.00-50.00"))
        self.assertFalse(ok)
        self.assertEqual(reason, "区间价未绑定SKU")

    def test_plain_price_accepted(self):
        self.assertEqual(price_evidence(parse_price("29.90")), (True, None))

    def test_non_positive_price_rejected(self):
        self.assertFalse(price_evidence(parse_price("0"))[0])

    def test_band_excludes_conditional_and_range_samples(self):
        title = "304不锈钢保温杯500ml单只"
        plain = _item(title, "30", "a")
        conditional = _item(title, "20", "b")
        conditional.price = parse_price("20.00（需买2件，需用券）")
        ranged = _item(title, "12", "c")
        ranged.price = parse_price("12.00-40.00")
        graded = [(item, grade_match(extract_specs(title), extract_specs(title)))
                  for item in (plain, conditional, ranged)]
        usable, excluded = price_band_targets(graded)
        self.assertEqual([item.item_id for item in usable], ["a"])
        self.assertEqual(excluded["带购买条件未核实"], 1)
        self.assertEqual(excluded["区间价未绑定SKU"], 1)

    def test_pending_price_never_reaches_band_even_if_plain(self):
        offer = extract_specs("304不锈钢保温杯500ml单只")
        vague = extract_specs("保温杯")
        graded = [(_item("保暖", "9", "x"), grade_match(offer, vague))]
        usable, excluded = price_band_targets(graded)
        self.assertEqual(usable, [])
        self.assertEqual(excluded, {})

    def test_card_band_uses_only_usable_prices(self):
        title = "304不锈钢保温杯500ml单只"
        offer = _item(title, "6.5", "s", "1688")
        plain = _item(title, "30", "a")
        cheap_conditional = _item(title, "9", "b")
        cheap_conditional.price = parse_price("9.00（需买3件）")
        card = _build_candidate("保温杯", offer, [plain, cheap_conditional], demo_assumptions(),
                                None, "1688", FULFILMENT_DROPSHIP,
                                {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""})
        band = card["price_band"]
        self.assertEqual(band["samples"], 1)
        self.assertEqual(band["min"], "30.00")
        self.assertEqual(band["excluded"]["带购买条件未核实"], 1)
        self.assertFalse(band["sufficient"])
        self.assertEqual(band["rule"], "nearest_rank_p25_p75_unweighted")
        self.assertNotIn("9.00", str(band.get("min")))

    def test_card_targets_carry_price_evidence_fields(self):
        title = "304不锈钢保温杯500ml单只"
        target = _item(title, "30", "a")
        card = _build_candidate("保温杯", _item(title, "6.5", "s", "1688"), [target],
                                demo_assumptions(), None, "1688", FULFILMENT_DROPSHIP,
                                {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""})
        first = card["targets"][0]
        self.assertEqual(first["price_value"], "30.00")
        self.assertIsNone(first["price_high"])
        self.assertIsNone(first["price_conditions"])
        self.assertEqual(first["price_status"], "ok")

    def test_conclusion_orders_decimal_values_not_strings(self):
        """"10.86" < "9.86" as text, so a string max/min inverted the range."""
        title = "304不锈钢保温杯500ml单只"
        offer = _item(title, "1.00", "s", "1688")
        offer.price = parse_price("1.00-2.00")
        card = _build_candidate("保温杯", offer, [_item(title, "28", "a")], demo_assumptions(),
                                None, "1688", FULFILMENT_DROPSHIP,
                                {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""})
        values = [Decimal(item["max_cac"]) for item in card["scenarios"]]
        low, high = str(min(values)), str(max(values))
        self.assertIn(f"{low} ~ {high} 元", card["conclusion"])

    def test_verdict_is_one_of_four_documented_states(self):
        title = "304不锈钢保温杯500ml单只"
        offer = _item(title, "6.5", "s", "1688")
        card = _build_candidate("保温杯", offer, [_item(title, "30", "a")], demo_assumptions(),
                                None, "1688", FULFILMENT_DROPSHIP,
                                {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""})
        self.assertIn(card["verdict"], ("待补数据", "待验样", "待小量试卖", "暂不考虑"))

    def test_verdict_needs_data_when_no_usable_sample(self):
        offer = _item("保温杯", "6.5", "s", "1688")
        vague = _item("保温杯", "30", "a")
        card = _build_candidate("保温杯", offer, [vague], demo_assumptions(),
                                Decimal("39.90"), "1688", FULFILMENT_DROPSHIP,
                                {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""})
        self.assertEqual(card["verdict"], "待补数据")

    def test_verdict_no_space_when_costs_exceed_price(self):
        title = "304不锈钢保温杯500ml单只"
        offer = _item(title, "60", "s", "1688")
        card = _build_candidate("保温杯", offer, [_item(title, "30", "a")], demo_assumptions(),
                                None, "1688", FULFILMENT_DROPSHIP,
                                {"label": "批发/工厂", "source_mode": "wholesale", "cost_note": ""})
        self.assertEqual(card["verdict"], "暂不考虑")

    def test_price_band_payload_marks_rule_and_threshold(self):
        band = build_price_band([Decimal("10.00"), Decimal("20.00")])
        self.assertFalse(band["sufficient"])
        self.assertEqual(band["min_samples"], 5)
        self.assertEqual(band["samples"], 2)
        full = build_price_band([Decimal(str(value)) for value in range(10, 20)])
        self.assertTrue(full["sufficient"])


if __name__ == "__main__":
    unittest.main()
