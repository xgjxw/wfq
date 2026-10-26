"""Market reports and candidate evidence cards."""
from __future__ import annotations

import html
import json
import math
from decimal import Decimal
from pathlib import Path

from wangfengqi.status import BrandStatus, FieldStatus


def _to_decimal(value) -> Decimal | None:
    if value is None or value == "":
        return None
    try:
        return Decimal(str(value))
    except Exception:
        return None


def price_stats(values: list[Decimal]) -> dict:
    """Descriptive quantiles with the nearest-rank rule.

    Nearest rank is used instead of interpolation because it needs no rounding
    agreement between languages: the frontend recomputes the same band from the
    same samples and must not disagree with this backend by one cent.
    """
    if not values:
        return {"samples": 0}
    ordered = sorted(values)
    count = len(ordered)

    def quantile(frac: float) -> str:
        index = max(0, min(count - 1, math.ceil(frac * count) - 1))
        return str(ordered[index].quantize(Decimal("0.01")))

    return {
        "samples": count,
        "min": str(ordered[0].quantize(Decimal("0.01"))),
        "p25": quantile(0.25),
        "median": quantile(0.5),
        "p75": quantile(0.75),
        "max": str(ordered[-1].quantize(Decimal("0.01"))),
    }


BAND_RULE = "nearest_rank_p25_p75_unweighted"
MIN_BAND_SAMPLES = 5


def build_price_band(values: list[Decimal], excluded: dict | None = None) -> dict:
    """Descriptive downstream price band from usable samples only.

    This is a sample description, not a market statistic and not a tradeable
    price. `sufficient` applies a display heuristic (docs/04 asks for sample
    counts to be shown; it does not define a statistical confidence level), so
    the rule and the threshold travel with the payload instead of being assumed.
    """
    stats = price_stats(values)
    return {
        **stats,
        "sufficient": stats["samples"] >= MIN_BAND_SAMPLES,
        "rule": BAND_RULE,
        "min_samples": MIN_BAND_SAMPLES,
        "excluded": excluded or {},
    }


def build_grouped_price_bands(items: list) -> dict[str, dict]:
    """Calculate price band separately for each source platform (R15).

    Strict rule: Never mix different platforms into one quantile, because different
    aggregators carry distinct delivery and condition baselines.
    """
    by_platform: dict[str, list[Decimal]] = {}
    for it in items:
        p = it.platform if hasattr(it, "platform") else (it.get("platform") if isinstance(it, dict) else None)
        val = None
        if hasattr(it, "price") and it.price:
            val = it.price.value
        elif isinstance(it, dict):
            val = _to_decimal(it.get("price_value"))
        if p and val is not None and val > 0:
            by_platform.setdefault(p, []).append(val)
    return {p: build_price_band(vals) for p, vals in by_platform.items()}


def summarize_platform(rows: list) -> dict:
    """Group one platform's rows by brand status. Ranges keep their own bucket."""
    buckets: dict[str, list[Decimal]] = {}
    with_conditions = 0
    range_only = 0
    unknown_price = 0
    for row in rows:
        value = _to_decimal(row["price_value"])
        if value is None:
            unknown_price += 1
            continue
        if row["price_conditions"]:
            with_conditions += 1
        if row["price_status"] == FieldStatus.PARTIAL.value:
            range_only += 1
        buckets.setdefault(row["brand_status"] or BrandStatus.UNKNOWN.value, []).append(value)
    return {
        "rows": len(rows),
        "by_brand_status": {key: price_stats(values) for key, values in buckets.items()},
        "with_conditions": with_conditions,
        "range_or_multi_sku": range_only,
        "unknown_price": unknown_price,
    }


SAMPLE_ROLE_LABELS = {
    "confirmed_sample": "已确认同款·可作铺货对照",
    "quote_sample": "规格可比·最低无条件价（未确认，不能铺货）",
    "visual_sample": "待核看图·最低无条件价（不能铺货）",
}


def sample_role_label(role: str | None) -> str:
    return SAMPLE_ROLE_LABELS.get(role or "", "样品")


def _target_usable_price(target: dict) -> bool:
    """Same gates as price_evidence, on a serialized target dict."""
    if target.get("price_conditions"):
        return False
    if target.get("price_high") not in (None, ""):
        return False
    if (target.get("price_status") or FieldStatus.OK.value) != FieldStatus.OK.value:
        return False
    value = _to_decimal(target.get("price_value"))
    return value is not None and value > 0


