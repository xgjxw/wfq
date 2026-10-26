"""Keyword packs: source board → human pick → retail board → coarse gap.

Picking a source is not confirming a same-product match. Coarse gaps never
become 有空间.
"""
from __future__ import annotations

import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

from wangfengqi import policy
from wangfengqi.providers import RETAIL_SOURCES
from wangfengqi.reports import explain_price_condition, price_view, write_report
from wangfengqi.store import connect, fetch

ROOT = Path(__file__).resolve().parents[1]
PACK_DIR = ROOT / "config" / "keyword-packs"
PICK_PATH = ROOT / "data" / "picked-sources.json"
BOARD_DIR = ROOT / "output" / "keyword-batches"
FRONTEND_PACK = ROOT / "frontend" / "public" / "pack-board.json"
ANALYSIS_DIR = ROOT / "output" / "analysis"
TZ = timezone(timedelta(hours=8))
MIN_GROUPS = 20

GENERIC_SINGLE_TOKENS = frozenset({
    "玩具", "杯子", "公仔", "衣服", "拼图", "箱子", "收纳", "抱枕",
    "娃娃", "靠垫", "书本", "贴纸", "水杯", "拖鞋", "摆件", "礼品",
})
# manmanbuy is the primary retail source: public aggregator, carries 京东商城/天猫
# prices, and has the loosest rate limit. Taobao and smzdm are available and readable.
RETAIL_PRIMARY = "manmanbuy"
RETAIL_READ_PLATFORMS = tuple(
    name for name, spec in RETAIL_SOURCES.items() if spec.status == "available"
) + ("taobao",)
SIDES = {
    "source": "source_platforms",
    "retail": "retail_platforms",
}


class PackError(ValueError):
    pass


def pack_path(name: str) -> Path:
    return PACK_DIR / f"{name}.json"


def load_pack(name: str) -> dict:
    path = pack_path(name)
    if not path.exists():
        raise PackError(f"没有这个词包：{path}")
    try:
        data = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PackError(f"词包读失败：{path}") from exc
    keywords = [str(k).strip() for k in (data.get("keywords") or []) if str(k).strip()]
    if len(keywords) < int(data.get("min_groups") or MIN_GROUPS):
        raise PackError(f"词包 {name} 保底 {data.get('min_groups') or MIN_GROUPS} 组，现在只有 {len(keywords)} 组。")
    data["keywords"] = keywords
    data["id"] = data.get("id") or name
    data["source_platforms"] = list(data.get("source_platforms") or ["1688"])
    data["retail_platforms"] = list(data.get("retail_platforms") or ["taobao", "manmanbuy"])
    if "jd" in data["retail_platforms"]:
        raise PackError("词包零售侧不能写 jd，请用 manmanbuy。")
    return data


def resolve_keywords(*, pack: str | None, keywords: str | None, file: str | None) -> tuple[str, list[str]]:
    if keywords:
        items = [part.strip() for part in keywords.split(",") if part.strip()]
        if len(items) < MIN_GROUPS:
            raise PackError(f"--keywords 保底 {MIN_GROUPS} 组，现在 {len(items)} 组。")
        return pack or "custom", items
    if file:
        path = Path(file)
        data = json.loads(path.read_text(encoding="utf-8"))
        items = data.get("keywords") or [g.get("keyword") for g in data.get("groups") or []]
        items = [str(k).strip() for k in items if str(k).strip()]
        if len(items) < MIN_GROUPS:
            raise PackError(f"词文件保底 {MIN_GROUPS} 组，现在 {len(items)} 组。")
        return str(data.get("id") or path.stem), items
    if pack:
        data = load_pack(pack)
        return data["id"], list(data["keywords"])
    raise PackError("请传 --pack 或 --keywords 或 --file。")


def slice_keywords(keywords: list[str], start: int, count: int) -> list[str]:
    if start < 1:
        raise PackError("--from 从 1 开始。")
    if count < 1:
        raise PackError("--count 至少 1。")
    chunk = keywords[start - 1:start - 1 + count]
    if not chunk:
        raise PackError(f"第 {start} 组起没有词了，词包共 {len(keywords)} 组。")
    return chunk


