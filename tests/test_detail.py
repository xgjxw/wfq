"""Detail-fetch plumbing tests (`opportunity scan --detail N`).

Detail pages give the main image and a possible SKU price. They are rate-limited by
design (docs/12: the local limiter cannot see IP-level volume), so the cap and the
"only comparable/confirmed" rule are enforced here rather than trusted to callers.
"""
from __future__ import annotations

import sys
import unittest
from decimal import Decimal
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi import cli, providers
from wangfengqi.normalize import CleanItem, PriceField
from wangfengqi.status import FieldStatus, TaskStatus

ROOT = Path(__file__).resolve().parents[1]


def detail_result(item_id: str, price: str | None = "6.50-7.20",
                  images: list | None = None, ok: bool = True) -> providers.TaskResult:
    if not ok:
        return providers.TaskResult(site="1688", task="detail", params={"item_id": item_id},
                                    status=TaskStatus.NEEDS_VERIFICATION,
                                    message="测试：需要验证")
    return providers.TaskResult(
        site="1688", task="detail", params={"item_id": item_id}, status=TaskStatus.OK,
        items=[CleanItem(
            platform="1688", item_id=item_id, title="详情商品", title_raw="详情商品",
            title_cleaned=False, url=None,
            price=(PriceField(raw=price, value=Decimal("6.50"), value_high=Decimal("7.20"),
                              status=FieldStatus.PARTIAL) if price else
                   PriceField(raw=None, status=FieldStatus.UNKNOWN)),
            seller=None, seller_raw=None, seller_cleaned=False, sales=None,
            extra={"image_url": (images or ["https://cbu01.alicdn.com/d.jpg"])[0],
                   "main_images": images or [], "fields": {"商品名称": "详情商品"}}),
        ])


def card_with_targets(statuses: list[str]) -> list[dict]:
    return [{
        "label": "候选",
        "source_offer": {"platform": "1688", "item_id": "S1", "title": "货源"},
        "targets": [{"platform": "taobao", "item_id": f"T{index}",
                     "title": f"对照{index}", "match": {"status": status}}
                    for index, status in enumerate(statuses)],
    }]


class TestDetailPayload(unittest.TestCase):
    def test_images_are_filtered_to_http_urls(self):
        result = detail_result("S1", images=["javascript:alert(1)", "//cbu01.alicdn.com/x.jpg",
                                             "https://img.alicdn.com/y.jpg"])
        payload = cli._detail_payload(result)
        self.assertEqual(payload["images"], ["https://cbu01.alicdn.com/x.jpg",
                                             "https://img.alicdn.com/y.jpg"])

    def test_range_detail_price_keeps_both_bounds_and_partial_status(self):
        payload = cli._detail_payload(detail_result("S1"))
        self.assertEqual(payload["price_value"], "6.50")
        self.assertEqual(payload["price_high"], "7.20")
        self.assertEqual(payload["price_status"], "partial")
        self.assertIn("未绑定颜色尺码", payload["note"])

    def test_failed_detail_records_status_without_inventing_a_price(self):
        payload = cli._detail_payload(detail_result("S1", ok=False))
        self.assertEqual(payload["status"], TaskStatus.NEEDS_VERIFICATION.value)
        self.assertNotIn("price_value", payload)