def listing_sample(card: dict) -> dict | None:
    """One cheapest sample: confirmed > comparable > pending; never rejected.

    `can_list` is true only for confirmed. Pending/comparable are watch samples,
    not listing advice, and never become 有空间.
    """
    targets = [row for row in (card.get("targets") or []) if _target_usable_price(row)]
    if not targets:
        return None

    def rank(row: dict) -> tuple:
        status = str((row.get("match") or {}).get("status") or "")
        tier = {"confirmed": 0, "comparable": 1, "pending": 2}.get(status, 9)
        value = _to_decimal(row.get("price_value")) or Decimal("Infinity")
        return (tier, value)

    eligible = [row for row in targets if rank(row)[0] < 9]
    if not eligible:
        return None
    best = min(eligible, key=rank)
    status = str((best.get("match") or {}).get("status") or "")
    if status == "confirmed":
        role, can_list, note = (
            "confirmed_sample", True,
            "已确认同款中最低无条件价，可作铺货对照；仍须核对库存、运费与授权。",
        )
    elif status == "comparable":
        role, can_list, note = (
            "quote_sample", False,
            "规格可比样本中最低无条件价，未经人工确认，不能铺货、不出现「有空间」。",
        )
    else:
        role, can_list, note = (
            "visual_sample", False,
            "待核样品中最低无条件价，只供看图，不能铺货、不进入差价。",
        )
    return {
        "role": role,
        "can_list": can_list,
        "match_status": status,
        "platform": best.get("platform"),
        "item_id": best.get("item_id"),
        "title": best.get("title"),
        "price_value": best.get("price_value"),
        "price_raw": best.get("price_raw"),
        "url": best.get("url"),
        "image_url": best.get("image_url"),
        "note": note,
    }


def attach_listing_samples(cards: list[dict]) -> list[dict]:
    for card in cards:
        card["listing_sample"] = listing_sample(card)
    return cards


def _clip(text: str | None, width: int = 24) -> str:
    value = (text or "").replace("|", "｜").replace("\n", " ").strip()
    return value if len(value) <= width else value[: width - 1] + "…"


def build_summary_rows(cards: list[dict]) -> list[dict]:
    rows = []
    for card in cards:
        sample = card.get("listing_sample")
        if sample is None and "listing_sample" not in card:
            sample = listing_sample(card)
        offer = card.get("source_offer") or {}
        band = card.get("price_band") or {}
        rows.append({
            "source_title": offer.get("title") or card.get("label"),
            "source_price": offer.get("price_raw") or offer.get("price_value"),
            "verdict": card.get("verdict"),
            "comparable_samples": band.get("samples") or 0,
            "band_min": band.get("min"),
            "sample_role": (sample or {}).get("role"),
            "sample_price": (sample or {}).get("price_raw") or (sample or {}).get("price_value"),
            "sample_platform": (sample or {}).get("platform"),
            "sample_title": (sample or {}).get("title"),
            "sample_note": (sample or {}).get("note"),
            "sample_can_list": bool((sample or {}).get("can_list")),
            "conclusion": card.get("conclusion"),
        })
    return rows


def build_summary_table(cards: list[dict]) -> str:
    """Compact markdown table so the terminal shows the decision before any link."""
    lines = [
        "| 货源 | 货源价 | 结论 | 可比样本 | 推荐样品 |",
        "|---|---:|---|---:|---|",
    ]
    rows = build_summary_rows(cards)
    if not rows:
        lines.append("| （无候选） | — | — | 0 | — |")
        return "\n".join(lines)
    for row in rows:
        if row.get("sample_role"):
            sample = (
                f"{sample_role_label(row['sample_role'])} "
                f"{row.get('sample_platform') or ''} "
                f"{row.get('sample_price') or ''} "
                f"{_clip(row.get('sample_title'), 18)}"
            )
        else:
            sample = "无可用无条件价"
        lines.append(
            f"| {_clip(row.get('source_title'))} | {row.get('source_price') or '未知'} | "
            f"{row.get('verdict') or '未判定'} | {row.get('comparable_samples') or 0} | "
            f"{sample} |"
        )
    return "\n".join(lines)


