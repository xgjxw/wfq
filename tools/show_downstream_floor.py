"""Show cheapest downstream listings and brand-flag them, to find the white-label floor."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOWN = ROOT / "output" / "downstream"

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

BRANDS = ["海澜之家", "三枪", "红豆", "蕉内", "全棉时代", "都市丽人", "婷美",
          "七匹狼", "恒源祥", "南极人", "浪莎", "猫人", "宜而爽", "优衣库",
          "俞兆林", "北极绒", "雅鹿", "罗蒙", "花花公子", "CANOTWAIT"]

groups: dict[str, list[dict]] = {}
for path in sorted(DOWN.glob("taobao-*.json")):
    group = path.stem.replace("taobao-", "").rsplit("-", 1)[0]
    data = json.loads(path.read_text(encoding="utf-8"))
    groups.setdefault(group, []).extend(data)

for group, rows in groups.items():
    print("=" * 72)
    print(f"[{group}]  共 {len(rows)} 条")
    rows.sort(key=lambda r: float(r.get("price") or 0) if str(r.get("price", "")).replace(".", "").isdigit() else 0)
    for row in rows:
        title = str(row.get("title") or "")
        brand = next((b for b in BRANDS if b in title), None)
        tag = f"[品牌:{brand}]" if brand else "[白牌/无品牌]"
        print(f"  ¥{row.get('price')}  销量={row.get('sales')}  {tag}  {title[:38]}")