def platforms_for(pack: dict, side: str) -> list[str]:
    key = SIDES.get(side)
    if not key:
        raise PackError("side 只能是 source 或 retail。")
    platforms = [p for p in pack.get(key) or [] if p]
    if not platforms:
        raise PackError(f"词包没有 {side} 平台。")
    if "jd" in platforms:
        raise PackError("禁止直连京东，零售侧用 manmanbuy。")
    return platforms


def default_gap(spec: dict, side: str) -> int:
    """Per-side interval. Retail (public aggregator) is allowed to run faster."""
    by_side = spec.get("gap_seconds_by_side") or {}
    if isinstance(by_side, dict) and by_side.get(side) is not None:
        return int(by_side[side])
    return int(spec.get("gap_seconds") or 45)


def gap_floor(platforms: list[str]) -> int:
    return max(policy.min_interval_seconds(name) for name in platforms)


def check_gap(platforms: list[str], gap: int) -> int:
    floor = gap_floor(platforms)
    if gap < floor:
        raise PackError(f"间隔 {gap} 秒低于平台最小间隔 {floor} 秒，已拒绝。不能调低间隔。")
    return gap


def load_picks() -> dict:
    if not PICK_PATH.exists():
        return {"pack": None, "picked": []}
    try:
        data = json.loads(PICK_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        raise PackError("勾选记录读失败。") from exc
    if not isinstance(data, dict) or not isinstance(data.get("picked"), list):
        raise PackError("勾选记录格式不对。")
    return data


def save_picks(data: dict) -> Path:
    PICK_PATH.parent.mkdir(parents=True, exist_ok=True)
    tmp = PICK_PATH.with_name(PICK_PATH.name + ".tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding="utf-8")
    tmp.replace(PICK_PATH)
    return PICK_PATH


def pick_set(platform: str, item_id: str, pack: str | None = None, extra: dict | None = None) -> dict:
    data = load_picks()
    if pack:
        data["pack"] = pack
    picked = [row for row in data["picked"]
              if not (row.get("platform") == platform and str(row.get("item_id")) == str(item_id))]
    row = {"platform": platform, "item_id": str(item_id),
           "picked_at": datetime.now(TZ).isoformat()}
    if extra:
        for key in ("title", "price_value", "price_raw", "url", "image_url", "seller"):
            if extra.get(key) not in (None, ""):
                row[key] = extra[key]
    picked.append(row)
    data["picked"] = picked
    save_picks(data)
    return row


def latest_pick_export() -> Path | None:
    """Newest picked-sources*.json in Downloads, batch folder, or data/."""
    folders = [Path.home() / "Downloads", BOARD_DIR, PICK_PATH.parent]
    found: list[Path] = []
    for folder in folders:
        if not folder.exists():
            continue
        found.extend(folder.glob("picked-sources*.json"))
    if PICK_PATH.exists():
        found.append(PICK_PATH)
    existing = [path for path in found if path.is_file()]
    if not existing:
        return None
    return max(existing, key=lambda path: path.stat().st_mtime)


def ingest_latest_picks(pack: str | None = None) -> Path:
    path = latest_pick_export()
    if path is None:
        raise PackError("没有找到勾选文件。请在货源板勾选后点导出（默认进下载目录）。")
    pick_import(path, pack)
    return path


def pick_import(path: Path, pack: str | None = None) -> int:
    payload = json.loads(path.read_text(encoding="utf-8"))
    rows = payload.get("picked") or payload.get("items") or []
    if not isinstance(rows, list) or not rows:
        raise PackError("导入文件里没有 picked。")
    data = load_picks()
    data["pack"] = pack or payload.get("pack") or data.get("pack")
    by_key = {(r.get("platform"), str(r.get("item_id"))): r for r in data["picked"]
              if r.get("platform") and r.get("item_id")}
    for row in rows:
        if not isinstance(row, dict) or not row.get("platform") or not row.get("item_id"):
            continue
        by_key[(row["platform"], str(row["item_id"]))] = {
            "platform": row["platform"], "item_id": str(row["item_id"]),
            "title": row.get("title"), "price_value": row.get("price_value"),
            "price_raw": row.get("price_raw"), "url": row.get("url"),
            "image_url": row.get("image_url"), "seller": row.get("seller"),
            "picked_at": row.get("picked_at") or datetime.now(TZ).isoformat(),
        }
    data["picked"] = list(by_key.values())
    save_picks(data)
    return len(data["picked"])


def pick_clear() -> None:
    save_picks({"pack": None, "picked": []})


def coverage_for_date(keywords: list[str], platforms: list[str],
                      date_key: str | None = None) -> dict[str, set[str]]:
    """Which keywords already have snapshots today, per platform.

    Same keyword + same day already written means the page was already fetched;
    re-requesting it only adds load and risk. This is the cheapest speed-up
    available without touching rate limits or accounts.
    """
    date_key = date_key or datetime.now(TZ).strftime("%Y-%m-%d")
    db = ROOT / "data" / "local.sqlite3"
    covered: dict[str, set[str]] = {}
    if not db.exists():
        return covered
    keyword_set = set(keywords)
    with connect(db) as conn:
        rows = fetch(conn, date_key=date_key)
    for row in rows:
        if row["keyword"] in keyword_set and row["platform"] in platforms:
            covered.setdefault(row["platform"], set()).add(row["keyword"])
    return covered


def fetch_pack_items(keywords: list[str], platforms: list[str], date_key: str | None = None) -> list[dict]:
    db = ROOT / "data" / "local.sqlite3"
    if not db.exists():
        return []
    keyword_set = set(keywords)
    platform_set = set(platforms)
    items: dict[tuple, dict] = {}
    with connect(db) as conn:
        if date_key:
            rows = fetch(conn, date_key=date_key)
        else:
            # Default to latest active snapshots within 7 days, so yesterday's sources
            # don't vanish overnight before today's new run.
            rows = conn.execute(
                """
                SELECT * FROM observations
                WHERE observed_date >= date('now', '-7 days')
                ORDER BY platform, item_id, observed_at ASC
                """
            ).fetchall()
    for row in rows:
        if row["keyword"] not in keyword_set or row["platform"] not in platform_set:
            continue
        extra = {}
        if row["extra_json"]:
            try:
                extra = json.loads(row["extra_json"])
            except ValueError:
                extra = {}
        key = (row["platform"], row["item_id"])
        rec = {
            "platform": row["platform"], "item_id": row["item_id"],
            "keyword": row["keyword"], "title": row["title_clean"] or row["title_raw"],
            "price_raw": row["price_raw"], "price_value": row["price_value"],
            "price_high": row["price_high"], "price_list": extra.get("price_list"),
            "price_conditions": row["price_conditions"], "price_status": row["price_status"],
            "seller": row["seller_clean"], "url": row["url"],
            "image_url": extra.get("image_url"), "observed_at": row["observed_at"],
            # manmanbuy returns the actual mall (京东商城 / 天猫旗舰店) next to the price.
            "mall": extra.get("mall") or row["seller_clean"],
            "price_signal": extra.get("price_signal"),
        }
        prev = items.get(key)
        if prev is None or (rec["observed_at"] or "") >= (prev.get("observed_at") or ""):
            items[key] = rec
    return list(items.values())


def enrich_picks_from_db(picks: list[dict], keywords: list[str]) -> list[dict]:
    catalog = {(r["platform"], r["item_id"]): r
               for r in fetch_pack_items(keywords, ["1688", "taobao", "manmanbuy"])}
    out = []
    for pick in picks:
        found = catalog.get((pick.get("platform"), str(pick.get("item_id"))))
        row = dict(pick)
        if found:
            for key in ("title", "price_value", "price_raw", "price_list", "price_conditions",
                        "url", "image_url", "seller"):
                if not row.get(key):
                    row[key] = found.get(key)
        out.append(row)
    return out


def coarse_gap(source: dict, retail: dict) -> dict | None:
    """Unmatched visual gap only. Never a tradable spread."""
    if source.get("price_conditions") or retail.get("price_conditions"):
        return None
    if source.get("price_high") not in (None, "") or retail.get("price_high") not in (None, ""):
        return None
    try:
        buy = float(source.get("price_value") or "")
        sell = float(retail.get("price_value") or "")
    except ValueError:
        return None
    if buy <= 0 or sell <= 0:
        return None
    return {
        "source": round(buy, 2),
        "retail": round(sell, 2),
        "gap": round(sell - buy, 2),
        "note": "未核同款，粗算差价，不是可上架空间",
    }


def _esc(text) -> str:
    import html as html_lib
    return html_lib.escape(str(text or ""))


def refresh_pack_boards(keyword: str | None = None) -> list[Path]:
    """Rewrite every pack payload that covers this keyword, so the page never goes stale.

    The board is a snapshot of SQLite, not a live feed. Without this call a scan
    updates the database only and the workbench keeps showing the last export.
    """
    written: list[Path] = []
    if not PACK_DIR.exists():
        return written
    for path in sorted(PACK_DIR.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
        except (OSError, ValueError):
            continue
        keywords = [str(k).strip() for k in (data.get("keywords") or []) if str(k).strip()]
        if not keywords:
            continue
        if keyword is not None and keyword not in keywords:
            continue
        name = str(data.get("id") or path.stem)
        source = fetch_pack_items(keywords, list(data.get("source_platforms") or ["1688"]))
        retail = fetch_pack_items(keywords, list(data.get("retail_platforms") or ["taobao", "manmanbuy"]))
        picked = load_picks().get("picked") or []
        written.append(write_pack_payload(name, keywords, source, retail, picked))
        try:
            write_batch_summary(name)
        except Exception:
            pass
    return written


def write_pack_payload(pack_id: str, keywords: list[str], source: list[dict],
                       retail: list[dict], picked: list[dict] | None = None) -> Path:
    from wangfengqi import matches as match_store
    try:
        known_matches = match_store.load()
    except Exception:
        known_matches = {}

    payload = {
        "schema": "wfq.pack.v1",
        "pack": pack_id,
        "keywords": keywords,
        "source": source,
        "retail": retail,
        "picked": picked or [],
        "matches": known_matches,
        "disclaimer": "勾选不是同款确认。粗算差价不是有空间。慢慢买不是京东直采。",
    }
    body = json.dumps(payload, ensure_ascii=False, indent=2)
    BOARD_DIR.mkdir(parents=True, exist_ok=True)
    write_report(BOARD_DIR / f"{pack_id}-pack.json", body)
    return write_report(FRONTEND_PACK, body)


def write_source_board(pack_id: str, keywords: list[str], items: list[dict],
                       picked: list[dict] | None = None) -> Path:
    """Source cards with checkboxes. Export is local JSON; frontend never writes."""
    picked_keys = {(r.get("platform"), str(r.get("item_id"))) for r in (picked or [])}
    cards = []
    for it in items:
        view = price_view(it)
        key = (it.get("platform"), str(it.get("item_id")))
        checked = " checked" if key in picked_keys else ""
        img = it.get("image_url")
        img_tag = (f'<img src="{_esc(img)}" alt="{_esc(it.get("title"))}" loading="lazy" referrerpolicy="no-referrer">'
                   if img else '<div class="ph">无搜索主图</div>')
        cards.append(
            f'<label class="item"><input class="pick" type="checkbox"{checked} '
            f'data-platform="{_esc(it.get("platform"))}" data-item-id="{_esc(it.get("item_id"))}" '
            f'data-title="{_esc(it.get("title"))}" data-price="{_esc(it.get("price_value"))}" '
            f'data-raw="{_esc(it.get("price_raw"))}" data-url="{_esc(it.get("url"))}" '
            f'data-image="{_esc(it.get("image_url"))}" data-seller="{_esc(it.get("seller"))}">'
            f'<div class="now">{_esc(view["text"])}</div>{img_tag}'
            f'<div>{_esc(it.get("title"))}</div>'
            f'<div class="meta">{_esc(it.get("seller"))} · {_esc(it.get("item_id"))}</div></label>'
        )
    body = f"""<!doctype html><html lang=zh-CN><head><meta charset=utf-8>
<meta name=viewport content="width=device-width, initial-scale=1">
<title>货源勾选 { _esc(pack_id) }</title>
<style>
body{{font-family:sans-serif;margin:24px;background:#f6f6f6}}
.bar{{position:sticky;top:0;background:#fff;padding:12px;border:1px solid #ddd;border-radius:8px;margin-bottom:16px}}
.grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px}}
.item{{background:#fff;border:1px solid #ddd;border-radius:8px;padding:8px;display:block}}
.item:has(input:checked){{outline:2px solid #5b4cdb}}
.item img,.ph{{width:100%;height:150px;object-fit:contain}}
.now{{font-weight:700}}.meta{{font-size:12px;color:#666}}
</style></head><body>
<div class="bar">
<b>货源板 · { _esc(pack_id) }</b> 共 {len(items)} 条。勾选后点按钮（浏览器只能存到下载目录）。然后在对话里说「比价」即可，不必再手动 import。勾选不是同款确认。
<button id="export" type="button">勾选完成</button>
</div>
<div class="grid">{''.join(cards)}</div>
<script>
 document.getElementById('export').onclick = function () {{
  var picked = Array.prototype.map.call(document.querySelectorAll('input.pick:checked'), function (el) {{
    return {{platform: el.dataset.platform, item_id: el.dataset.itemId, title: el.dataset.title,
      price_value: el.dataset.price, price_raw: el.dataset.raw, url: el.dataset.url,
      image_url: el.dataset.image, seller: el.dataset.seller}};
  }});
  var blob = new Blob([JSON.stringify({{pack: {json.dumps(pack_id)}, picked: picked}}, null, 2)], {{type:'application/json'}});
  var a = document.createElement('a'); a.href = URL.createObjectURL(blob);
  a.download = 'picked-sources.json'; a.click();
 }};
</script></body></html>"""
    BOARD_DIR.mkdir(parents=True, exist_ok=True)
    return write_report(BOARD_DIR / f"{pack_id}-board.html", body)


def write_compare_board(pack_id: str, sources: list[dict], retail: list[dict]) -> Path:
    blocks = ["<!doctype html><html lang=zh-CN><head><meta charset=utf-8>",
              "<title>勾选货源 vs 零售</title>",
              "<style>body{font-family:sans-serif;margin:24px;background:#f6f6f6}",
              ".src{background:#fff;border:1px solid #c45c26;border-radius:8px;padding:12px;margin:16px 0}",
              ".grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:10px}",
              ".item{background:#fff;border:1px solid #ddd;border-radius:8px;padding:8px}",
              ".gap{font-weight:700}.warn{color:#a3541f;font-size:12px}</style></head><body>",
              f"<h1>勾选货源 vs 零售板 · {_esc(pack_id)}</h1>",
              "<p>只对你勾选的货源看零售价。差价是未核同款的粗算，<b>不是有空间</b>。带条件价不参与粗算。</p>"]
    if not sources:
        blocks.append("<p>还没有勾选货源。先打开货源板勾选并 pack pick import。</p>")
    for src in sources:
        view = price_view(src)
        blocks.append(f'<div class="src"><h2>{_esc(src.get("title") or src.get("item_id"))}</h2>')
        blocks.append(f'<p>货源 { _esc(src.get("platform"))} {_esc(view["text"])}</p>')
        blocks.append('<div class="grid">')
        usable = 0
        for ret in retail:
            gap = coarse_gap(src, ret)
            rview = price_view(ret)
            gap_html = (f'<div class="gap">粗算差价 ¥{gap["gap"]}</div><div class="warn">{_esc(gap["note"])}</div>'
                        if gap else f'<div class="warn">{_esc(rview.get("note") or "未核同款 / 价格不可用")}</div>')
            if gap:
                usable += 1
            img = ret.get("image_url")
            img_tag = (f'<img src="{_esc(img)}" alt="" style="width:100%;height:120px;object-fit:contain" referrerpolicy="no-referrer">'
                       if img else "")
            if ret.get("platform") == "manmanbuy":
                plat = "慢慢买（公开源）"
            elif ret.get("platform") == "gwdang":
                plat = "购物党（公开源）"
            elif ret.get("platform") == "smzdm":
                plat = "什么值得买（公开源）"
            else:
                plat = _esc(ret.get("platform"))
            blocks.append(
                f'<div class="item"><div>{plat}</div><div class="gap">{_esc(rview["text"])}</div>'
                f'{img_tag}<div>{_esc(ret.get("title"))}</div>{gap_html}</div>'
            )
        if usable == 0:
            blocks.append('<p class="warn">没有可粗算差价的无条件零售价。</p>')
        blocks.append("</div></div>")
    blocks.append("</body></html>")
    BOARD_DIR.mkdir(parents=True, exist_ok=True)
    return write_report(BOARD_DIR / f"{pack_id}-compare.html", "\n".join(blocks))


def validate_keywords(raw_keywords: list[str], pack_id: str | None = None) -> list[str]:
    """Validate keyword list: >= 20 items, no generic tokens, overlap <= 30%."""
    cleaned = []
    seen = set()
    for item in raw_keywords:
        text = str(item or "").strip()
        if not text or text in seen:
            continue
        if text in GENERIC_SINGLE_TOKENS or len(text) <= 2:
            raise PackError(f"关键词「{text}」为单个泛词，每组至少包含 2 个有效词元（例如「儿童拼图」而非「拼图」）。")
        seen.add(text)
        cleaned.append(text)
    if len(cleaned) < MIN_GROUPS:
        raise PackError(f"词包保底需要 {MIN_GROUPS} 组有效词，当前仅有 {len(cleaned)} 组。")

    if PACK_DIR.exists():
        new_set = set(cleaned)
        for existing_path in PACK_DIR.glob("*.json"):
            existing_name = existing_path.stem
            if pack_id and existing_name == pack_id:
                continue
            try:
                data = json.loads(existing_path.read_text(encoding="utf-8"))
                existing_kws = set(data.get("keywords") or [])
                if existing_kws:
                    overlap = len(new_set & existing_kws)
                    pct = overlap / len(new_set) * 100
                    if pct > 30.0:
                        raise PackError(f"与已有词包「{existing_name}」重词率 {pct:.1f}% 超过 30%，请生成更具差异化的词组。")
            except (OSError, json.JSONDecodeError):
                continue
    return cleaned


def load_keywords_from_file(path: Path) -> list[str]:
    if not path.exists():
        raise PackError(f"词文件不存在：{path}")
    text = path.read_text(encoding="utf-8")
    try:
        data = json.loads(text)
        if isinstance(data, list):
            return [str(k) for k in data if str(k).strip()]
        if isinstance(data, dict):
            raw = data.get("keywords") or [g.get("keyword") for g in data.get("groups") or []]
            return [str(k) for k in raw if str(k).strip()]
    except json.JSONDecodeError:
        pass
    lines = [line.strip().lstrip("-*0123456789.、 ") for line in text.splitlines()]
    return [l for l in lines if l and not l.startswith("#")]


def create_pack(pack_id: str, theme: str, keywords: list[str],
                source_platforms: list[str] | None = None,
                retail_platforms: list[str] | None = None) -> Path:
    pack_id = pack_id.strip()
    if not re.fullmatch(r"[a-zA-Z0-9_\-]+", pack_id):
        raise PackError("词包 id 只能包含字母、数字、下划线和连字符。")
    valid_keywords = validate_keywords(keywords, pack_id=pack_id)
    payload = {
        "id": pack_id,
        "theme": theme.strip() or pack_id,
        "min_groups": MIN_GROUPS,
        "source_platforms": source_platforms or ["1688"],
        "retail_platforms": retail_platforms or ["manmanbuy"],
        "gap_seconds": 45,
        "gap_seconds_by_side": {"source": 45, "retail": 20},
        "keywords": valid_keywords,
    }
    PACK_DIR.mkdir(parents=True, exist_ok=True)
    target = PACK_DIR / f"{pack_id}.json"
    target.write_text(json.dumps(payload, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return target


def list_packs() -> list[dict]:
    if not PACK_DIR.exists():
        return []
    res = []
    for path in sorted(PACK_DIR.glob("*.json")):
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            res.append({
                "id": data.get("id") or path.stem,
                "theme": data.get("theme") or path.stem,
                "keywords_count": len(data.get("keywords") or []),
            })
        except Exception:
            continue
    return res


def export_analysis_bundle(pack_id: str) -> Path:
    """Export clean, secret-free summary for AI reading and reasoning (R14)."""
    spec = load_pack(pack_id)
    kws = spec["keywords"]
    source = fetch_pack_items(kws, list(spec.get("source_platforms") or ["1688"]))
    retail = fetch_pack_items(kws, RETAIL_READ_PLATFORMS)
    picks = enrich_picks_from_db(load_picks().get("picked") or [], kws)

    coarse_gaps = []
    for src in picks:
        for ret in retail:
            gap = coarse_gap(src, ret)
            if gap:
                coarse_gaps.append({
                    "source_id": src.get("item_id"),
                    "source_title": src.get("title"),
                    "source_price": gap["source"],
                    "retail_platform": ret.get("platform"),
                    "retail_mall": ret.get("mall"),
                    "retail_id": ret.get("item_id"),
                    "retail_title": ret.get("title"),
                    "retail_price": gap["retail"],
                    "gap": gap["gap"],
                })

    coarse_gaps.sort(key=lambda g: g["gap"], reverse=True)

    bundle = {
        "schema": "wfq.analysis.v1",
        "pack_id": pack_id,
        "theme": spec.get("theme") or pack_id,
        "exported_at": datetime.now(TZ).isoformat(),
        "summary": {
            "keywords_total": len(kws),
            "source_items_count": len(source),
            "retail_items_count": len(retail),
            "picked_sources_count": len(picks),
            "coarse_gaps_count": len(coarse_gaps),
        },
        "keywords": kws,
        "picked_sources": [
            {
                "platform": p.get("platform"), "item_id": p.get("item_id"),
                "title": p.get("title"), "price_value": p.get("price_value"),
                "price_raw": p.get("price_raw"), "url": p.get("url"),
                "seller": p.get("seller"),
            } for p in picks
        ],
        "top_coarse_gaps": coarse_gaps[:20],
        "disclaimer": "本分析包仅供 AI 辅助筛选与洞察，未核同款，粗算差价不是确定利润；不包含任何凭据。",
    }
    ANALYSIS_DIR.mkdir(parents=True, exist_ok=True)
    out_path = ANALYSIS_DIR / f"{pack_id}-analysis.json"
    out_path.write_text(json.dumps(bundle, ensure_ascii=False, indent=2), encoding="utf-8")
    return out_path


def write_batch_summary(pack_id: str) -> Path:
    """Generate Markdown summary of batch collection coverage and gaps (R8)."""
    spec = load_pack(pack_id)
    kws = spec["keywords"]
    today_key = datetime.now(TZ).strftime("%Y-%m-%d")

    db = ROOT / "data" / "local.sqlite3"
    source_items = fetch_pack_items(kws, list(spec.get("source_platforms") or ["1688"]))
    retail_items = fetch_pack_items(kws, RETAIL_READ_PLATFORMS)

    covered_today = coverage_for_date(kws, ["1688", "manmanbuy", "taobao"], today_key)
    all_covered_today = set()
    for s in covered_today.values():
        all_covered_today.update(s)
    missing_today = [k for k in kws if k not in all_covered_today]

    # Find recent failed tasks
    failed_tasks = []
    if db.exists():
        with connect(db) as conn:
            rows = conn.execute(
                """
                SELECT site, task, status, message
                FROM site_tasks
                WHERE status != 'ok'
                ORDER BY rowid DESC LIMIT 10
                """
            ).fetchall()
            failed_tasks = [dict(r) for r in rows]

    lines = [
        f"# 批次采集摘要 · {spec.get('theme') or pack_id}",
        f"> 生成时间：{datetime.now(TZ).isoformat()} · 词包：`{pack_id}`",
        "",
        "## 1. 规模概况",
        f"- 词包规划词数：**{len(kws)}** 组",
        f"- 货源侧快照数：**{len(source_items)}** 条",
        f"- 零售侧快照数：**{len(retail_items)}** 条",
        f"- 今日已采词数：**{len(all_covered_today)}** 组",
        f"- 今日覆盖缺口：**{len(missing_today)}** 组",
        "",
        "## 2. 今日尚未覆盖关键词",
    ]
    if missing_today:
        for i, m in enumerate(missing_today, 1):
            lines.append(f"{i}. {m}")
    else:
        lines.append("- （今日词包关键词已全部覆盖，无缺口）")

    lines.append("")
    lines.append("## 3. 最近异常任务提示")
    if failed_tasks:
        for f in failed_tasks:
            lines.append(f"- `[{f['site']}]` 状态：`{f['status']}` · 原因：{f.get('message') or '无描述'}")
    else:
        lines.append("- （近期无异常任务记录）")

    lines.append("")
    BOARD_DIR.mkdir(parents=True, exist_ok=True)
    out_path = BOARD_DIR / f"{pack_id}-summary.md"
    out_path.write_text("\n".join(lines) + "\n", encoding="utf-8")
    return out_path


def backfill_images(pack_id: str) -> dict:
    """Offline historical backfill: fill empty image_url from duplicate records (R6)."""
    db = ROOT / "data" / "local.sqlite3"
    if not db.exists():
        return {"scanned": 0, "updated": 0, "failed": 0}

    scanned = 0
    updated = 0
    with connect(db) as conn:
        # Find listings that have images
        image_pool = {}
        rows_with_img = conn.execute(
            """
            SELECT platform, item_id, extra_json
            FROM observations
            WHERE extra_json LIKE '%"image_url": "http%'
            """
        ).fetchall()
        for r in rows_with_img:
            try:
                d = json.loads(r["extra_json"])
                img = d.get("image_url")
                if img:
                    image_pool[(r["platform"], r["item_id"])] = img
            except Exception:
                pass

        # Find listings missing images
        rows_missing = conn.execute(
            """
            SELECT platform, item_id, observed_date, extra_json
            FROM observations
            WHERE extra_json NOT LIKE '%"image_url": "http%'
            """
        ).fetchall()
        scanned = len(rows_missing)

        for r in rows_missing:
            key = (r["platform"], r["item_id"])
            if key in image_pool:
                try:
                    extra = json.loads(r["extra_json"]) if r["extra_json"] else {}
                    extra["image_url"] = image_pool[key]
                    conn.execute(
                        """
                        UPDATE observations SET extra_json=?
                        WHERE platform=? AND item_id=? AND observed_date=?
                        """,
                        (json.dumps(extra, ensure_ascii=False), r["platform"], r["item_id"], r["observed_date"]),
                    )
                    updated += 1
                except Exception:
                    pass

    return {"scanned": scanned, "updated": updated, "failed": scanned - updated}


def check_data_sources_health(days: int = 7) -> dict:
    """Audit data sources health over the last N days from site_tasks and runs (R9)."""
    db = ROOT / "data" / "local.sqlite3"
    if not db.exists():
        return {"days": days, "sources": {}, "alerts": []}

    results = {}
    alerts = []
    with connect(db) as conn:
        rows = conn.execute(
            """
            SELECT s.site, s.status, s.item_count, s.message, r.started_at
            FROM site_tasks s
            JOIN runs r ON s.run_id = r.run_id
            WHERE r.started_at >= date('now', ?)
            ORDER BY r.started_at ASC
            """,
            (f"-{days} days",),
        ).fetchall()

    from collections import defaultdict
    by_site = defaultdict(list)
    for r in rows:
        by_site[r["site"]].append(r)

    for site, tasks in by_site.items():
        total = len(tasks)
        ok_count = sum(1 for t in tasks if t["status"] == "ok")
        empty_count = sum(1 for t in tasks if t["status"] == "no_results")
        schema_count = sum(1 for t in tasks if t["status"] == "schema_changed")
        items_total = sum(t["item_count"] or 0 for t in tasks)
        avg_items = round(items_total / total, 1) if total else 0.0
        success_rate = round(ok_count / total * 100, 1) if total else 0.0

        recent_statuses = [t["status"] for t in tasks[-5:]]
        consecutive_bad = 0
        for st in reversed(recent_statuses):
            if st in ("no_results", "schema_changed", "needs_verification"):
                consecutive_bad += 1
            else:
                break

        alert = None
        if consecutive_bad >= 2:
            alert = f"连续 {consecutive_bad} 次异常（最近状态：{recent_statuses[-1]}），可能站点改版或风控，请先人工核对站点状态！"
            alerts.append(f"[{site}] {alert}")

        results[site] = {
            "total_calls": total,
            "success_rate": success_rate,
            "empty_results": empty_count,
            "schema_changed": schema_count,
            "avg_items_per_call": avg_items,
            "consecutive_abnormal": consecutive_bad,
            "alert": alert,
        }

    return {"days": days, "sources": results, "alerts": alerts}