def build_evidence_card(candidate: dict) -> str:
    """Render one candidate as a markdown card. Missing data stays visible."""
    online = candidate.get("source_offer") or {}
    offline = candidate.get("targets") or []
    assumptions = candidate.get("assumptions") or {}
    scenarios = candidate.get("scenarios") or []

    lines = [f"### {candidate.get('label', '未命名候选')}", ""]
    lines.append(f"- 关键词：`{candidate.get('keyword', '')}`")
    if candidate.get("downstream_keyword") and candidate.get("downstream_keyword") != candidate.get("keyword"):
        lines.append(f"- 下游检索词：`{candidate['downstream_keyword']}`（由货源标题收窄）")
    lines.append(f"- 采集时间：{candidate.get('collected_at', '')}")
    sourcing = candidate.get("sourcing") or {}
    if sourcing:
        lines.append(
            f"- 货源：{sourcing.get('source_platform')}（{sourcing.get('source_role')}，"
            f"source_mode={sourcing.get('source_mode')}）；履约：{sourcing.get('fulfilment')}"
        )
        if sourcing.get("cost_note"):
            lines.append(f"  - {sourcing['cost_note']}")
    lines.append("")
    lines.append("**上游货源**")
    if online:
        lines.append(f"- {online.get('title') or '（无标题）'}")
        lines.append(f"- 链接：{online.get('url') or '无'}")
        view = price_view(online)
        lines.append(f"- 页面价：{view['text']}")
        if view.get("note"):
            lines.append(f"- {view['note']}")
        if online.get("image_url"):
            lines.append(f"- 主图：{online['image_url']}")
        lines.append(f"- 卖家：{online.get('seller') or '未知'}")
        lines.append(f"- 规格：{json.dumps(online.get('specs') or {}, ensure_ascii=False)}")
    else:
        lines.append("- 未取得上游货源数据")
    lines.append("")
    lines.append("**下游出货口**")
    if offline:
        for target in offline:
            verdict = target.get("match") or {}
            lines.append(
                f"- [{target.get('platform')}] {target.get('title') or ''}"
            )
            view = price_view(target)
            lines.append(
                f"  - 价：{view['text']}"
                f" | 匹配：{(verdict.get('status') or 'unknown')}"
                f" | 链接：{target.get('url') or '无'}"
            )
            if verdict.get("conflicts"):
                lines.append(f"  - 冲突：{'；'.join(verdict['conflicts'])}")
            if target.get("price_conditions"):
                explained = explain_price_condition(target["price_conditions"])
                if explained:
                    lines.append(f"  - {explained}")
            if target.get("image_url"):
                lines.append(f"  - 主图：{target['image_url']}")
            elif (target.get("platform") or "") == "manmanbuy":
                lines.append("  - 主图：本次未采集（慢慢买搜索卡片以前不取图）")
            if verdict.get("unknown"):
                lines.append(f"  - 待核：{'；'.join(verdict['unknown'])}")
    else:
        lines.append("- 未取得下游数据")
    lines.append("")
    sample = candidate.get("listing_sample")
    lines.append("**铺货样品**")
    if sample:
        lines.append(
            f"- {sample_role_label(sample.get('role'))}："
            f"[{sample.get('platform')}] {sample.get('price_raw') or sample.get('price_value')} "
            f"{sample.get('title') or ''}"
        )
        if sample.get("note"):
            lines.append(f"- {sample['note']}")
        if sample.get("url"):
            lines.append(f"- 链接：{sample['url']}")
    else:
        lines.append("- 无可用无条件价，不推荐铺货样品")
    lines.append("")
    lines.append("**下游价格带（仅可比且价格可用的样本）**")
    band = candidate.get("price_band") or {}
    if band.get("samples"):
        lines.append(
            f"- 样本 {band['samples']} 条；最低 {band['min']} / P25 {band['p25']} / "
            f"中位 {band['median']} / P75 {band['p75']} / 最高 {band['max']}"
        )
        lines.append(
            f"- 口径：{band.get('rule')}；样本少于 {band.get('min_samples')} 条时仅作参考，"
            "不是市场统计，也不是可成交价"
        )
    else:
        lines.append("- 无可用样本（待核、冲突、带条件或区间价均不计入）")
    if band.get("excluded"):
        excluded = "；".join(f"{reason} {count} 条" for reason, count in band["excluded"].items())
        lines.append(f"- 已排除：{excluded}")
    lines.append("")
    lines.append("**假设（非实测）**")
    lines.append(f"- {json.dumps(assumptions, ensure_ascii=False)}")
    lines.append("")
    lines.append("**情景测算**")
    if scenarios:
        for item in scenarios:
            extra = ""
            if item.get("reship") and item["reship"] not in ("0.00", "0"):
                extra = (f"，含二次运费 ¥{item['reship']}")
            lines.append(
                f"- {item.get('case')}: 可用于获客 ¥{item.get('contribution_before_cac')}"
                f"（最大可承受获客 ¥{item.get('max_cac')}，{item.get('verdict')}{extra}）"
            )
    else:
        lines.append("- 无可比同款或缺少售价，未做测算")
    lines.append("")
    lines.append("**结论**")
    lines.append(f"- {candidate.get('verdict', '待补数据')}")
    lines.append(f"- {candidate.get('conclusion', '待补数据')}")
    lines.append("")
    return "\n".join(lines)