class TestAttachDetails(unittest.TestCase):
    def test_cap_is_enforced_and_every_call_sleeps(self):
        cards = card_with_targets(["comparable"] * 6)
        seen: list[str] = []

        def fake_detail(site, item_id, timeout=0):
            seen.append(item_id)
            return detail_result(item_id)

        with patch.object(cli.providers, "detail", side_effect=fake_detail), \
                patch.object(cli.time, "sleep") as sleeper:
            cli._attach_details(cards, [], detail=99)
        # 1 source + at most MAX_DETAIL_FETCHES targets.
        self.assertEqual(len(seen), 1 + cli.MAX_DETAIL_FETCHES)
        self.assertGreaterEqual(sleeper.call_count, cli.MAX_DETAIL_FETCHES)

    def test_only_comparable_or_confirmed_targets_are_fetched(self):
        cards = card_with_targets(["rejected", "pending", "comparable", "confirmed"])
        seen: list[str] = []

        def fake_detail(site, item_id, timeout=0):
            seen.append(item_id)
            return detail_result(item_id)

        with patch.object(cli.providers, "detail", side_effect=fake_detail), \
                patch.object(cli.time, "sleep"):
            cli._attach_details(cards, [], detail=3)
        target_ids = [item_id for item_id in seen if item_id != "S1"]
        self.assertEqual(target_ids, ["T2", "T3"])

    def test_source_detail_is_attached_to_the_card(self):
        cards = card_with_targets(["comparable"])

        def fake_detail(site, item_id, timeout=0):
            return detail_result(item_id)

        with patch.object(cli.providers, "detail", side_effect=fake_detail), \
                patch.object(cli.time, "sleep"):
            cli._attach_details(cards, [], detail=1)
        self.assertIn("detail", cards[0]["source_offer"])
        self.assertEqual(cards[0]["source_offer"]["detail"]["price_raw"], "6.50-7.20")

    def test_no_comparable_target_still_takes_the_source_page(self):
        cards = card_with_targets(["pending", "rejected"])
        seen: list[str] = []

        def fake_detail(site, item_id, timeout=0):
            seen.append(item_id)
            return detail_result(item_id)

        with patch.object(cli.providers, "detail", side_effect=fake_detail), \
                patch.object(cli.time, "sleep"):
            cli._attach_details(cards, [], detail=2)
        self.assertEqual(seen, ["S1"])

    def test_detail_results_are_returned_for_recording(self):
        """A failed detail page must be auditable, so the task results come back."""
        cards = card_with_targets(["comparable"])

        def fake_detail(site, item_id, timeout=0):
            return detail_result(item_id, ok=(item_id != "T0"))

        with patch.object(cli.providers, "detail", side_effect=fake_detail), \
                patch.object(cli.time, "sleep"):
            results = cli._attach_details(cards, [], detail=2)
        self.assertEqual([result.site for result in results], ["1688", "1688"])
        self.assertEqual([result.task for result in results], ["detail", "detail"])
        self.assertTrue(results[0].ok)
        self.assertFalse(results[1].ok)
        self.assertEqual([result.params["item_id"] for result in results], ["S1", "T0"])


class TestRespectInterval(unittest.TestCase):
    """A detail fetch follows a search on the same platform, so it must wait the
    remaining minimum interval instead of being refused (docs/12)."""

    def test_waits_exactly_the_remaining_interval(self):
        decision = cli.policy.Decision(allowed=False, reason="距上次调用仅 4 秒",
                                       wait_seconds=11)
        with patch.object(cli.policy, "check", return_value=decision), \
                patch.object(cli.time, "sleep") as sleeper:
            cli._respect_interval("1688")
        sleeper.assert_called_once_with(12)

    def test_no_wait_when_the_platform_is_already_available(self):
        with patch.object(cli.policy, "check",
                          return_value=cli.policy.Decision(allowed=True)), \
                patch.object(cli.time, "sleep") as sleeper:
            cli._respect_interval("taobao")
        sleeper.assert_not_called()

    def test_a_wait_longer_than_the_budget_is_not_taken(self):
        decision = cli.policy.Decision(allowed=False, reason="节流", wait_seconds=600)
        with patch.object(cli.policy, "check", return_value=decision), \
                patch.object(cli.time, "sleep") as sleeper:
            cli._respect_interval("1688")
        sleeper.assert_not_called()

    def test_never_lowers_the_interval(self):
        # The helper may only sleep; it must not call record_outcome or change policy.
        source = (ROOT / "wangfengqi" / "cli.py").read_text(encoding="utf-8")
        start = source.index("def _respect_interval")
        body = source[start:source.index("def _attach_details")]
        self.assertNotIn("record_outcome", body)
        self.assertNotIn("min_interval_seconds =", body)


if __name__ == "__main__":
    unittest.main()
