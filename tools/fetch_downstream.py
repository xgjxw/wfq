"""Fetch downstream Taobao comparable listings for the selected candidates."""
from __future__ import annotations

import json
import subprocess
import sys
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
OUT = ROOT / "output" / "downstream"
OUT.mkdir(parents=True, exist_ok=True)

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

QUERIES = {
    "male-set": "男士纯棉保暖内衣套装秋衣秋裤",
    "female-set": "女士纯棉秋衣秋裤保暖套装",
    "female-heat": "女士发热保暖内衣套装秋衣秋裤",
}


def run(query: str, sort: str) -> list | None:
    completed = subprocess.run(
        ["opencli", "taobao", "search", query, "--limit", "10",
         "--sort", sort, "-f", "json", "--window", "foreground",
         "--keep-tab", "true"],
        capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=180, shell=True,
    )
    text = (completed.stdout or "").strip()
    if not text.startswith("["):
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def main() -> int:
    summary = {}
    for key, query in QUERIES.items():
        for sort in ("default", "sale"):
            target = OUT / f"taobao-{key}-{sort}.json"
            if target.exists() and target.stat().st_size > 0:
                print(f"skip {target.name}")
                continue
            payload = None
            for attempt in range(1, 4):
                print(f"fetch {key}/{sort} attempt {attempt}")
                payload = run(query, sort)
                if payload:
                    break
                time.sleep(10)
            if not payload:
                print(f"FAILED {key}/{sort}")
                continue
            target.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"saved {target.name} count={len(payload)}")
            time.sleep(6)
        summary[key] = query
    (OUT / "queries.json").write_text(
        json.dumps(QUERIES, ensure_ascii=False, indent=2), encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