def explain_price_condition(text: str | None) -> str | None:
    """Turn stored condition markers into a sentence a person can act on."""
    if not text:
        return None
    stripped = str(text).strip()
    if stripped in ("?", "？", "列表未给确定价"):
        return "列表未给确定价（搜索页只写了约数，不是到手价）"
    if stripped in ("起", "起?", "?起", "起？", "？起"):
        return "列表为起售价，未落到具体规格"
    return f"条件：{stripped}"


def price_view(payload: dict | None) -> dict:
    """Amazon-style current vs original. Never invents an original price."""
    payload = payload or {}
    current = payload.get("price_value")
    original = payload.get("price_list")
    raw = payload.get("price_raw") or ""
    high = payload.get("price_high")
    cond = payload.get("price_conditions")
    note = explain_price_condition(cond)
    current_n = _to_decimal(current)
    original_n = _to_decimal(original)
    if high not in (None, ""):
        text = raw or (f"{current}-{high}" if current else str(high))
        return {"text": text or "未知", "current": current, "original": None,
                "dual": False, "note": note or "区间价，未落到具体规格"}
    if cond and "列表未给确定价" in str(cond):
        approx = f"约 ¥{current}" if current not in (None, "") else (raw or "未知")
        return {"text": approx, "current": current, "original": None,
                "dual": False, "note": note}
    if original_n is not None and current_n is not None and original_n > current_n:
        return {
            "text": f"现价 ¥{current}  原价 ¥{original}",
            "current": current, "original": original, "dual": True, "note": note,
        }
    text = raw or (f"¥{current}" if current not in (None, "") else "未知")
    return {"text": text, "current": current, "original": None, "dual": False, "note": note}


def price_html(payload: dict | None) -> str:
    view = price_view(payload)
    if view["dual"]:
        return (
            f'<div class="now">¥{html.escape(str(view["current"]))}</div>'
            f'<div class="was"><s>¥{html.escape(str(view["original"]))}</s> 原价</div>'
        )
    return f'<div class="now">{html.escape(str(view["text"]))}</div>'


def _img_tag(url: str | None, alt: str) -> str:
    if not url:
        return '<div class="ph">无搜索主图<br><span>该来源本次未采集图片</span></div>'
    safe = html.escape(url, quote=True)
    return f'<img src="{safe}" alt="{html.escape(alt)}" loading="lazy" referrerpolicy="no-referrer">'


