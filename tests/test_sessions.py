"""Offline regressions: first bind pins a Chrome directory; later checks reattach."""
from __future__ import annotations

import io
import json
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, patch

from wangfengqi import policy, providers, sessions
from wangfengqi.cli import main
from wangfengqi.status import TaskStatus


PROFILE = {"contextId": "test-profile", "extensionConnected": True,
           "extensionVersion": "1.0.24"}
STATUS = {"ok": True, "daemonVersion": "1.8.8", "extensionConnected": True,
          "profiles": [PROFILE]}
BINDING = sessions.Binding("1688", "test-profile", "target-1", "site:1688",
                           "adapter", "2026-10-16T00:00:00Z")
READY = sessions.BindingCheck(True, "ready", BINDING)


class TestBinding(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.path = Path(self.temp.name) / "bindings.json"
        self.state_patch = patch.object(sessions, "STATE_PATH", self.path)
        self.state_patch.start()
        self.addCleanup(self.state_patch.stop)
        self.addCleanup(self.temp.cleanup)
        self.url = "https://www.1688.com/"
        self.tabs = [{"page": "target-1", "url": self.url}]
        self.calls = []
        self.status = dict(STATUS)
        self.request_patch = patch.object(sessions, "_request", side_effect=self.request)
        self.request_patch.start()
        self.addCleanup(self.request_patch.stop)

    def request(self, path, body=None):
        self.calls.append((path, body))
        if path.startswith("/status"):
            return self.status
        if body["action"] == "bind":
            return {"ok": True, "page": "target-1", "data": {"url": self.url, "title": "not persisted"}}
        if body["action"] == "tabs":
            return {"ok": True, "data": self.tabs}
        self.fail(f"Unexpected browser action: {body['action']}")

    def persist(self):
        self.path.write_text(json.dumps({"1688": sessions.asdict(BINDING)}), encoding="utf-8")

    def test_unbound_is_local_only_and_refuses(self):
        check = sessions.check_binding()
        self.assertFalse(check.ready)
        self.assertIn("尚未授权", check.message)
        self.assertEqual(self.calls, [])

    def test_bind_adapter_surface_not_browser_surface(self):
        result = sessions.bind_active()
        self.assertTrue(result.ready)
        commands = [body for _, body in self.calls if body]
        self.assertEqual([b["action"] for b in commands], ["bind"])
        for body in commands:
            self.assertEqual(body["surface"], "adapter")
            self.assertEqual(body["session"], "site:1688")
            self.assertEqual(body["contextId"], "test-profile")
        saved = self.path.read_text(encoding="utf-8")
        self.assertNotIn("https://", saved)
        self.assertNotIn("not persisted", saved)
        self.assertNotIn("cookie", saved.lower())

    def test_rejects_wrong_host_without_navigation(self):
        self.persist()
        self.url = "https://jd.com/"
        with self.assertRaises(sessions.BindingError):
            sessions.bind_active()
        # Failed bind must not wipe the already-authorized Chrome directory.
        kept = sessions.load_binding()
        self.assertIsNotNone(kept)
        self.assertEqual(kept.context_id, "test-profile")
        self.assertEqual([body["action"] for _, body in self.calls if body], ["bind"])

    def test_host_suffix_boundary(self):
        for url in ("https://1688.com.evil.test", "https://evil1688.com", "https://1688.com@evil.test", "file://1688.com/x", "https://user:secret@www.1688.com"):
            self.assertFalse(sessions._site_url(url), url)
        self.assertTrue(sessions._site_url("https://detail.1688.com/offer/1.html"))

    def test_bind_login_or_challenge_page_refused(self):
        for url in ("https://account.1688.com/", "https://www.1688.com/member/login", "https://s.1688.com/_____tmd_____/punish"):
            self.url = url
            with self.assertRaises(sessions.BindingError):
                sessions.bind_active()
            self.assertIsNone(sessions.load_binding())

    def test_page_id_drift_on_same_1688_tab_still_ready(self):
        self.persist()
        self.tabs = [{"page": "target-2", "url": self.url}]
        check = sessions.check_binding()
        self.assertTrue(check.ready)
        self.assertEqual(check.binding.page, "target-2")
        self.assertEqual(sessions.load_binding().page, "target-2")
        self.assertTrue(all(body["action"] == "tabs" for _, body in self.calls if body))

    def test_two_1688_tabs_picks_one_without_rebind(self):
        self.persist()
        self.tabs = [{"page": "target-1", "url": self.url},
                     {"page": "target-9", "url": "https://s.1688.com/selloffer/offer_search.htm"}]
        self.assertTrue(sessions.check_binding().ready)
        self.assertTrue(all(body["action"] == "tabs" for _, body in self.calls if body))

    def test_empty_lease_rebinds_focused_1688_tab(self):
        self.persist()
        self.tabs = []
        check = sessions.check_binding()
        self.assertTrue(check.ready)
        actions = [body["action"] for _, body in self.calls if body]
        self.assertEqual(actions, ["tabs", "bind"])

    def test_lease_on_non_1688_does_not_dispatch_and_keeps_profile(self):
        self.persist()
        self.tabs = [{"page": "target-1", "url": "https://jd.com"}]
        self.url = "https://mail.google.com/"
        check = sessions.check_binding()
        self.assertFalse(check.ready)
        self.assertIn("不必重新授权", check.message)
        self.assertEqual(sessions.load_binding().context_id, "test-profile")

    def test_disconnected_profile_not_silently_replaced(self):
        self.persist()
        self.status = {**STATUS, "profiles": [{**PROFILE, "contextId": "other-profile"}]}
        self.assertFalse(sessions.check_binding().ready)
        self.assertFalse(any(body for _, body in self.calls))

    def test_multiple_profiles_require_choice(self):
        self.status = {**STATUS, "profiles": [PROFILE, {**PROFILE, "contextId": "other"}]}
        with self.assertRaises(sessions.BindingError):
            sessions.bind_active()
        self.assertTrue(sessions.bind_active(context_id="test-profile").ready)

    def test_version_change_fails_closed(self):
        self.status = {**STATUS, "daemonVersion": "2.0.0"}
        with self.assertRaises(sessions.BindingError):
            sessions.bind_active()
        self.status = {**STATUS, "profiles": [{**PROFILE, "extensionVersion": "9.0.0"}]}
        with self.assertRaises(sessions.BindingError):
            sessions.bind_active()
        self.assertFalse(any(body for _, body in self.calls))

    def test_corrupt_binding_fails_closed(self):
        self.path.write_text('{invalid', encoding='utf-8')
        self.assertFalse(sessions.check_binding().ready)
        self.assertEqual(self.calls, [])

    def test_forget_is_local_only(self):
        self.persist()
        sessions.forget_binding()
        self.assertIsNone(sessions.load_binding())
        self.assertEqual(self.calls, [])

    def test_other_sites_cannot_bind(self):
        with self.assertRaises(sessions.BindingError):
            sessions.bind_active('jd')
        self.assertEqual(self.calls, [])

    def test_bind_requires_explicit_confirmation(self):
        with redirect_stdout(io.StringIO()):
            code = main(['session', 'bind'])
        self.assertEqual(code, 2)
        self.assertEqual(self.calls, [])


class TestQueryGates(unittest.TestCase):
    """这些用例验证的是「旧 OpenCLI 链路」的参数拼装与前置闸门。

    1688/慢慢买/购物党的搜索现在默认由桌面核心执行（desktop/core.cjs），
    所以这里用 WFQ_ENGINE=legacy 把路由钉在旧链路上，避免测试去打真实网络。
    """

    def setUp(self):
        # 强制走旧链路：本用例断言的是 opencli 参数，不是桌面核心行为
        self.env_mock = patch.dict(os.environ, {"WFQ_ENGINE": "legacy"}).start()
        self.policy_mock = patch.object(policy, "check", return_value=policy.Decision(True)).start()
        self.binding_mock = patch.object(sessions, "check_binding", return_value=READY).start()
        self.run_mock = patch.object(providers, "run_opencli", return_value=([
            {"offer_id": "1", "title": "保温杯", "price_text": "20元"}
        ], None, 0)).start()
        self.outcome_mock = patch.object(policy, "record_outcome").start()
        self.addCleanup(patch.stopall)

    def test_search_always_persistent_and_profile_pinned(self):
        result = providers.search('1688', '保温杯', 2)
        self.assertEqual(result.status, TaskStatus.OK)
        args = self.run_mock.call_args.args[0]
        # --profile is a root-level option: it must precede the site subcommand.
        self.assertEqual(args[0], '--profile')
        self.assertEqual(args[1], 'test-profile')
        self.assertEqual(args[2], '1688')
        self.assertLess(args.index('--profile'), args.index('1688'))
        # Adapter options belong to the subcommand.
        self.assertEqual(args[args.index('--site-session') + 1], 'persistent')
        self.assertGreater(args.index('--site-session'), args.index('1688'))
        self.binding_mock.assert_called_once_with('1688')
        self.assertEqual(self.policy_mock.call_args_list[-1].kwargs, {'record': True})

    def test_global_flags_precede_subcommand_for_detail_and_taobao(self):
        providers.detail('1688', '1')
        args = self.run_mock.call_args.args[0]
        self.assertEqual(args[:2], ['--profile', 'test-profile'])
        self.assertEqual(args[2:4], ['1688', 'item'])
        self.run_mock.reset_mock()
        providers.search('taobao', '保温杯')
        self.assertNotIn('--profile', self.run_mock.call_args.args[0])

    def test_detail_uses_same_binding(self):
        providers.detail('1688', '1')
        args = self.run_mock.call_args.args[0]
        self.assertEqual(args[2:4], ['1688', 'item'])
        self.assertIn('persistent', args)
        self.binding_mock.assert_called_once_with('1688')

    def test_missing_binding_never_dispatches_search_or_detail(self):
        self.binding_mock.return_value = sessions.BindingCheck(False, 'bind required')
        for operation in (lambda: providers.search('1688', '保温杯'), lambda: providers.detail('1688', '1')):
            self.assertEqual(operation().status, TaskStatus.NEEDS_VERIFICATION)
        self.run_mock.assert_not_called()
        self.assertTrue(all(call.kwargs['record'] is False for call in self.policy_mock.call_args_list))

    def test_blocked_jd_detail_and_search_never_dispatch(self):
        self.policy_mock.return_value = policy.Decision(False, 'blocked')
        self.assertEqual(providers.search('jd', '保温杯').status, TaskStatus.PERMISSION_DENIED)
        self.assertEqual(providers.detail('jd', '1').status, TaskStatus.PERMISSION_DENIED)
        self.run_mock.assert_not_called()
        self.binding_mock.assert_not_called()

    def test_rate_limited_detail_never_dispatches(self):
        self.policy_mock.return_value = policy.Decision(False, 'interval')
        self.assertEqual(providers.detail('taobao', '1').status, TaskStatus.PERMISSION_DENIED)
        self.run_mock.assert_not_called()

    def test_taobao_unchanged_no_1688_binding_required(self):
        providers.search('taobao', '保温杯')
        self.binding_mock.assert_not_called()
        args = self.run_mock.call_args.args[0]
        self.assertNotIn('--site-session', args)
        self.assertNotIn('--profile', args)

    def test_source_cli_propagates_failure_exit_code(self):
        self.binding_mock.return_value = sessions.BindingCheck(False, 'bind required')
        with redirect_stdout(io.StringIO()):
            self.assertEqual(main(['source', 'search', '--keyword', '保温杯']), 2)
        self.run_mock.assert_not_called()


class TestOpenCliErrors(unittest.TestCase):
    def test_json_error_is_not_a_success_payload(self):
        with patch.object(providers, 'execute', return_value=(json.dumps({'ok': False, 'error': {'code': 'AUTH_REQUIRED'}}), '', 1)):
            payload, error, code = providers.run_opencli(['test'])
            self.assertIsNone(payload)
            self.assertIn('AUTH_REQUIRED', error)
            self.assertEqual(code, 1)

    def test_captcha_is_not_misreported_as_login(self):
        self.assertEqual(providers._classify_error('AUTH_REQUIRED: 请登录并完成滑动验证'), TaskStatus.NEEDS_VERIFICATION)


if __name__ == '__main__':
    unittest.main()
