"""SQLite snapshots. Money stored as decimal strings; one row per item per day."""
from __future__ import annotations

import json
import sqlite3
from contextlib import contextmanager
from datetime import datetime
from decimal import Decimal
from pathlib import Path

from wangfengqi.normalize import CleanItem
from wangfengqi.providers import TaskResult
from wangfengqi.status import TaskStatus
from wangfengqi.matching import extract_specs

SCHEMA = """
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  command TEXT NOT NULL,
  params_json TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  status TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS site_tasks (
  run_id TEXT NOT NULL,
  site TEXT NOT NULL,
  task TEXT NOT NULL,
  params_json TEXT NOT NULL,
  status TEXT NOT NULL,
  count_raw INTEGER,
  item_count INTEGER,
  message TEXT,
  error_code TEXT,
  PRIMARY KEY (run_id, site, task, params_json)
);
CREATE TABLE IF NOT EXISTS observations (
  platform TEXT NOT NULL,
  item_id TEXT NOT NULL,
  observed_date TEXT NOT NULL,
  run_id TEXT NOT NULL,
  keyword TEXT,
  title_raw TEXT,
  title_clean TEXT,
  title_cleaned INTEGER,
  url TEXT,
  seller_raw TEXT,
  seller_clean TEXT,
  seller_cleaned INTEGER,
  price_raw TEXT,
  price_value TEXT,
  price_high TEXT,
  price_conditions TEXT,
  price_status TEXT,
  sales_raw TEXT,
  sales_value TEXT,
  sales_kind TEXT,
  sales_status TEXT,
  brand TEXT,
  brand_status TEXT,
  gender TEXT,
  piece TEXT,
  materials TEXT,
  neck TEXT,
  functions TEXT,
  gram_range TEXT,
  unknown_fields TEXT,
  extra_json TEXT,
  observed_at TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  PRIMARY KEY (platform, item_id, observed_date)
);
CREATE INDEX IF NOT EXISTS idx_obs_date ON observations(observed_date);
CREATE INDEX IF NOT EXISTS idx_obs_platform ON observations(platform);
"""


def _dec(value: Decimal | None) -> str | None:
    return None if value is None else str(value)


def _extra_with_list_price(item) -> dict:
    extra = dict(item.extra or {})
    list_price = getattr(item.price, "list_price", None)
    if list_price is not None:
        extra["price_list"] = str(list_price)
    return extra


@contextmanager
def connect(db_path: Path):
    db_path.parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(db_path))
    conn.row_factory = sqlite3.Row
    try:
        conn.executescript(SCHEMA)
        yield conn
        conn.commit()
    finally:
        conn.close()


def start_run(conn, run_id: str, command: str, params: dict, started_at: str) -> None:
    conn.execute(
        "INSERT OR REPLACE INTO runs(run_id, command, params_json, started_at, status) "
        "VALUES (?,?,?,?,?)",
        (run_id, command, json.dumps(params, ensure_ascii=False), started_at, "running"),
    )


def finish_run(conn, run_id: str, finished_at: str, status: str) -> None:
    conn.execute("UPDATE runs SET finished_at=?, status=? WHERE run_id=?",
                 (finished_at, status, run_id))


def record_tasks(conn, run_id: str, results: list[TaskResult]) -> None:
    for res in results:
        conn.execute(
            "INSERT OR REPLACE INTO site_tasks"
            "(run_id, site, task, params_json, status, count_raw, item_count, message, error_code) "
            "VALUES (?,?,?,?,?,?,?,?,?)",
            (run_id, res.site, res.task,
             json.dumps(res.params, ensure_ascii=False, sort_keys=True),
             res.status.value, res.count_raw, len(res.items), res.message, res.error_code),
        )


