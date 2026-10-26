"""桌面核心桥接的协议转换测试（不联网、不起浏览器）。

平台抓取只有一份实现，在 desktop/core.cjs。
本文件只验证「Node 返回的 JSON → Python 数据契约」这一层转换是否正确，
所以用假 payload，不访问任何站点。
"""
from __future__ import annotations

import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi import nodebridge
from wangfengqi.status import TaskStatus


class TestTaskResultMapping(unittest.TestCase):
    def payload(self, **over):
        base = {
            "ok": True,
            "platform": "gwdang",
            "name": "购物党",
            "keyword": "保温杯",
            "total": 1,
            "guard": "passed",
            "items": [
                {
                    "id": "dp100066520098-3",
                    "title": "小熊（Bear）抽水器桶装水饮水机压水器",
                    "url": "https://www.gwdang.com/crc64/dp100066520098-3",
                    "price_text": "¥46.80",
                    "mall": "小熊京东自营旗舰店",
                    "price_signal": "30天低价",
                    "image_url": "https://img.example.com/a.jpg",
                }
            ],
            "durationMs": 9000,
        }
        base.update(over)
        return base

    def test_success_maps_to_ok(self):
        tr = nodebridge.task_result("gwdang", self.payload())
        self.assertEqual(tr.status, TaskStatus.OK)
        self.assertEqual(len(tr.items), 1)
        item = tr.items[0]
        self.assertEqual(item.platform, "gwdang")
        self.assertEqual(item.item_id, "dp100066520098-3")
        self.assertEqual(str(item.price.value), "46.80")
        self.assertEqual(item.extra["mall"], "小熊京东自营旗舰店")
        self.assertEqual(item.extra["image_url"], "https://img.example.com/a.jpg")
        self.assertEqual(item.extra["source"], "desktop-core")

    def test_verification_maps_to_needs_verification(self):
        for guard in ("verification", "verification-in-script", "needs-login"):
            tr = nodebridge.task_result(
                "1688", self.payload(ok=False, guard=guard, items=[], message="需要验证")
            )
            self.assertEqual(tr.status, TaskStatus.NEEDS_VERIFICATION, guard)

    def test_throttle_and_cooldown_map_to_permission_denied(self):
        for guard in ("throttled", "cooldown"):
            tr = nodebridge.task_result("gwdang", self.payload(ok=False, guard=guard, items=[]))
            self.assertEqual(tr.status, TaskStatus.PERMISSION_DENIED, guard)

    def test_timeout_maps_to_timeout(self):
        tr = nodebridge.task_result("1688", self.payload(ok=False, guard="timeout", items=[]))
        self.assertEqual(tr.status, TaskStatus.TIMEOUT)

    def test_guard_failures_map_to_schema_changed(self):
        for guard in ("keyword-mismatch", "redirected-home", "empty", "blank-page"):
            tr = nodebridge.task_result("gwdang", self.payload(ok=False, guard=guard, items=[]))
            self.assertEqual(tr.status, TaskStatus.SCHEMA_CHANGED, guard)

    def test_empty_but_ok_maps_to_no_results(self):
        tr = nodebridge.task_result("gwdang", self.payload(ok=True, items=[]))
        self.assertEqual(tr.status, TaskStatus.NO_RESULTS)

    def test_rows_without_id_are_dropped(self):
        payload = self.payload()
        payload["items"].append({"title": "无 id 的行", "price_text": "1"})
        tr = nodebridge.task_result("gwdang", payload)
        self.assertEqual(len(tr.items), 1)

    def test_non_http_image_is_dropped(self):
        payload = self.payload()
        payload["items"][0]["image_url"] = "javascript:alert(1)"
        tr = nodebridge.task_result("gwdang", payload)
        self.assertNotIn("image_url", tr.items[0].extra)


class TestRoutingConfiguration(unittest.TestCase):
    def test_node_engine_platforms_cover_all_extractors(self):
        # desktop/extractors 下有的平台，Python 侧不应再有自己的实现
        self.assertEqual(
            set(nodebridge.NODE_PLATFORMS), {"1688", "gwdang", "manmanbuy"}
        )

    def test_python_providers_have_no_duplicate_site_modules(self):
        from wangfengqi import providers

        package_dir = Path(providers.__file__).parent
        leftovers = [
            p.name
            for p in package_dir.glob("*.py")
            if p.stem in {"gwdang", "manmanbuy", "jd", "pdd"}
        ]
        self.assertEqual(leftovers, [], f"发现重复的站点实现：{leftovers}")

    def test_legacy_switch_disables_node_engine(self):
        import os
        from unittest.mock import patch
        from wangfengqi import providers

        with patch.dict(os.environ, {"WFQ_ENGINE": "legacy"}):
            self.assertFalse(providers.uses_node_engine("1688"))
        with patch.dict(os.environ, {"WFQ_ENGINE": ""}):
            # 具体结果取决于本机是否装了核心，这里只验证它不抛异常
            providers.uses_node_engine("1688")


if __name__ == "__main__":
    unittest.main()
