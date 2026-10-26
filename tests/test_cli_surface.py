"""CLI surface guards.

The skill entry (`chajia.py`) is a thin forwarder with an explicit allow-list. If a
new subcommand is added to the CLI without updating that list, the skill silently
cannot reach it, so the list is checked against the real parser here.
"""
from __future__ import annotations

import contextlib
import importlib.util
import io
import sys
import unittest
from contextlib import redirect_stdout
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from wangfengqi import cli  # noqa: E402

SKILL_ENTRY = (Path.home() / ".pi" / "agent" / "skills" / "wangfengqi-chajia"
               / "scripts" / "chajia.py")

# Intentionally not exposed through the skill. `hot` still exists in the CLI, but the
# xiaohongshu/douyin content chain was moved out of the plan (docs/11 section 6), so the
# skill must not advertise it. Anything else appearing here is a real omission.
EXCLUDED_FROM_SKILL = {
    "hot": "内容链路已移出计划（docs/11 第 6 节）",
}


def load_skill_entry():
    spec = importlib.util.spec_from_file_location("chajia_entry", SKILL_ENTRY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def cli_subcommands() -> set[str]:
    """Discover the parser's top-level subcommands without running a command."""
    parser_actions = []
    original = cli.argparse.ArgumentParser.parse_args

    def spy(self, *args, **kwargs):
        parser_actions.append(self)
        raise SystemExit(0)

    cli.argparse.ArgumentParser.parse_args = spy
    try:
        with redirect_stdout(io.StringIO()):
            cli.main([])
    except SystemExit:
        pass
    finally:
        cli.argparse.ArgumentParser.parse_args = original
    names: set[str] = set()
    for parser in parser_actions:
        for action in parser._actions:
            if isinstance(action, cli.argparse._SubParsersAction):
                names.update(action.choices)
    return names


class TestSkillEntryCoversCli(unittest.TestCase):
    @unittest.skipUnless(SKILL_ENTRY.exists(), "skill entry not installed")
    def test_every_cli_subcommand_is_reachable_from_the_skill(self):
        module = load_skill_entry()
        reachable = set()
        for command in module.COMMANDS.values():
            reachable.add(command[0])
        missing = cli_subcommands() - reachable - set(EXCLUDED_FROM_SKILL)
        self.assertEqual(missing, set(),
                         f"skill 入口缺少这些子命令：{sorted(missing)}")

    def test_documented_exclusions_are_real_subcommands(self):
        # Keeps the exclusion list from rotting into a place to hide mistakes.
        stale = set(EXCLUDED_FROM_SKILL) - cli_subcommands()
        self.assertEqual(stale, set(), f"排除项已不存在：{sorted(stale)}")

    @unittest.skipUnless(SKILL_ENTRY.exists(), "skill entry not installed")
    def test_forwarded_commands_exist_in_the_cli(self):
        module = load_skill_entry()
        known = cli_subcommands()
        for name, command in module.COMMANDS.items():
            self.assertIn(command[0], known, f"{name} 指向不存在的子命令 {command[0]}")

    @unittest.skipUnless(SKILL_ENTRY.exists(), "skill entry not installed")
    def test_skill_entry_never_calls_a_platform_directly(self):
        text = SKILL_ENTRY.read_text(encoding="utf-8")
        for forbidden in ("opencli", "requests", "urllib", "http"):
            self.assertNotIn(forbidden, text.lower())


class TestCliHelp(unittest.TestCase):
    def test_help_exits_zero_and_lists_offline_commands(self):
        buffer = io.StringIO()
        with redirect_stdout(buffer):
            with self.assertRaises(SystemExit) as ctx:
                cli.main(["--help"])
        self.assertEqual(ctx.exception.code, 0)
        text = buffer.getvalue()
        for command in ("dataset", "demo", "match", "watch", "opportunity", "pack"):
            self.assertIn(command, text)

    def test_unknown_command_fails(self):
        buffer = io.StringIO()
        with redirect_stdout(buffer), contextlib.redirect_stderr(io.StringIO()):
            with self.assertRaises(SystemExit) as ctx:
                cli.main(["definitely-not-a-command"])
        self.assertNotEqual(ctx.exception.code, 0)


if __name__ == "__main__":
    unittest.main()
