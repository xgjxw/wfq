"""Automation policy and rate limiting.

Platforms get an automation mode. A blocked platform is never contacted by the
tool, including retries, so a real account is not exposed to automated access
that could trigger risk control.

Empty results are treated as a possible risk-control signal: the caller must
not auto-retry them.
"""
from __future__ import annotations

import json
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path

TZ = timezone(timedelta(hours=8))

ROOT = Path(__file__).resolve().parents[1]
STATE_PATH = ROOT / "data" / "automation_state.json"

AUTOMATION_ALLOWED = "allowed"
AUTOMATION_BLOCKED = "blocked"
AUTOMATION_MANUAL_ONLY = "manual_only"

DEFAULT_POLICY: dict = {
    "platforms": {
        "jd": {
            "automation": AUTOMATION_BLOCKED,
            "reason": ("2026-10-16 实测：通过 CDP 自动化驱动已登录会话后，京东返回空结果并触发安全验证，"
                       "账号会话失效。不再直接自动化京东，改用公开查价站间接取价。"),
            "price_via": ["smzdm"],
        },
        "taobao": {"automation": AUTOMATION_ALLOWED, "min_interval_seconds": 20},
        "pdd": {
            "automation": AUTOMATION_MANUAL_ONLY,
            "reason": "拼多多风控严格，已从多源接入计划中剔除；如需数据请用离线 CSV 导入。",
        },
        "1688": {"automation": AUTOMATION_ALLOWED, "min_interval_seconds": 15},
        "smzdm": {"automation": AUTOMATION_ALLOWED, "min_interval_seconds": 10},
        "gwdang": {"automation": AUTOMATION_ALLOWED, "min_interval_seconds": 20},
    },
    "default_min_interval_seconds": 20,
}


@dataclass
class Decision:
    allowed: bool
    reason: str | None = None
    wait_seconds: int = 0
    price_via: list[str] | None = None


def load_policy() -> dict:
    policy = json.loads(json.dumps(DEFAULT_POLICY))
    config_path = ROOT / "config" / "example.json"
    if config_path.exists():
        data = json.loads(config_path.read_text(encoding="utf-8"))
        incoming = data.get("automation_policy") or {}
        for key, value in (incoming.get("platforms") or {}).items():
            merged = dict(policy["platforms"].get(key, {}))
            merged.update(value)
            policy["platforms"][key] = merged
        if "default_min_interval_seconds" in incoming:
            policy["default_min_interval_seconds"] = incoming["default_min_interval_seconds"]
    return policy


def _read_state() -> dict:
    if not STATE_PATH.exists():
        return {}
    try:
        return json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except json.JSONDecodeError:
        return {}


def _write_state(state: dict) -> None:
    STATE_PATH.parent.mkdir(parents=True, exist_ok=True)
    STATE_PATH.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def mode(platform: str) -> str:
    """Automation mode without applying rate limits."""
    entry = load_policy()["platforms"].get(platform, {})
    return entry.get("automation", AUTOMATION_ALLOWED)


def min_interval_seconds(platform: str) -> int:
    policy = load_policy()
    entry = policy["platforms"].get(platform, {})
    return int(entry.get("min_interval_seconds",
                         policy.get("default_min_interval_seconds", 20)))


def check(platform: str, now: datetime | None = None,
          record: bool = False) -> Decision:
    """Return whether this platform may be contacted right now."""
    now = now or datetime.now(TZ)
    policy = load_policy()
    entry = policy["platforms"].get(platform, {})
    mode = entry.get("automation", AUTOMATION_ALLOWED)

    if mode == AUTOMATION_BLOCKED:
        return Decision(
            allowed=False,
            reason=(f"{platform} 已按策略禁止自动化访问。{entry.get('reason', '')}").strip(),
            price_via=list(entry.get("price_via") or []),
        )
    if mode == AUTOMATION_MANUAL_ONLY:
        return Decision(
            allowed=False,
            reason=(f"{platform} 仅允许人工访问：{entry.get('reason', '')}").strip(),
            price_via=list(entry.get("price_via") or []),
        )

    interval = int(entry.get("min_interval_seconds",
                             policy.get("default_min_interval_seconds", 20)))
    state = _read_state()
    last = state.get(platform, {}).get("last_call_at")
    if last:
        try:
            last_dt = datetime.fromisoformat(last)
        except ValueError:
            last_dt = None
        if last_dt is not None:
            elapsed = (now - last_dt).total_seconds()
            if elapsed < interval:
                return Decision(
                    allowed=False,
                    reason=(f"{platform} 距上次调用仅 {elapsed:.0f} 秒，"
                            f"最小间隔 {interval} 秒。已拒绝而不是等待，避免形成密集请求特征。"),
                    wait_seconds=int(interval - elapsed),
                )

    if record:
        state.setdefault(platform, {})["last_call_at"] = now.isoformat()
        state[platform]["last_outcome"] = "attempted"
        _write_state(state)
    return Decision(allowed=True)


def record_outcome(platform: str, outcome: str) -> None:
    """Store the last outcome so an empty result is visible as a warning sign."""
    state = _read_state()
    state.setdefault(platform, {})["last_call_at"] = datetime.now(TZ).isoformat()
    state[platform]["last_outcome"] = outcome
    _write_state(state)


def blocked_platforms() -> dict[str, str]:
    policy = load_policy()
    return {
        name: entry.get("reason", "")
        for name, entry in policy["platforms"].items()
        if entry.get("automation") in (AUTOMATION_BLOCKED, AUTOMATION_MANUAL_ONLY)
    }


def price_sources_for(platform: str) -> list[str]:
    entry = load_policy()["platforms"].get(platform, {})
    return list(entry.get("price_via") or [])
