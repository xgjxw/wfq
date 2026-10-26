"""Export a whitelist of historical product fields for the local frontend.

Read-only SQLite access. No platform requests, cookies, account data or extra_json.
JD direct snapshots are deliberately excluded; public aggregators keep their real
source/mall names, never relabel all their mixed results as JD.
"""
from __future__ import annotations

import json
import sqlite3
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DESTINATION = ROOT / "frontend" / "public" / "snapshots.json"


def export() -> int:
    database = ROOT / "data" / "local.sqlite3"
    items = []
    if database.exists():
        with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute("""
                SELECT platform, item_id, keyword, title_clean, seller_clean,
                       price_raw, price_value, price_high, price_conditions,
                       sales_raw, brand, observed_at
                FROM observations WHERE platform IN ('1688','taobao','manmanbuy','smzdm')
                ORDER BY observed_at DESC, platform, item_id
            """)
            for row in rows:
                items.append({
                    "id": f"{row['platform']}:{row['item_id']}:{row['observed_at']}",
                    "platform": row["platform"], "itemId": row["item_id"],
                    "keyword": row["keyword"] or "", "title": row["title_clean"] or "未命名商品",
                    "seller": row["seller_clean"], "priceRaw": row["price_raw"],
                    "price": row["price_value"], "priceHigh": row["price_high"],
                    "conditions": row["price_conditions"], "salesRaw": row["sales_raw"],
                    "brand": row["brand"], "observedAt": row["observed_at"],
                })
    DESTINATION.parent.mkdir(parents=True, exist_ok=True)
    DESTINATION.write_text(json.dumps({"mode": "historical", "items": items},
                                     ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Exported {len(items)} historical rows; no network requests.")
    return len(items)


if __name__ == "__main__":
    export()