def build_compare_html(keyword: str, collected_at: str, cards: list[dict]) -> str:
    """Thumbnails plus a summary table. Cards wrap; no hidden horizontal strip."""
    blocks = [
        "<!doctype html><html lang=zh-CN><head><meta charset=utf-8>",
        "<meta name=viewport content=\"width=device-width, initial-scale=1\">",
        f"<title>对款板 {html.escape(keyword)}</title>",
        "<style>",
        "body{font-family:sans-serif;margin:24px;background:#f6f6f6;color:#222}",
        "h1{font-size:20px}.card{background:#fff;padding:16px;margin:16px 0;border-radius:8px;overflow:visible}",
        "table.summary{width:100%;border-collapse:collapse;font-size:13px;margin:12px 0 20px;table-layout:fixed}",
        "table.summary th,table.summary td{border:1px solid #ddd;padding:8px 10px;text-align:left;vertical-align:top;word-break:break-word;white-space:normal}",
        "table.summary th{background:#fafafa}",
        ".grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(180px,1fr));gap:12px}",
        ".item{min-width:0;background:#fafafa;border:1px solid #ddd;border-radius:8px;padding:8px}",
        ".item img,.ph{width:100%;height:180px;object-fit:contain;background:#fff}",
        ".ph{display:flex;flex-direction:column;align-items:center;justify-content:center;color:#888;font-size:12px;text-align:center;gap:4px}",
        ".ph span{font-size:11px;color:#aaa}",
        ".src{border-color:#c45c26}.pending{border-color:#d4a017}.rejected{border-color:#b33}",
        ".comparable,.confirmed{border-color:#2a7}.meta{font-size:12px;line-height:1.45;overflow-wrap:anywhere}",
        ".now{font-size:15px;font-weight:700;line-height:1.3}",
        ".was{font-size:12px;color:#888;margin-top:2px}",
        ".was s{color:#888}",
        ".item.pick{outline:2px solid #5b4cdb;background:#f6f5fe}",
        ".banner{background:#f6f5fe;border:1px solid #cfc8f5;border-radius:8px;padding:10px 12px;margin:8px 0 12px}",
        ".banner.watch{background:#fdf4e3;border-color:#ead7a4}",
        ".warn{color:#a3541f}",
        "a{color:#06c}",
        "</style></head><body>",
        f"<h1>对款板 · {html.escape(keyword)}</h1>",
        f"<p>采集 {html.escape(collected_at)}。图来自搜索缩略图，不是详情主图；不能据此自动确认同款。</p>",
        "<p class=meta>卡片折行展示，不再靠横向滚动。推荐样品只在无条件单一价里选；待核不能铺货。</p>",
    ]
    blocks.append('<table class="summary"><thead><tr>'
                  "<th>货源</th><th>货源价</th><th>结论</th><th>可比样本</th><th>推荐样品</th>"
                  "</tr></thead><tbody>")
    for row in build_summary_rows(cards):
        if row.get("sample_role"):
            sample_cell = (
                f"{html.escape(sample_role_label(row['sample_role']))} "
                f"{html.escape(str(row.get('sample_platform') or ''))} "
                f"{html.escape(str(row.get('sample_price') or ''))} "
                f"{html.escape(_clip(row.get('sample_title'), 18))}"
            )
        else:
            sample_cell = "无可用无条件价"
        blocks.append(
            "<tr>"
            f"<td>{html.escape(str(row.get('source_title') or ''))}</td>"
            f"<td>{html.escape(str(row.get('source_price') or '未知'))}</td>"
            f"<td>{html.escape(str(row.get('verdict') or '未判定'))}</td>"
            f"<td>{html.escape(str(row.get('comparable_samples') or 0))}</td>"
            f"<td>{sample_cell}</td>"
            "</tr>"
        )
    blocks.append("</tbody></table>")
    for card in cards:
        source = card.get("source_offer") or {}
        band = card.get("price_band") or {}
        sample = card.get("listing_sample") or listing_sample(card)
        blocks.append('<div class="card">')
        blocks.append(f"<h2>{html.escape(str(card.get('label') or '候选'))}</h2>")
        if sample:
            kind = "banner" if sample.get("can_list") else "banner watch"
            blocks.append(
                f'<div class="{kind}"><b>{html.escape(sample_role_label(sample.get("role")))}</b> '
                f'{html.escape(str(sample.get("platform") or ""))} '
                f'{html.escape(str(sample.get("price_raw") or sample.get("price_value") or ""))} '
                f'{html.escape(str(sample.get("title") or ""))}'
                f'<div class="meta">{html.escape(str(sample.get("note") or ""))}</div></div>'
            )
        else:
            blocks.append('<p class="meta">无可用无条件价，不推荐铺货样品。</p>')
        if band.get("samples"):
            blocks.append(
                f'<p class="meta">可用样本 {band["samples"]} 条；P25 {html.escape(str(band["p25"]))} '
                f'/ 中位 {html.escape(str(band["median"]))} / P75 {html.escape(str(band["p75"]))}'
                '｜口径：' + html.escape(str(band.get("rule") or "")) + '</p>'
            )
        else:
            blocks.append('<p class="meta">无可用下游样本（待核、冲突、带条件、区间价不计入）</p>')
        if band.get("excluded"):
            excluded = "；".join(f"{reason} {count} 条" for reason, count in band["excluded"].items())
            blocks.append(f'<p class="meta">已排除：{html.escape(excluded)}</p>')
        blocks.append('<div class="grid">')
        src_title = str(source.get("title") or "货源")
        blocks.append(
            f'<div class="item src"><div class="meta"><b>货源</b></div>'
            f'{price_html(source)}'
            f'{_img_tag(source.get("image_url"), src_title)}'
            f'<div class="meta">{html.escape(src_title)}</div>'
            f'<div class="meta"><a href="{html.escape(str(source.get("url") or ""), quote=True)}"'
            f' target="_blank" rel="noreferrer">打开货源</a></div></div>'
        )
        sample_key = (
            str(sample.get("platform") or ""), str(sample.get("item_id") or "")
        ) if sample else None
        for target in card.get("targets") or []:
            status = str((target.get("match") or {}).get("status") or "unknown")
            title = str(target.get("title") or "")
            picked = sample_key == (str(target.get("platform") or ""), str(target.get("item_id") or ""))
            notes = []
            if target.get("price_conditions"):
                notes.append(explain_price_condition(target["price_conditions"]) or "")
            if target.get("price_high") is not None:
                notes.append(f"区间：{target.get('price_raw')}")
            if picked:
                notes.append("本次推荐样品")
            note = ""
            if notes:
                note = f'<div class="meta warn">{html.escape("；".join(notes))}</div>'
            klass = f"item {html.escape(status)}" + (" pick" if picked else "")
            blocks.append(
                f'<div class="{klass}"><div class="meta"><b>'
                f'{html.escape(status)}</b></div>{price_html(target)}'
                f'{_img_tag(target.get("image_url"), title)}'
                f'<div class="meta">{html.escape(title)}</div>{note}'
                f'<div class="meta"><a href="{html.escape(str(target.get("url") or ""), quote=True)}"'
                f' target="_blank" rel="noreferrer">打开对照</a></div></div>'
            )
        blocks.append("</div></div>")
    blocks.append("</body></html>")
    return "\n".join(blocks)


