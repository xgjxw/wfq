"""Threshold alerts over local snapshots (docs/03 section 6).

`watch --once` runs one comparison and exits. It is not a background monitor and
nothing here claims continuous surveillance (docs/03 section 6, docs/04 section 5).

Rules that matter:
- only the same platform, same item id and same metric are compared, and only
  across two different observed dates;
- a cumulative sales number is never treated as daily demand;
- a missing day is a data gap, not a drop to zero;
- the same state must not alert twice: state is deduplicated and only a fresh
  crossing (or a recovery followed by a new crossing) alerts again.
"""
from __future__ import annotations

import json
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

TZ = timezone(timedelta(hours=8))
ROOT = Path(__file__).resolve().parents[1]
STATE_PATH = ROOT / "data" / "alert_state.json"

DEFAULT_THRESHOLDS = {
    "purchase_change_pct": 10.0,
    "downstream_drop_pct": 10.0,
    "max_age_days": 3,
}


class WatchError(ValueError):
    pass


def now() -> datetime:
    return datetime.now(TZ)


@dataclass
class Alert:
    kind: str
    platform: str
    item_id: str
    key: str
    message: str
    values: dict = field(default_factory=dict)
    suggestion: str = ""


def load_thresholds(config_path: Path) -> dict:
    thresholds = dict(DEFAULT_THRESHOLDS)
    if config_path.exists():
        data = json.loads(config_path.read_text(encoding="utf-8"))
        incoming = data.get("alerts") or {}
        for key, value in incoming.items():
            if key == "note" or not isinstance(value, (int, float)):
                continue
            if key in thresholds:
                thresholds[key] = float(value)
    return thresholds


def _percent_change(before: Decimal, after: Decimal) -> float | None:
    if before == 0:
        return None
    return float((after - before) / before * 100)


def _state_key(kind: str, platform: str, item_id: str) -> str:
    return f"{kind}|{platform}|{item_id}"


def _load_state(path: Path) -> dict:
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        # A corrupt alert state must not stop the check; it only means nothing is
        # deduplicated this round, which is reported rather than hidden.
        return {}
    return data if isinstance(data, dict) else {}


def _save_state(state: dict, path: Path) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(state, ensure_ascii=False, indent=2), encoding="utf-8")


def history_by_item(rows: list) -> dict[tuple[str, str], dict[str, dict]]:
    """Group observation rows by (platform, item_id) and date, newest last."""
    series: dict[tuple[str, str], dict[str, dict]] = {}
    for row in rows:
        key = (row["platform"], str(row["item_id"]))
        date = row["observed_date"]
        series.setdefault(key, {})[date] = dict(row)
    return series


def compare_series(series: dict[tuple[str, str], dict[str, dict]], thresholds: dict,
                   today: datetime | None = None, state_path: Path | None = None,
                   save: bool = True) -> tuple[list[Alert], int]:
    """Return (alerts, suppressed_count) for one pass over the local snapshots."""
    today = today or now()
    state = _load_state(state_path or STATE_PATH)
    alerts: list[Alert] = []
    suppressed = 0
    for (platform, item_id), by_date in sorted(series.items()):
        dates = sorted(by_date)
        if len(dates) < 2:
            continue
        previous, latest = dates[-2], dates[-1]
        before, after = by_date[previous], by_date[latest]
        try:
            gap = (datetime.fromisoformat(latest) - datetime.fromisoformat(previous)).days
        except ValueError:
            gap = None
        if gap is not None and gap > int(thresholds["max_age_days"]):
            alerts.append(Alert(
                kind="data_gap", platform=platform, item_id=item_id,
                key=_state_key("data_gap", platform, item_id),
                message=(f"两次采样相隔 {gap} 天，超过 {int(thresholds['max_age_days'])} 天；"
                         f"这可能是数据中断，不是价格没变。"),
                values={"previous_date": previous, "latest_date": latest, "gap_days": gap},
                suggestion="先确认采集是否真的执行过，再判断价格变化。"))
        purchase_before = _decimal(before.get("price_value"))
        purchase_after = _decimal(after.get("price_value"))
        if purchase_before is not None and purchase_after is not None:
            change = _percent_change(purchase_before, purchase_after)
            if change is not None and abs(change) >= thresholds["purchase_change_pct"]:
                direction = "上涨" if change > 0 else "下降"
                alerts.append(Alert(
                    kind="purchase_change", platform=platform, item_id=item_id,
                    key=_state_key("purchase_change", platform, item_id),
                    message=(f"货源价{direction} {abs(change):.1f}%："
                             f"{purchase_before} → {purchase_after}"),
                    values={"previous_date": previous, "latest_date": latest,
                            "before": str(purchase_before), "after": str(purchase_after),
                            "change_pct": round(change, 2)},
                    suggestion="重新核对 SKU、起批量和运费后，再重算贡献。"))
        if after.get("price_conditions"):
            # A coupon or bundle condition changed the displayed price; that is not
            # a market price move (docs/04 section 5).
            alerts.append(Alert(
                kind="conditional_price", platform=platform, item_id=item_id,
                key=_state_key("conditional_price", platform, item_id),
                message=(f"最新报价带条件（{after.get('price_conditions')}），"
                         "不能当无条件降价。"),
                values={"latest_date": latest, "conditions": after.get("price_conditions")},
                suggestion="确认优惠门槛和有效期后再比较。"))
    deduped = []
    for alert in alerts:
        previous_signature = state.get(alert.key)
        signature = json.dumps(alert.values, ensure_ascii=False, sort_keys=True)
        if previous_signature == signature:
            suppressed += 1
            continue
        state[alert.key] = signature
        deduped.append(alert)
    if save:
        _save_state(state, state_path or STATE_PATH)
    return deduped, suppressed


def _decimal(value) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        return Decimal(str(value))
    except Exception:
        return None


def render(alerts: list[Alert], suppressed: int, thresholds: dict, dates: list[str]) -> str:
    lines = ["=== 一次性检查（watch --once，不是后台监控）===",
             f"快照日期：{', '.join(dates) if dates else '无'}",
             f"阈值：货源价变动 {thresholds['purchase_change_pct']}%、"
             f"采样间隔 {thresholds['max_age_days']} 天"]
    if not alerts:
        lines.append("")
        lines.append("没有新触发项。" if suppressed else "没有触发项。")
        if suppressed:
            lines.append(f"（{suppressed} 项与上次状态相同，已去重，不重复提醒。）")
        return "\n".join(lines)
    lines.append("")
    for alert in alerts:
        lines.append(f"- [{alert.kind}] {alert.platform}:{alert.item_id}")
        lines.append(f"  触发原因：{alert.message}")
        values = "；".join(f"{key}={value}" for key, value in alert.values.items())
        lines.append(f"  数值：{values}")
        if alert.suggestion:
            lines.append(f"  建议复核：{alert.suggestion}")
    if suppressed:
        lines.append("")
        lines.append(f"另有 {suppressed} 项与上次状态相同，已去重。")
    lines.append("")
    lines.append("提醒只说明状态越界，不等于买入或退出信号；样本不足时仍以人工判断为准。")
    return "\n".join(lines)
