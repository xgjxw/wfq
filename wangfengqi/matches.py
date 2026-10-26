"""Human same-product confirmation store.

docs/02 section 4 defines matches.csv (source_id, listing_id, status, reason,
confirmed_at) and docs/01 section 6/`docs/04` require that `confirmed` is only
ever human-set. Title or image similarity must never produce it.

The store is a local JSON file, one record per source/target pair. It is applied
over rule-based grading at card build time, so a human rejection is not
overwritten by the next automated run (docs/04 section 3).
"""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone
from pathlib import Path

TZ = timezone(timedelta(hours=8))
ROOT = Path(__file__).resolve().parents[1]
STORE_PATH = ROOT / "data" / "matches.json"
MATCHES_CSV_PATH = ROOT / "data" / "matches.csv"
STATUSES = ("confirmed", "rejected", "pending")


class MatchError(ValueError):
    """Raised for an invalid human confirmation request."""


def now() -> datetime:
    return datetime.now(TZ)


def pair_key(source_platform: str, source_item_id: str,
             target_platform: str, target_item_id: str) -> str:
    return "|".join(str(part).strip() for part in
                    (source_platform, source_item_id, target_platform, target_item_id))


def load(path: Path | None = None) -> dict:
    """Read the store. A corrupt file is reported, never silently discarded."""
    path = path or STORE_PATH
    if not path.exists():
        return {}
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise MatchError(f"人工确认记录无法读取：{path}（{exc}）。未自动覆盖，请先备份或修复。")
    if not isinstance(data, dict):
        raise MatchError(f"人工确认记录格式不是对象：{path}")
    return {str(key): value for key, value in data.items() if isinstance(value, dict)}


def save(store: dict, path: Path | None = None) -> Path:
    path = path or STORE_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(store, ensure_ascii=False, indent=2), encoding="utf-8")
    return path


def set_match(source_platform: str, source_item_id: str, target_platform: str,
              target_item_id: str, status: str, reason: str = "",
              path: Path | None = None) -> dict:
    """Record one human decision. Mutates and persists the store."""
    if status not in STATUSES:
        raise MatchError(f"status 必须是 {'/'.join(STATUSES)}，收到 {status!r}")
    for name, value in (("source_item_id", source_item_id), ("target_item_id", target_item_id),
                        ("source_platform", source_platform), ("target_platform", target_platform)):
        if not str(value or "").strip():
            raise MatchError(f"{name} 不能为空")
    store = load(path)
    record = {
        "source_platform": source_platform, "source_item_id": str(source_item_id),
        "target_platform": target_platform, "target_item_id": str(target_item_id),
        "status": status, "reason": reason.strip(), "confirmed_at": now().isoformat(),
    }
    store[pair_key(source_platform, source_item_id, target_platform, target_item_id)] = record
    save(store, path)
    try:
        sync_csv(store)
    except Exception:
        pass
    return record


def sync_csv(store: dict, csv_path: Path | None = None) -> Path:
    """Sync all matches in the store to matches.csv as the single exchange format (R7)."""
    import csv

    path = csv_path or MATCHES_CSV_PATH
    path.parent.mkdir(parents=True, exist_ok=True)
    fieldnames = ["source_platform", "source_item_id", "target_platform", "target_item_id", "status", "reason", "confirmed_at"]
    rows = list(store.values())
    rows.sort(key=lambda r: str(r.get("confirmed_at") or ""), reverse=True)
    with path.open("w", encoding="utf-8-sig", newline="") as handle:
        writer = csv.DictWriter(handle, fieldnames=fieldnames)
        writer.writeheader()
        for r in rows:
            writer.writerow({
                "source_platform": r.get("source_platform") or "1688",
                "source_item_id": str(r.get("source_item_id") or ""),
                "target_platform": r.get("target_platform") or "",
                "target_item_id": str(r.get("target_item_id") or ""),
                "status": r.get("status") or "",
                "reason": r.get("reason") or "",
                "confirmed_at": r.get("confirmed_at") or "",
            })
    return path


