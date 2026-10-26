"""Fetch 1688 item details for selected offers, one at a time, with retry."""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

for _stream in (sys.stdout, sys.stderr):
    try:
        _stream.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output" / "source"
OUT.mkdir(parents=True, exist_ok=True)

OFFERS = {
    "950173756011": "男士套装 搜索页¥21.5",
    "749042040141": "女士套装 搜索页¥32",
    "744252690004": "女款套装 搜索页¥12.48",
}


def run(offer_id: str) -> dict | None:
    completed = subprocess.run(
        ["opencli", "1688", "item", offer_id, "-f", "json",
         "--window", "foreground", "--keep-tab", "true"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=150, shell=True,
    )
    text = (completed.stdout or "").strip()
    if not text.startswith("["):
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def main() -> int:
    for offer_id, note in OFFERS.items():
        target = OUT / f"1688-{offer_id}.json"
        if target.exists() and target.stat().st_size > 0:
            print(f"skip {offer_id}")
            continue
        payload = None
        for attempt in range(1, 4):
            print(f"fetch {offer_id} attempt {attempt}")
            payload = run(offer_id)
            if payload:
                break
            time.sleep(8)
        if not payload:
            print(f"FAILED {offer_id}")
            continue
        target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"saved {target} ({note})")
        time.sleep(5)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
