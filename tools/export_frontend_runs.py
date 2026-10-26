"""Sync the durable run history to the frontend.

`output/runs/` is the record of truth. The page needs a copy it can list and open,
so this tool rebuilds `frontend/public/runs/` and the "latest" slot from that folder.

Read-only over `output/`: it makes no platform requests and never deletes a run,
except that it removes frontend copies whose source run no longer exists (a test
run or a purged run must not linger in the page's list).
"""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from wangfengqi.reports import UI_SCHEMA, frontend_paths  # noqa: E402

SOURCE = ROOT / "output" / "runs"


def _entry(payload: dict, filename: str) -> dict:
    return {
        "id": payload.get("id"), "kind": payload.get("kind"),
        "keyword": payload.get("keyword"), "collected_at": payload.get("collected_at"),
        "quoted": payload.get("quoted"), "match_counts": payload.get("match_counts"),
        "headline": payload.get("headline"),
        "data_kind": payload.get("data_kind") or "scraped",
        "cards": len(payload.get("cards") or []), "file": filename,
    }


def sync() -> dict:
    runs_dir, latest_path = frontend_paths()
    runs_dir.mkdir(parents=True, exist_ok=True)
    runs: list[tuple[str, dict]] = []
    if SOURCE.exists():
        for path in SOURCE.glob("*.json"):
            if path.name in ("index.json", "latest.json"):
                continue
            try:
                payload = json.loads(path.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                print(f"跳过无法读取的运行：{path.name}（{exc}）")
                continue
            if not isinstance(payload, dict) or payload.get("schema") != UI_SCHEMA:
                print(f"跳过不符合 {UI_SCHEMA} 的文件：{path.name}")
                continue
            runs.append((path.name, payload))
    # Newest first, and a stable tiebreaker so repeated runs produce the same order.
    runs.sort(key=lambda item: (item[1].get("collected_at") or "", item[0]), reverse=True)

    keep = {name for name, _ in runs}
    removed = []
    for existing in runs_dir.glob("*.json"):
        if existing.name != "index.json" and existing.name not in keep:
            existing.unlink()
            removed.append(existing.name)

    for filename, payload in runs:
        (runs_dir / filename).write_text(json.dumps(payload, ensure_ascii=False, indent=2),
                                         encoding="utf-8")
    index = [_entry(payload, filename) for filename, payload in runs][:30]
    (runs_dir / "index.json").write_text(json.dumps(index, ensure_ascii=False, indent=2),
                                         encoding="utf-8")
    if runs:
        latest_path.parent.mkdir(parents=True, exist_ok=True)
        latest_path.write_text(json.dumps(runs[0][1], ensure_ascii=False, indent=2),
                               encoding="utf-8")
    return {"runs": len(runs), "removed": removed,
            "latest": runs[0][1].get("id") if runs else None,
            "index": runs_dir / "index.json", "latest_path": latest_path}


def _setup_stdio() -> None:
    """Keep Chinese output readable when run through npm on Windows."""
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


if __name__ == "__main__":
    _setup_stdio()
    result = sync()
    print(f"同步运行历史：{result['runs']} 条 → {result['index']}")
    if result["latest"]:
        print(f"最新一次（页面默认打开）：{result['latest']}")
    else:
        print("还没有任何运行记录。先跑 opportunity scan 或 dataset analyze --publish。")
    for name in result["removed"]:
        print(f"已移除前端残留副本：{name}")
    print("没有访问任何平台；只读取 output/runs。")
