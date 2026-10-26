"""Summarize downstream Taobao price distribution per query group."""
from __future__ import annotations

import json
import re
import sys
from decimal import Decimal
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOWN = ROOT / "output" / "downstream"

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass


def parse_price(text) -> Decimal | None:
    if text is None:
        return None
    numbers = re.findall(r"\d+(?:\.\d+)?", str(text))
    if not numbers:
        return None
    return Decimal(numbers[0])


def parse_sales(text) -> int:
    if not text:
        return 0
    match = re.search(r"([\d.]+)\s*万", str(text))
    if match:
        return int(float(match.group(1)) * 10000)
    match = re.search(r"(\d+)", str(text).replace(",", ""))
    return int(match.group(1)) if match else 0


groups: dict[str, list[dict]] = {}
for path in sorted(DOWN.glob("taobao-*.json")):
    name = path.stem.replace("taobao-", "")
    group = name.rsplit("-", 1)[0]
    data = json.loads(path.read_text(encoding="utf-8"))
    groups.setdefault(group, []).extend(data if isinstance(data, list) else [])

report = {}
for group, rows in groups.items():
    prices = []
    for row in rows:
        price = parse_price(row.get("price"))
        if price is not None:
            prices.append(price)
        row["_price_value"] = float(price) if price is not None else None
        row["_sales_value"] = parse_sales(row.get("sales"))
    prices.sort()
    if not prices:
        continue
    count = len(prices)
    def q(frac: float) -> float:
        idx = min(count - 1, int(round((count - 1) * frac)))
        return float(prices[idx])
    report[group] = {
        "samples": count,
        "min": float(prices[0]),
        "p25": q(0.25),
        "median": q(0.5),
        "p75": q(0.75),
        "max": float(prices[-1]),
    }
    print("=" * 70)
    print(f"[{group}] 样本 {count}")
    print(f"  价格 最低 {report[group]['min']}  / P25 {report[group]['p25']}  / "
          f"中位 {report[group]['median']}  / P75 {report[group]['p75']}  / 最高 {report[group]['max']}")
    top = sorted(rows, key=lambda r: -r["_sales_value"])[:5]
    for row in top:
        print(f"  - ¥{row['_price_value']}  销量={row.get('sales')}  "
              f"{str(row.get('title'))[:34]}  {row.get('url')}")

(ROOT / "output" / "downstream-summary.json").write_text(
    json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
print()
print("summary:", ROOT / "output" / "downstream-summary.json")