CHANGES_SCHEMA = "wfq.changes.v1"


def write_report(path: Path, content: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def build_changes(*, source_command: str, collected_at: str, dates: list[str],
                  thresholds: dict, items: list[dict], note: str,
                  suppressed: int = 0) -> dict:
    """One change-check payload shared by the terminal output and the frontend.

    `items` are already-computed differences or alerts. Nothing here infers a
    trend: a single snapshot produces an empty list plus an explicit note.
    """
    return {
        "schema": CHANGES_SCHEMA,
        "source_command": source_command,
        "collected_at": collected_at,
        "dates": dates,
        "thresholds": thresholds,
        "items": items,
        "suppressed": suppressed,
        "note": note,
        "disclaimer": ("变化只说明本次采样与上次不同，不等于市场涨跌；"
                       "同样的价格在不同 SKU 上不构成买卖信号。"),
    }


def write_changes(payload: dict, changes_dir: Path | None = None,
                  frontend_path: Path | None = None) -> Path:
    """Write the change check to output/ and to the frontend public folder."""
    if payload.get("schema") != CHANGES_SCHEMA:
        raise ValueError("changes schema mismatch")
    body = json.dumps(payload, ensure_ascii=False, indent=2)
    path = write_report((changes_dir or _CHANGES_DIR) / "latest.json", body)
    write_report(frontend_path or _FRONTEND_CHANGES, body)
    return path


UI_SCHEMA = "wfq.ui.v1"
MATCH_LEGEND = {
    "pending": "缺规格，未算差价，只供看图待核",
    "rejected": "规格冲突，判定不是同款",
    "comparable": "规格对得上，可算情景价，仍未经人工确认",
    "confirmed": "人工确认同款",
}
_ROOT = Path(__file__).resolve().parents[1]
_RUNS_DIR = _ROOT / "output" / "runs"
_FRONTEND_LATEST = _ROOT / "frontend" / "public" / "latest-run.json"
_FRONTEND_RUNS = _ROOT / "frontend" / "public" / "runs"
_CHANGES_DIR = _ROOT / "output" / "changes"
_FRONTEND_CHANGES = _ROOT / "frontend" / "public" / "changes.json"


def match_counts(cards: list[dict]) -> dict[str, int]:
    counts = {"pending": 0, "rejected": 0, "comparable": 0, "confirmed": 0, "unknown": 0}
    for card in cards:
        for target in card.get("targets") or []:
            status = str((target.get("match") or {}).get("status") or "unknown")
            counts[status] = counts.get(status, 0) + 1
    return counts


def build_ui_run(*, kind: str, run_id: str, keyword: str, collected_at: str,
                 cards: list[dict], artifacts: dict, source: str | None = None,
                 platforms: list[str] | None = None,
                 downstream_keyword: str | None = None) -> dict:
    counts = match_counts(cards)
    quoted = any((card.get("scenarios") or []) for card in cards)
    headline = (cards[0].get("conclusion") if cards else None) or "暂无候选"
    return {
        "schema": UI_SCHEMA,
        "kind": kind,
        "id": run_id,
        "keyword": keyword,
        "downstream_keyword": downstream_keyword,
        "collected_at": collected_at,
        "source": source,
        "platforms": platforms or [],
        "headline": headline,
        "quoted": quoted,
        "match_counts": counts,
        "legend": MATCH_LEGEND,
        "artifacts": artifacts,
        "summary": build_summary_rows(cards),
        "cards": cards,
        "disclaimer": "搜索缩略图仅供人工对款；pending 未算差价；confirmed 只能人工给出。",
    }


def frontend_paths() -> tuple[Path, Path]:
    """(runs dir, latest file) for the frontend, so tools do not duplicate the paths."""
    return _FRONTEND_RUNS, _FRONTEND_LATEST


def _merge_index(entry: dict, index_path: Path, limit: int = 30) -> None:
    """Insert or move one run to the front of an index file."""
    index: list = []
    if index_path.exists():
        try:
            loaded = json.loads(index_path.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                index = [row for row in loaded if isinstance(row, dict)]
        except (OSError, ValueError):
            index = []
    index = [row for row in index if row.get("id") != entry["id"]]
    index.insert(0, entry)
    write_report(index_path, json.dumps(index[:limit], ensure_ascii=False, indent=2))


def write_ui_run(payload: dict, runs_dir: Path | None = None,
                 frontend_latest: Path | None = None,
                 mirror_frontend: bool = False) -> Path:
    """Persist one UI run.

    Durable record first. The frontend is written only on an explicit request:
    either `mirror_frontend=True` (a real scan or an explicit publish) or an
    explicit `frontend_latest` path. Global frontend paths are never touched
    implicitly, otherwise a temporary run ends up in the page's run list.
    """
    if payload.get("schema") != UI_SCHEMA:
        raise ValueError("ui run schema mismatch")
    runs_dir = runs_dir or _RUNS_DIR
    runs_dir.mkdir(parents=True, exist_ok=True)
    body = json.dumps(payload, ensure_ascii=False, indent=2)
    run_path = write_report(runs_dir / f"{payload['id']}.json", body)
    write_report(runs_dir / "latest.json", body)
    entry = {
        "id": payload["id"], "kind": payload.get("kind"),
        "keyword": payload.get("keyword"), "collected_at": payload.get("collected_at"),
        "quoted": payload.get("quoted"), "match_counts": payload.get("match_counts"),
        # Enough for a picker to describe a run without loading the whole file.
        "headline": payload.get("headline"), "data_kind": payload.get("data_kind") or "scraped",
        "cards": len(payload.get("cards") or []),
        "file": f"{payload['id']}.json",
    }
    _merge_index(entry, runs_dir / "index.json")
    if mirror_frontend:
        mirror_runs, mirror_latest = frontend_paths()
        write_report(frontend_latest or mirror_latest, body)
        mirror_runs.mkdir(parents=True, exist_ok=True)
        write_report(mirror_runs / entry["file"], body)
        _merge_index(entry, mirror_runs / "index.json")
    elif frontend_latest is not None:
        write_report(frontend_latest, body)
    return run_path