def forget(source_platform: str, source_item_id: str, target_platform: str,
           target_item_id: str, path: Path | None = None) -> bool:
    store = load(path)
    removed = store.pop(pair_key(source_platform, source_item_id, target_platform,
                                 target_item_id), None)
    if removed is None:
        return False
    save(store, path)
    return True


def lookup(store: dict | None, source_platform: str, source_item_id: str,
           target_platform: str, target_item_id: str) -> dict | None:
    """Exact pair first, then a wildcard-source record imported from matches.csv."""
    if not store:
        return None
    exact = store.get(pair_key(source_platform, source_item_id, target_platform, target_item_id))
    if exact:
        return exact
    return store.get(pair_key("*", source_item_id, target_platform, target_item_id))


def for_source(store: dict, source_item_id: str) -> list[dict]:
    return [record for record in store.values()
            if str(record.get("source_item_id")) == str(source_item_id)]


def import_csv(path: Path, store_path: Path | None = None) -> tuple[int, int]:
    """Bulk-load matches.csv (docs/02 section 4 & R7).

    Supports both original schema (source_id, listing_platform, listing_id)
    and standard schema (source_platform, source_item_id, target_platform, target_item_id).
    """
    import csv

    if not path.exists():
        raise MatchError(f"matches 文件不存在：{path}")
    store = load(store_path)
    imported = skipped = 0
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        fields = set(reader.fieldnames or [])
        has_v1 = {"source_id", "listing_platform", "listing_id", "status"}.issubset(fields)
        has_v2 = {"source_item_id", "target_platform", "target_item_id", "status"}.issubset(fields)
        if not has_v1 and not has_v2:
            raise MatchError(f"{path.name} 缺少必要列（需要 source_item_id, target_platform, target_item_id, status 或兼容别名）")
        for number, row in enumerate(reader, start=2):
            source_p = (row.get("source_platform") or "1688").strip()
            source_id = (row.get("source_item_id") or row.get("source_id") or "").strip()
            target_p = (row.get("target_platform") or row.get("listing_platform") or "").strip()
            target_id = (row.get("target_item_id") or row.get("listing_id") or row.get("target_id") or "").strip()
            status = (row.get("status") or "").strip().lower()
            if not source_id or not target_id or not target_p or status not in STATUSES:
                skipped += 1
                continue
            key = pair_key(source_p, source_id, target_p, target_id)
            record = {
                "source_platform": source_p, "source_item_id": source_id,
                "target_platform": target_p, "target_item_id": target_id,
                "status": status, "reason": (row.get("reason") or "").strip(),
                "confirmed_at": (row.get("confirmed_at") or now().isoformat()).strip(),
            }
            store[key] = record
            if source_p != "*":
                store[pair_key("*", source_id, target_p, target_id)] = record
            imported += 1
    save(store, store_path)
    try:
        sync_csv(store)
    except Exception:
        pass
    return imported, skipped


def apply_verdict(verdict, override: dict | None):
    """Overlay a human decision on a rule-based verdict.

    A rejection always wins over `comparable`/`pending`. A confirmation sets
    `confirmed`, which is otherwise unreachable by rules (docs/01 section 6).
    """
    from wangfengqi.matching import MatchVerdict
    from wangfengqi.status import MatchStatus

    if not override:
        return verdict
    status = MatchStatus(str(override.get("status")))
    label = {"confirmed": "人工确认", "rejected": "人工排除", "pending": "人工标记待核"}[status.value]
    note = f"{label}：{override.get('reason') or '未填写理由'}"
    reasons, conflicts, unknown = list(verdict.reasons), list(verdict.conflicts), list(verdict.unknown)
    if status == MatchStatus.CONFIRMED:
        reasons.append(note)
    elif status == MatchStatus.REJECTED:
        conflicts.append(note)
    else:
        unknown.append(note)
    return MatchVerdict(status, reasons, conflicts, unknown)