def save_items(conn, run_id: str, keyword: str | None, items: list[CleanItem],
               observed_at: datetime) -> int:
    date_key = observed_at.strftime("%Y-%m-%d")
    stamp = observed_at.isoformat()
    written = 0
    for item in items:
        specs = extract_specs(item.title, item.title_raw, item.seller, item.seller_raw)
        conn.execute(
            """
            INSERT INTO observations (
              platform, item_id, observed_date, run_id, keyword,
              title_raw, title_clean, title_cleaned,
              url, seller_raw, seller_clean, seller_cleaned,
              price_raw, price_value, price_high, price_conditions, price_status,
              sales_raw, sales_value, sales_kind, sales_status,
              brand, brand_status, gender, piece, materials, neck, functions,
              gram_range, unknown_fields, extra_json,
              observed_at, first_seen_at, last_seen_at
            ) VALUES (?,?,?,?,?, ?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?,?,?, ?,?,?,?,?,?,?, ?,?,?, ?,?,?)
            ON CONFLICT(platform, item_id, observed_date) DO UPDATE SET
              run_id=excluded.run_id,
              keyword=COALESCE(excluded.keyword, observations.keyword),
              title_raw=excluded.title_raw,
              title_clean=excluded.title_clean,
              title_cleaned=excluded.title_cleaned,
              url=excluded.url,
              seller_raw=excluded.seller_raw,
              seller_clean=excluded.seller_clean,
              seller_cleaned=excluded.seller_cleaned,
              price_raw=excluded.price_raw,
              price_value=excluded.price_value,
              price_high=excluded.price_high,
              price_conditions=excluded.price_conditions,
              price_status=excluded.price_status,
              sales_raw=excluded.sales_raw,
              sales_value=excluded.sales_value,
              sales_kind=excluded.sales_kind,
              sales_status=excluded.sales_status,
              brand=excluded.brand,
              brand_status=excluded.brand_status,
              gender=excluded.gender,
              piece=excluded.piece,
              materials=excluded.materials,
              neck=excluded.neck,
              functions=excluded.functions,
              gram_range=excluded.gram_range,
              unknown_fields=excluded.unknown_fields,
              extra_json=excluded.extra_json,
              observed_at=excluded.observed_at,
              last_seen_at=excluded.last_seen_at
            """,
            (
                item.platform, item.item_id, date_key, run_id, keyword,
                item.title_raw, item.title, int(item.title_cleaned),
                item.url, item.seller_raw, item.seller, int(item.seller_cleaned),
                item.price.raw, _dec(item.price.value), _dec(item.price.value_high),
                item.price.conditions, item.price.status.value,
                item.sales.raw, _dec(item.sales.value), item.sales.kind.value,
                item.sales.status.value,
                specs.brand, specs.brand_status.value, specs.gender, specs.piece,
                json.dumps(list(specs.materials), ensure_ascii=False),
                specs.neck,
                json.dumps(list(specs.functions), ensure_ascii=False),
                json.dumps(list(specs.gram_range) if specs.gram_range else [], ensure_ascii=False),
                json.dumps(list(specs.unknown_fields), ensure_ascii=False),
                json.dumps(_extra_with_list_price(item), ensure_ascii=False, default=str),
                stamp, stamp, stamp,
            ),
        )
        written += 1
    return written


def upsert_many(conn, run_id: str, keyword: str | None,
                results: list[TaskResult], observed_at: datetime) -> int:
    total = 0
    for res in results:
        if res.items:
            total += save_items(conn, run_id, keyword, res.items, observed_at)
    return total


def fetch(conn, platform: str | None = None, date_key: str | None = None) -> list[sqlite3.Row]:
    clauses, params = [], []
    if platform:
        clauses.append("platform = ?")
        params.append(platform)
    if date_key:
        clauses.append("observed_date = ?")
        params.append(date_key)
    where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
    return list(conn.execute(
        f"SELECT * FROM observations {where} ORDER BY platform, item_id", params))


def distinct_dates(conn, platform: str | None = None) -> list[str]:
    if platform:
        rows = conn.execute(
            "SELECT DISTINCT observed_date FROM observations WHERE platform=? "
            "ORDER BY observed_date", (platform,))
    else:
        rows = conn.execute("SELECT DISTINCT observed_date FROM observations ORDER BY observed_date")
    return [row[0] for row in rows]


def overall_status(results: list[TaskResult]) -> str:
    if not results:
        return TaskStatus.NO_RESULTS.value
    ok = [r for r in results if r.ok]
    if len(ok) == len(results):
        return TaskStatus.OK.value
    if ok:
        return TaskStatus.PARTIAL.value
    return results[0].status.value
