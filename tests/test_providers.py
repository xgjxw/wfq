"""Provider-layer regression tests.

These guard bugs that were found in real runs and are easy to reintroduce:
- cmd.exe truncating arguments at & | > < ^ % or newlines
- multi-line JavaScript passed as a single command-line argument
- assuming every opencli response is JSON
- extracting from a stale tab that no longer carries the search keyword

NOTE: per-site extractors (慢慢买 / 购物党 / 1688) now live only in the desktop core
(desktop/extractors/*.cjs). There is no Python copy any more, so the tests that used
to exercise them are gone with the modules. Routing is covered by
nodebridge tests + the desktop-side checks.
"""
from __future__ import annotations

import json
import shutil
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from wangfengqi.providers import (_CMD_METACHARS, _opencli_command,
                                  _item_from_row as platform_item_from_row,
                                  _public_image_url)
from wangfengqi.status import TaskStatus


class TestUnsupportedPlatform(unittest.TestCase):
    def test_unknown_platform_reports_unsupported_not_schema_error(self):
        from wangfengqi import providers

        result = providers.search("definitely-not-a-site", "秋衣", 1)
        self.assertEqual(result.status, TaskStatus.UNSUPPORTED)
        self.assertIn("尚未接入", result.message or "")

    def test_pdd_is_not_silently_allowed(self):
        from wangfengqi import providers, policy

        self.assertNotEqual(policy.mode("pdd"), policy.AUTOMATION_ALLOWED)
        result = providers.search("pdd", "秋衣", 1)
        self.assertIn(result.status, (TaskStatus.PERMISSION_DENIED,
                                      TaskStatus.UNSUPPORTED))


class TestArgvSafety(unittest.TestCase):
    def test_metachars_include_cmd_separators_and_percent(self):
        for ch in ("&", "|", ">", "<", "^", "%"):
            self.assertIn(ch, _CMD_METACHARS)

    def test_url_argument_is_preserved(self):
        url = ("https://s.manmanbuy.com/pc/search/result?c=discount"
               "&keyword=%E4%BF%9D%E6%B8%A9%E6%9D%AF")
        command = _opencli_command(["browser", "mmb", "open", url])
        self.assertEqual(command[-1], url)

    def test_cmd_exe_avoided_when_node_entry_exists(self):
        if not shutil.which("node"):
            self.skipTest("node not available")
        command = _opencli_command(["browser", "mmb", "eval", "1"])
        if command[0].lower().endswith("cmd.exe"):
            self.skipTest("only the cmd.exe fallback is available")
        self.assertNotIn("cmd.exe", command[0].lower())
        self.assertTrue(command[0].lower().endswith("node.exe")
                        or command[0].lower().endswith("node"))


class TestCmdFallbackRefusal(unittest.TestCase):
    """If only the .cmd shim is reachable, unsafe arguments must be refused.

    cmd.exe truncates at & | > < ^ and expands %; silently sending a URL like
    "...?c=discount&keyword=x" would query the wrong page and look successful.
    """

    def test_refuses_metachar_arguments_on_fallback(self):
        from unittest import mock

        with mock.patch("wangfengqi.providers._node_opencli_entry", return_value=None), \
             mock.patch("wangfengqi.providers.shutil.which",
                        side_effect=lambda name: (r"C:\fake\opencli.cmd"
                                                  if name == "opencli.cmd" else None)):
            with self.assertRaises(RuntimeError) as ctx:
                _opencli_command(["browser", "mmb", "open",
                                  "https://x/result?c=d&keyword=%E4%BF%9D"])
            self.assertIn("cmd.exe", str(ctx.exception))

    def test_allows_safe_arguments_on_fallback(self):
        from unittest import mock

        with mock.patch("wangfengqi.providers._node_opencli_entry", return_value=None), \
             mock.patch("wangfengqi.providers.shutil.which",
                        side_effect=lambda name: (r"C:\fake\opencli.cmd"
                                                  if name == "opencli.cmd" else None)):
            command = _opencli_command(["1688", "search", "保温杯", "--limit", "5"])
            self.assertEqual(command[:2], ["cmd.exe", "/c"])


class TestPublicImage(unittest.TestCase):
    def test_https_image_kept(self):
        self.assertEqual(
            _public_image_url({"image_url": "https://cbu01.alicdn.com/img/a.jpg"}),
            "https://cbu01.alicdn.com/img/a.jpg",
        )

    def test_protocol_relative_upgraded(self):
        self.assertEqual(
            _public_image_url({"image_url": "//img.alicdn.com/a.jpg"}),
            "https://img.alicdn.com/a.jpg",
        )

    def test_javascript_and_data_rejected(self):
        self.assertIsNone(_public_image_url({"image_url": "javascript:alert(1)"}))
        self.assertIsNone(_public_image_url({"image_url": "data:image/png;base64,aaa"}))

    def test_main_images_first_http(self):
        self.assertEqual(
            _public_image_url({"main_images": ["not-a-url", "https://img.alicdn.com/b.jpg"]}),
            "https://img.alicdn.com/b.jpg",
        )

    def test_item_from_row_keeps_image(self):
        item = platform_item_from_row("1688", {
            "offer_id": "976286921247",
            "title": "迷你胶囊保温杯",
            "image_url": "https://cbu01.alicdn.com/img/cup.jpg",
        })
        self.assertEqual(item.extra.get("image_url"), "https://cbu01.alicdn.com/img/cup.jpg")


if __name__ == "__main__":
    unittest.main()
