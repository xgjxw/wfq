"""Extract comparable fields from saved 1688 item details."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SRC = ROOT / "output" / "source"

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

KEYS = [
    "offer_id", "title", "price_text", "price_tiers", "moq_text", "moq_value",
    "seller_name", "origin_place", "delivery_days_text", "visible_attributes",
    "seller", "logistics", "services", "sales_text", "item_url",
]

for path in sorted(SRC.glob("1688-*.json")):
    if path.stat().st_size == 0:
        continue
    data = json.loads(path.read_text(encoding="utf-8"))
    item = data[0] if isinstance(data, list) and data else data
    print("=" * 70)
    for key in KEYS:
        if key in item:
            value = item[key]
            if key == "visible_attributes" and isinstance(value, list):
                print(f"{key}:")
                for attr in value:
                    print(f"   - {attr.get('key')}: {attr.get('value')}")
            else:
                print(f"{key}: {json.dumps(value, ensure_ascii=False)}")
    extra = sorted(set(item.keys()) - set(KEYS))
    print(f"__other_fields__: {extra}")
