from __future__ import annotations

import argparse
import json
import re
import sys
import time
import uuid
from datetime import datetime, timedelta, timezone
from decimal import Decimal
from pathlib import Path

from wangfengqi import matches as match_store
from wangfengqi import packs, policy, providers, sessions
from wangfengqi import dataset as dataset_input
from wangfengqi import dataset_analysis
from wangfengqi import watch as watch_module
from wangfengqi.matching import (NO_QUOTE_BASIS, NO_QUOTE_CONCLUSION, QUOTE_STATUSES,
                                extract_specs, grade_match, price_band_targets,
                                quote_targets, refine_downstream_keyword)
from wangfengqi.pricing import (FULFILMENT_DROPSHIP, FULFILMENT_SELF_STOCK, Assumptions,
                                money, scenario)
from wangfengqi.reports import (attach_listing_samples, build_compare_html, build_changes,
                                build_evidence_card, build_price_band, build_summary_table,
                                build_ui_run, price_stats, sample_role_label,
                                summarize_platform, write_changes, write_report, write_ui_run)
from wangfengqi.status import MatchStatus, TaskStatus
from wangfengqi.store import (connect, distinct_dates, fetch, finish_run, overall_status,
                              record_tasks, start_run, upsert_many)

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "output"
DB_PATH = ROOT / "data" / "local.sqlite3"
DATASET_ROOT = ROOT / "data" / "input"
DATASET_OUTPUT = OUTPUT / "datasets"
EXAMPLES = ROOT / "examples"
CONFIG_PATH = ROOT / "config" / "example.json"
TZ = timezone(timedelta(hours=8))

SUPPORTED_DOWNSTREAM = ("taobao", "jd")
# docs/12: a round of browser requests must stay small. Detail fetches are capped
# rather than trusted to the caller, and every one of them sleeps 2 seconds.
MAX_DETAIL_FETCHES = 3
# A detail fetch follows a search on the same platform, so it lands inside that
# platform's minimum interval. Waiting is allowed; skipping the limiter is not.
DETAIL_WAIT_BUDGET_SECONDS = 30


def _respect_interval(site: str, budget: int = DETAIL_WAIT_BUDGET_SECONDS) -> None:
    """Wait out a platform's remaining minimum interval before a follow-up request.

    The local limiter refuses instead of waiting, which would make `--detail`
    useless: the search on the same platform just consumed the slot. This waits the
    exact remaining time up to a bounded budget and says so, rather than raising
    the interval, lowering it, or retrying a refusal.
    """
    if not site:
        return
    decision = policy.check(site)
    if decision.allowed:
        return
    wait = int(decision.wait_seconds)
    if wait <= 0 or wait > budget:
        return
    print(f"     等待 {wait} 秒以满足 {site} 最小请求间隔（不跳过限速）。")
    time.sleep(wait + 1)


def _setup_stdio() -> None:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


def now() -> datetime:
    return datetime.now(TZ)


def load_platform_roles() -> dict:
    """Platform roles from config. Any platform may be source or destination."""
    default = {
        "1688": {"source_mode": "wholesale", "label": "批发/工厂",
                 "dropship_eligible": True,
                 "cost_note": "采购价为代发或批发报价，供应商可直发。"},
        "taobao": {"source_mode": "retail", "label": "零售", "dropship_eligible": False,
                   "cost_note": "采购价为买家实付价（含券），需自持库存后转寄。"},
        "jd": {"source_mode": "retail", "label": "零售", "dropship_eligible": False,
               "cost_note": "采购价为买家实付价（含券），需自持库存后转寄。"},
    }
    if not CONFIG_PATH.exists():
        return default
    data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    roles = dict(default)
    for key, value in (data.get("platform_roles") or {}).items():
        if key == "note" or not isinstance(value, dict):
            continue
        merged = dict(roles.get(key, {}))
        merged.update(value)
        roles[key] = merged
    return roles


def resolve_platforms(platforms: list[str]) -> tuple[list[str], dict[str, str], list[str]]:
    """Replace policy-blocked platforms with their public price sources.

    Returns (resolved_platforms, proxy_labels, skipped_platforms).
    proxy_labels maps a source platform to the platform it stands in for.
    """
    resolved: list[str] = []
    proxy_labels: dict[str, str] = {}
    skipped: list[str] = []

    def add(name: str, represents: str | None = None) -> None:
        if name not in resolved:
            resolved.append(name)
        if represents:
            proxy_labels[name] = represents

    for platform_name in platforms:
        current = policy.mode(platform_name)
        if current not in (policy.AUTOMATION_BLOCKED, policy.AUTOMATION_MANUAL_ONLY):
            add(platform_name)
            continue
        proxies = policy.price_sources_for(platform_name)
        usable = [src for src in proxies if policy.mode(src) == policy.AUTOMATION_ALLOWED]
        if usable:
            print(f"提示：{platform_name} 按策略不直接访问，改用公开查价源 "
                  f"{'/'.join(usable)}（标为「{platform_name} 经公开源」）")
            for src in usable:
                add(src, platform_name)
        else:
            print(f"提示：{platform_name} 按策略不访问且无可用替代源，已跳过。")
            skipped.append(platform_name)
    return resolved, proxy_labels, skipped


def load_assumptions() -> Assumptions:
    if not CONFIG_PATH.exists():
        return Assumptions.from_dict({
            "platform_fee_rate": 0.06, "packaging_cost": 1.0,
            "after_sales_reserve_rate": 0.07, "other_variable_cost": 1.5,
            "target_contribution": 5.0,
        })
    data = json.loads(CONFIG_PATH.read_text(encoding="utf-8"))
    return Assumptions.from_dict(data["assumptions"])


# ---------------------------------------------------------------- source

def cmd_source_doctor() -> int:
    text, error, code = _doctor()
    print(text)
    if error:
        print(f"\n错误：{error}", file=sys.stderr)
    return code


def _doctor() -> tuple[str, str | None, int]:
    from wangfengqi.bridge import EXTENSION_DIR, doctor_text, extension_connected
    text = doctor_text()
    connected = extension_connected(text)
    text = text + f"\n\n扩展目录：{EXTENSION_DIR}\n浏览器桥：{'已连接' if connected else '未连接'}"
    bound = sessions.check_binding("1688")
    text += f"\n1688 标签绑定：{'有效' if bound.ready else '未就绪'}\n{bound.message}"
    text += "\n注意：扩展连通 ≠ 标签绑定 ≠ 登录有效；doctor 不执行搜索。"
    return text, None, 0 if connected else 2


def cmd_source_search(keyword: str, limit: int) -> int:
    res = providers.search("1688", keyword, limit)
    _print_task(res)
    if res.items:
        for index, item in enumerate(res.items, 1):
            print(f"{index}. {item.title}")
            print(f"   id={item.item_id}  价={item.price.raw}  "
                  f"起订={item.extra.get('moq_text') or '未知'}")
            print(f"   {item.url}")
    return 0 if res.ok else 2


def _print_task(res: providers.TaskResult) -> None:
    mark = "OK " if res.ok else "!! "
    print(f"{mark}[{res.site}/{res.task}] status={res.status.value} "
          f"items={len(res.items)}/{res.count_raw}")
    if res.message:
        print(f"     {res.message[:240]}")


# ---------------------------------------------------------------- market

def cmd_market_compare(keyword: str, platforms: list[str], limit: int,
                       detail_count: int) -> int:
    run_id = f"market-{now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    started = now()
    platforms, proxy_labels, _skipped = resolve_platforms(platforms)
    results = []
    for platform in platforms:
        res = providers.search(platform, keyword, limit)
        _print_task(res)
        if platform in proxy_labels:
            print(f"     代表平台：{proxy_labels[platform]}（经公开查价源间接取得）")
        results.append(res)
        time.sleep(2)

    detail_results = []
    if detail_count > 0:
        for res in results:
            for item in res.items[:detail_count]:
                d = providers.detail(res.site, item.item_id)
                _print_task(d)
                detail_results.append(d)
                time.sleep(2)

    with connect(DB_PATH) as conn:
        start_run(conn, run_id, "market compare", {"keyword": keyword,
                  "platforms": platforms, "limit": limit}, started.isoformat())
        all_results = results + detail_results
        record_tasks(conn, run_id, all_results)
        written = upsert_many(conn, run_id, keyword, results, started)
        finish_run(conn, run_id, now().isoformat(), overall_status(results))

    print(f"\n写入快照 {written} 条；run_id={run_id}")
    _print_market_summary(keyword, started)
    failed_reasons = [f"[{r.site}] {r.message}" for r in results if not r.ok and r.message]
    if failed_reasons and not any(r.ok for r in results):
        print(f"失败原因：{'；'.join(failed_reasons)}")
    # Publish immediately: the workbench reads a JSON snapshot, not the database.
    try:
        for path in packs.refresh_pack_boards(keyword):
            print(f"已刷新管理端：{path}")
    except Exception as exc:  # a board refresh must never fail the scan
        print(f"注意：词包看板未刷新（{exc}），数据仍在快照库里。")
    return 0 if any(r.ok for r in results) else 2


def _print_market_summary(keyword: str, at: datetime) -> None:
    date_key = at.strftime("%Y-%m-%d")
    with connect(DB_PATH) as conn:
        rows = fetch(conn, date_key=date_key)
    if not rows:
        print("本日无快照。")
        return
    by_platform: dict[str, list] = {}
    for row in rows:
        if keyword and row["keyword"] and row["keyword"] != keyword:
            continue
        by_platform.setdefault(row["platform"], []).append(row)

    print(f"\n=== 价格分布（{date_key}，关键词 {keyword}）===")
    print("说明：区间价单独计数；带条件的价格不计为确定到手价。")
    for platform, items in by_platform.items():
        summary = summarize_platform(items)
        print(f"\n[{platform}] 记录 {summary['rows']} 条；"
              f"带条件 {summary['with_conditions']}；区间/多SKU {summary['range_or_multi_sku']}；"
              f"价格未知 {summary['unknown_price']}")
        for brand_status, stats in summary["by_brand_status"].items():
            label = {"recognized": "品牌", "confirmed_unbranded": "确认无品牌",
                     "unknown": "品牌未知"}.get(brand_status, brand_status)
            if stats["samples"] == 0:
                print(f"   {label}: 无可用价格")
                continue
            print(f"   {label}: n={stats['samples']} 最低 {stats['min']} / "
                  f"P25 {stats['p25']} / 中位 {stats['median']} / P75 {stats['p75']} / "
                  f"最高 {stats['max']}")
    print("\n提示：品牌未知不等于白牌；区间价未映射到 SKU，不能当成交价。")


# ---------------------------------------------------------------- hot

def cmd_hot_scan(keyword: str, limit: int) -> int:
    run_id = f"hot-{now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    started = now()
    results = []
    for site in ("xiaohongshu", "douyin"):
        res = providers.search(site, keyword, limit)
        _print_task(res)
        results.append(res)
        time.sleep(2)

    with connect(DB_PATH) as conn:
        start_run(conn, run_id, "hot scan", {"keyword": keyword, "limit": limit},
                  started.isoformat())
        record_tasks(conn, run_id, results)
        written = upsert_many(conn, run_id, keyword, results, started)
        finish_run(conn, run_id, now().isoformat(), overall_status(results))

    print(f"\n写入快照 {written} 条；run_id={run_id}")
    notes = [r for r in results if r.site == "xiaohongshu" and r.items]
    if notes:
        print("\n内容线索：")
        for item in notes[:10]:
            print(f"- {item.title}  互动={item.extra.get('likes') or '未知'}  {item.url}")
    else:
        print("\n未取得内容线索；上面各站的 status 说明原因。"
              "内容平台失败不代表需求不存在。")
    print("\n本命令只提供当前关注线索，不含历史对比，不能判断升温。")
    return 0 if any(r.ok for r in results) else 2


# ---------------------------------------------------------------- opportunity

def cmd_opportunity_scan(keyword: str, source: str, platforms: list[str], limit: int,
                         top: int, sell_price: Decimal | None,
                         fulfilment: str | None, detail: int = 0) -> int:
    assumptions = load_assumptions()
    roles = load_platform_roles()

    # The source platform itself may be policy-blocked; substitute its public price source.
    source_via = None
    if policy.mode(source) in (policy.AUTOMATION_BLOCKED, policy.AUTOMATION_MANUAL_ONLY):
        proxies = [src for src in policy.price_sources_for(source)
                   if policy.mode(src) == policy.AUTOMATION_ALLOWED]
        if not proxies:
            print(f"\n{source} 按策略禁止直接访问，且没有可用公开查价源。已停止。")
            return 2
        source_via = source
        source = proxies[0]
        print(f"\n{source_via} 按策略不直接访问，改用公开查价源 {source}。"
              f"下方价格代表 {source_via} 的价格，不是 {source} 官方页面直采。")

    source_role = roles.get(source_via or source, roles.get(source, {}))
    mode = source_role.get("source_mode", "retail" if source != "1688" else "wholesale")
    eligible_dropship = bool(source_role.get("dropship_eligible", source == "1688"))

    if fulfilment is None:
        fulfilment = FULFILMENT_DROPSHIP if eligible_dropship else FULFILMENT_SELF_STOCK
    if fulfilment == FULFILMENT_DROPSHIP and not eligible_dropship:
        print(f"\n!! {source} 是零售平台（{source_role.get('label', '未标注')}），"
              f"不应按代发建模：{source_role.get('cost_note', '')}")
        print("!! 已改用自持库存转寄（self_stock）。")
        fulfilment = FULFILMENT_SELF_STOCK

    print(f"货源平台：{source}（{source_role.get('label', '未标注')}，"
          f"source_mode={mode}）；履约：{fulfilment}")
    if platforms and source in platforms:
        platforms = [p for p in platforms if p != source]
        print(f"提示：已从出货平台中移除来源平台 {source}。")
    platforms, proxy_labels, _skipped = resolve_platforms(platforms)

    run_id = f"opp-{now().strftime('%Y%m%d-%H%M%S')}-{uuid.uuid4().hex[:6]}"
    started = now()

    upstream = providers.search(source, keyword, limit)
    _print_task(upstream)
    time.sleep(2)

    if not upstream.items:
        with connect(DB_PATH) as conn:
            start_run(conn, run_id, "opportunity scan",
                      {"keyword": keyword, "source": source, "platforms": platforms,
                       "limit": limit, "fulfilment": fulfilment},
                      started.isoformat())
            record_tasks(conn, run_id, [upstream])
            upsert_many(conn, run_id, keyword, [upstream], started)
            finish_run(conn, run_id, now().isoformat(), overall_status([upstream]))
        print("\n未取得货源，无法构建候选卡。未发下游搜索。")
        return 2

    seed = upstream.items[0]
    seed_specs = extract_specs(seed.title, seed.title_raw, seed.price.raw)
    down_kw = refine_downstream_keyword(seed.title, seed_specs, keyword)
    print(f"下游检索词：`{down_kw}`（由第一条货源标题收窄，不是原关键词 `{keyword}`；"
          f"不按每条货源加搜，避免触发最小间隔。）")

    downstream = []
    for platform in platforms:
        res = providers.search(platform, down_kw, limit)
        _print_task(res)
        downstream.append(res)
        time.sleep(2)

    with connect(DB_PATH) as conn:
        start_run(conn, run_id, "opportunity scan",
                  {"keyword": keyword, "downstream_keyword": down_kw,
                   "source": source, "platforms": platforms,
                   "limit": limit, "fulfilment": fulfilment},
                  started.isoformat())
        record_tasks(conn, run_id, [upstream] + downstream)
        upsert_many(conn, run_id, keyword, [upstream], started)
        upsert_many(conn, run_id, down_kw, downstream, started)
        finish_run(conn, run_id, now().isoformat(),
                   overall_status([upstream] + downstream))

    target_items = []
    for res in downstream:
        target_items.extend(res.items)
    if not target_items:
        print("\n未取得下游数据；只输出货源侧信息。")

    cards = []
    try:
        known_matches = match_store.load()
    except match_store.MatchError as exc:
        print(f"!! {exc}")
        print("!! 本次不套用人工确认记录，也不会改写该文件。")
        known_matches = {}
    for offer in upstream.items[:top]:
        cards.append(_build_candidate(keyword, offer, target_items, assumptions,
                                      sell_price, source, fulfilment, source_role,
                                      source_via=source_via,
                                      downstream_keyword=down_kw,
                                      known_matches=known_matches))

    detail_results: list = []
    if detail > 0:
        detail_results = _attach_details(cards, upstream.items, detail)
        if detail_results:
            # Detail tasks are recorded after the search write so a failed detail page
            # is auditable instead of disappearing (docs/03 section 4).
            with connect(DB_PATH) as conn:
                record_tasks(conn, run_id, detail_results)
                finish_run(conn, run_id, now().isoformat(),
                           overall_status([upstream] + downstream + detail_results))
            failed = [result for result in detail_results if not result.ok]
            if failed:
                print(f"注意：{len(failed)} 个详情任务未成功，原因已记入 site_tasks；"
                      "详情失败不影响搜索结果的结论。")

    attach_listing_samples(cards)
    reports_dir = OUTPUT / "opportunities"
    stamp = started.strftime("%Y%m%d-%H%M%S")
    summary = build_summary_table(cards)
    body = [f"# 候选证据卡（{keyword}，{started.isoformat()}）", "",
            "> 假设情景，不是实测利润。匹配未确认时不可据此上架。", "",
            "## 概要", "", summary, ""]
    for card in cards:
        body.append(build_evidence_card(card))
    md_path = write_report(reports_dir / f"opportunity-{stamp}.md", "\n".join(body))
    json_path = write_report(
        reports_dir / f"opportunity-{stamp}.json",
        json.dumps(cards, ensure_ascii=False, indent=2))
    html_path = write_report(
        reports_dir / f"opportunity-{stamp}.compare.html",
        build_compare_html(keyword, started.isoformat(), cards))
    ui_payload = build_ui_run(
        kind="opportunity", run_id=f"opportunity-{stamp}", keyword=keyword,
        collected_at=started.isoformat(), cards=cards,
        artifacts={"md": str(md_path), "json": str(json_path), "compare_html": str(html_path)},
        source=source, platforms=platforms, downstream_keyword=down_kw,
    )
    ui_path = write_ui_run(ui_payload, mirror_frontend=True)
    print("\n=== 概要 ===")
    print(summary)
    print()
    for index, card in enumerate(cards, 1):
        sample = card.get("listing_sample")
        if not sample:
            print(f"{index}. 无可用无条件价，不推荐铺货样品")
            continue
        title = (sample.get("title") or "")[:40]
        print(
            f"{index}. {sample_role_label(sample.get('role'))} | "
            f"{sample.get('platform')} {sample.get('price_raw') or sample.get('price_value')} | {title}"
        )
        if sample.get("note"):
            print(f"   {sample['note']}")
    print(f"\n报告：{md_path}")
    print(f"结构化：{json_path}")
    print(f"对款板：{html_path}")
    print(f"界面数据：{ui_path}")
    print(f"前端最新：{ui_path.parent / 'latest.json'}")
    print("证据卡正文已写入 md，终端不再刷标题。")
    return 0


def _detail_payload(result: providers.TaskResult) -> dict | None:
    """Flatten a detail task into evidence fields. Never invents a value."""
    if not result.ok or not result.items:
        return {"status": result.status.value, "message": (result.message or "")[:200]}
    item = result.items[0]
    extra = item.extra or {}
    images = []
    for raw in [extra.get("image_url"), *(extra.get("main_images") or [])]:
        url = providers._public_image_url({"image_url": raw})
        if url and url not in images:
            images.append(url)
    return {
        "status": result.status.value,
        "price_raw": item.price.raw,
        "price_value": None if item.price.value is None else money(item.price.value),
        "price_high": None if item.price.value_high is None else money(item.price.value_high),
        "price_status": item.price.status.value,
        "price_conditions": item.price.conditions,
        "images": images[:6],
        "fields": extra.get("fields") or {},
        "note": "详情页价格可能仍未绑定颜色尺码 SKU；区间价不当成交价。",
    }


def _attach_details(cards: list[dict], offers: list, detail: int) -> list:
    """Fetch a capped number of detail pages for images and SKU price evidence.

    docs/12 warns that the local limiter cannot see IP-level volume, so the cap
    is enforced here and each request is spaced out rather than batched.
    Returns the TaskResults so the caller can record them like any other task:
    a failed detail page must leave a trace, not vanish.
    """
    capped = min(detail, MAX_DETAIL_FETCHES)
    results: list = []
    if detail > MAX_DETAIL_FETCHES:
        print(f"提示：详情请求数已从 {detail} 收到 {MAX_DETAIL_FETCHES}，"
              f"单轮不对同一平台发过多请求。")
    if not cards:
        return results
    card = cards[0]
    source = card.get("source_offer") or {}
    print(f"\n拉取详情（最多 {capped} 个，每次间隔 2 秒，图片仅作人工对款）：")
    _respect_interval(source.get("platform") or "1688")
    source_result = providers.detail(source.get("platform") or "1688", source.get("item_id") or "")
    results.append(source_result)
    _print_task(source_result)
    payload = _detail_payload(source_result)
    if payload:
        source["detail"] = payload
        card["source_offer"] = source
        print(f"     货源详情：{payload.get('price_raw') or '价格未取到'}；"
              f"图片 {len(payload.get('images') or [])} 张")
    time.sleep(2)

    fetched = 0
    for target in card.get("targets") or []:
        if fetched >= capped:
            break
        status = (target.get("match") or {}).get("status")
        if status not in ("comparable", "confirmed"):
            continue
        _respect_interval(target.get("platform") or "")
        result = providers.detail(target.get("platform") or "", target.get("item_id") or "")
        results.append(result)
        _print_task(result)
        payload = _detail_payload(result)
        if payload:
            target["detail"] = payload
            print(f"     {target.get('platform')} {target.get('item_id')}："
                  f"{payload.get('price_raw') or '价格未取到'}；"
                  f"图片 {len(payload.get('images') or [])} 张")
        fetched += 1
        time.sleep(2)
    if not fetched:
        print("     没有 comparable/confirmed 对照可拉详情；只取了货源页。")
    return results


def _build_candidate(keyword: str, offer, targets, assumptions: Assumptions,
                     sell_price: Decimal | None, source: str,
                     fulfilment: str, source_role: dict,
                     source_via: str | None = None,
                     downstream_keyword: str | None = None,
                     known_matches: dict | None = None) -> dict:
    offer_specs = extract_specs(offer.title, offer.title_raw, offer.price.raw)
    graded = []
    overrides: dict[tuple, dict] = {}
    for target in targets:
        target_specs = extract_specs(target.title, target.title_raw)
        verdict = grade_match(offer_specs, target_specs)
        override = match_store.lookup(known_matches, offer.platform, offer.item_id,
                                      target.platform, target.item_id)
        if override:
            verdict = match_store.apply_verdict(verdict, override)
            overrides[(target.platform, target.item_id)] = override
        graded.append((target, verdict))

    # Two separate gates: matching level, then price evidence. A comparable
    # listing with a coupon or unbound SKU range must not set the market band.
    usable = quote_targets(graded)
    band_targets, price_excluded = price_band_targets(graded)
    pending = [t for t, v in graded if v.status == MatchStatus.PENDING]

    values = [t.price.value for t in band_targets if t.price.value is not None]
    stats = price_stats(values) if values else {"samples": 0}
    price_band = build_price_band(values, price_excluded)

    if sell_price is not None:
        price_candidates = [sell_price]
        price_basis = "命令指定"
    elif "p25" in stats:
        # Deduplicate: with one or two samples p25 and median are the same price, and
        # repeating the same scenario twice only adds noise.
        price_candidates = [Decimal(stats["p25"]), Decimal(stats["median"])]
        price_candidates = list(dict.fromkeys(price_candidates))
        price_basis = "下游可比样本分位价"
    else:
        price_candidates = []
        price_basis = NO_QUOTE_BASIS if not usable else "无可用下游价格"

    scenarios = []
    max_cac_values: list[Decimal] = []
    purchase_options = [p for p in (offer.price.value, offer.price.value_high) if p is not None]
    shipping = assumptions.default_shipping_cost
    for sell in price_candidates:
        for purchase in purchase_options:
            result = scenario(sell, purchase, shipping, assumptions, fulfilment=fulfilment)
            max_cac_values.append(result.max_cac)
            scenarios.append({
                "case": f"售价 ¥{money(sell)} / 采购 ¥{money(purchase)}",
                "sell_price": money(sell),
                "purchase": money(purchase),
                "source_shipping": money(result.source_shipping),
                "reship": money(result.reship),
                "contribution_before_cac": money(result.contribution_before_cac),
                "max_cac": money(result.max_cac),
                "verdict": "有空间" if result.max_cac > 0 else "无空间",
            })

    if not scenarios:
        conclusion = NO_QUOTE_CONCLUSION if not usable else "缺少可售价格或采购成本，暂不测算。"
    elif not usable:
        conclusion = ("下游没有 comparable/confirmed 同款；售价为命令指定，仅情景。"
                      "pending/rejected 不进入售价分位。")
    else:
        # Compare Decimals, never the formatted strings: "10.86" < "9.86" as text.
        best = max(max_cac_values)
        worst = min(max_cac_values)
        if best <= 0:
            conclusion = (f"按当前假设没有空间：即使不投推广，可承受获客成本也只有 "
                          f"{money(worst)} ~ {money(best)} 元。先降采购价或运费，"
                          "否则不建议上架。")
        else:
            conclusion = (f"可承受获客区间 {money(worst)} ~ {money(best)} 元（假设情景）。"
                          "需确认 SKU、运费与到手条件后才可评估。")

    # docs/02 section 6 asks for one of four verdicts instead of a free-form claim.
    if not usable or not scenarios or not price_band.get("samples"):
        verdict = "待补数据"
    elif max(max_cac_values) <= 0:
        verdict = "暂不考虑"
    elif all(v.status == MatchStatus.CONFIRMED for _, v in graded if v.status in QUOTE_STATUSES):
        verdict = "待小量试卖"
    else:
        verdict = "待验样"
    if fulfilment == FULFILMENT_SELF_STOCK:
        conclusion += ("本卡按自持库存转寄建模：需先垫资收货，"
                       "且已计入二次运费；不适用于零售平台直接代发。")

    return {
        "label": f"{offer.title}"[:60],
        "keyword": keyword,
        "downstream_keyword": downstream_keyword or keyword,
        "collected_at": now().isoformat(),
        "sourcing": {
            "source_platform": source,
            "represents_platform": source_via,
            "source_role": source_role.get("label", "未标注"),
            "source_mode": source_role.get("source_mode", "unknown"),
            "fulfilment": fulfilment,
            "cost_note": source_role.get("cost_note", ""),
        },
        "source_offer": {
            "platform": offer.platform,
            "item_id": offer.item_id,
            "title": offer.title,
            "url": offer.url,
            "image_url": (offer.extra or {}).get("image_url"),
            "price_raw": offer.price.raw,
            "price_value": None if offer.price.value is None else money(offer.price.value),
            "price_high": None if offer.price.value_high is None else money(offer.price.value_high),
            "price_list": None if offer.price.list_price is None else money(offer.price.list_price),
            "price_conditions": offer.price.conditions,
            "price_status": offer.price.status.value,
            "moq_text": (offer.extra or {}).get("moq_text"),
            "sales_raw": offer.sales.raw,
            "price_samples": {"samples": 0} if not values else stats,
            "seller": offer.seller,
            "specs": offer_specs.as_dict(),
        },
        "price_band": price_band,
        "targets": [
            {
                "platform": t.platform,
                "item_id": t.item_id,
                "title": t.title,
                "url": t.url,
                "image_url": (t.extra or {}).get("image_url"),
                "price_raw": t.price.raw,
                "price_value": None if t.price.value is None else money(t.price.value),
                "price_high": None if t.price.value_high is None else money(t.price.value_high),
                "price_list": None if t.price.list_price is None else money(t.price.list_price),
                "price_conditions": t.price.conditions,
                "price_status": t.price.status.value,
                "match": {"status": v.status.value, "reasons": v.reasons,
                          "conflicts": v.conflicts, "unknown": v.unknown},
                "human": {
                    "status": overrides[(t.platform, t.item_id)]["status"],
                    "reason": overrides[(t.platform, t.item_id)].get("reason") or "",
                    "confirmed_at": overrides[(t.platform, t.item_id)].get("confirmed_at"),
                } if (t.platform, t.item_id) in overrides else None,
            }
            for t, v in graded
        ],
        "assumptions": {
            "platform_fee_rate": str(assumptions.platform_fee_rate),
            "packaging_cost": str(assumptions.packaging_cost),
            "after_sales_reserve_rate": str(assumptions.after_sales_reserve_rate),
            "other_variable_cost": str(assumptions.other_variable_cost),
            "target_contribution": str(assumptions.target_contribution),
            "source_shipping_cost": f"{shipping}（占位，未核实）",
            "reship_cost": str(assumptions.reship_cost),
            "fee_basis": "平台费与售后准备按售价计提",
            "rounding": "逐项四舍五入到分",
            "sell_price_basis": price_basis,
        },
        "scenarios": scenarios,
        "verdict": verdict,
        "conclusion": conclusion,
    }


# ---------------------------------------------------------------- match

def cmd_match(action: str, source_platform: str | None, source_item_id: str | None,
              target_platform: str | None, target_item_id: str | None,
              status: str | None, reason: str, file: str | None) -> int:
    """Human same-product confirmation. `confirmed` is reachable no other way."""
    try:
        if action == "list":
            store = match_store.load()
            records = ([record for record in store.values()
                        if not source_item_id or str(record.get("source_item_id")) == source_item_id]
                       if source_item_id else list(store.values()))
            if not records:
                print("还没有人工确认记录。用 match set 标记同款或排除。")
                return 0
            print(f"人工确认记录 {len(records)} 条（confirmed 只能由人给出）：")
            for record in sorted(records, key=lambda r: str(r.get("confirmed_at")), reverse=True):
                print(f"- [{record.get('status')}] {record.get('source_platform')}"
                      f":{record.get('source_item_id')} → {record.get('target_platform')}"
                      f":{record.get('target_item_id')}  {record.get('reason') or '无理由'}"
                      f"  {record.get('confirmed_at')}")
            return 0
        if action == "import":
            if not file:
                print("请用 --file 指定 matches.csv。")
                return 2
            imported, skipped = match_store.import_csv(Path(file))
            print(f"已导入人工确认 {imported} 条；跳过 {skipped} 条不完整行。"
                  f"（含 confirmed/rejected/pending，均视为人工决定）")
            return 0
        if action == "forget":
            if not all((source_platform, source_item_id, target_platform, target_item_id)):
                print("forget 需要 --source-platform/--source-item-id/--target-platform/--target-item-id。")
                return 2
            removed = match_store.forget(source_platform, source_item_id,
                                         target_platform, target_item_id)
            print("已删除该条人工确认。" if removed else "没有找到这条人工确认记录。")
            return 0
        if not all((source_platform, source_item_id, target_platform, target_item_id, status)):
            print("set 需要 --source-platform/--source-item-id/--target-platform/"
                  "--target-item-id/--status。")
            return 2
        record = match_store.set_match(source_platform, source_item_id, target_platform,
                                      target_item_id, status, reason)
    except match_store.MatchError as exc:
        print(f"!! {exc}")
        return 2
    print(f"已记录人工决定：{record['status']}；理由：{record['reason'] or '未填写'}。")
    print("下次 opportunity scan 会套用这条记录，人工排除不会被规则自动改回。")
    return 0


# ---------------------------------------------------------------- dataset

def _dataset_dirs(name: str) -> tuple[Path, Path]:
    """Input and output directory for one dataset name.

    A bundled example (`examples/<name>`) is used when the files have not been
    copied into `data/input/<name>` yet, so `analyze synthetic` works out of the box.
    """
    candidate = DATASET_ROOT / name
    bundled = EXAMPLES / name
    source = candidate if (candidate / "sources.csv").exists() else (
        bundled if (bundled / "sources.csv").exists() else candidate)
    output = DATASET_OUTPUT / name
    return source, output


def cmd_dataset_import(name: str, sources: str | None, listings: str | None,
                       matches_file: str | None, template: bool) -> int:
    """Validate CSV inputs and copy them into the dataset folder."""
    target = DATASET_ROOT / name
    target.mkdir(parents=True, exist_ok=True)
    if template:
        written = dataset_input.write_template(target)
        for path in written:
            print(f"已写模板：{path}")
        print("填完后再跑 import（不带 --template）做校验。")
        return 0
    for role, given in (("sources", sources), ("listings", listings), ("matches", matches_file)):
        if not given:
            continue
        source = Path(given)
        if not source.exists():
            print(f"!! 找不到 {role} 文件：{source}")
            return 2
        (target / f"{role}.csv").write_text(source.read_text(encoding="utf-8-sig"),
                                            encoding="utf-8-sig")
    try:
        dataset = dataset_input.load(target, name)
    except dataset_input.DatasetError as exc:
        print(f"!! {exc}")
        return 2
    print(f"数据集 {name}：货源 {len(dataset.sources)} 条、报价 {len(dataset.listings)} 条、"
          f"人工关系 {len(dataset.matches)} 条；数据性质 {dataset.data_kind}。")
    for note in dataset.notes:
        print(f"   {note}")
    print(f"目录：{target}")
    return 0


def cmd_dataset_analyze(name: str, source_platform: str, sell_price: Decimal | None,
                        keyword: str | None, top: int, snapshot: bool,
                        publish: bool) -> int:
    source_dir, output_dir = _dataset_dirs(name)
    try:
        dataset = dataset_input.load(source_dir, name)
    except dataset_input.DatasetError as exc:
        print(f"!! {exc}")
        return 2
    if publish and dataset.data_kind != "real":
        print("!! 模拟数据不发布到前端；否则会被人当成真实机会。"
              "请用真实数据集，或用 dataset export 只查看报告。")
        return 2
    try:
        analysis = dataset_analysis.analyze(
            dataset, load_assumptions(), source_platform=source_platform,
            sell_price=sell_price, keyword=keyword, top=top)
    except dataset_input.DatasetError as exc:
        print(f"!! {exc}")
        return 2
    started = now().isoformat()
    paths = dataset_analysis.write_outputs(analysis, output_dir, started)
    print(f"数据集分析完成（{dataset.data_kind}）；输入：{source_dir}")
    for note in analysis["notes"]:
        print(f"   注意：{note}")
    for card in analysis["cards"]:
        band = card.get("price_band") or {}
        print(f"- {card['dataset']['source_id']} [{card['verdict']}] "
              f"可用样本 {band.get('samples', 0)} 条；{card['conclusion'][:60]}")
    for label, path in paths.items():
        print(f"{label}：{path}")
    if snapshot:
        print(f"快照：{dataset_analysis.snapshot(analysis, output_dir, started)}")
    if publish:
        print(f"已发布到前端最新结果：{dataset_analysis.publish_to_frontend(analysis, started)}")
    return 0


def cmd_dataset_show(name: str, source_id: str) -> int:
    _, output_dir = _dataset_dirs(name)
    report = output_dir / "report.json"
    if not report.exists():
        print(f"还没有分析结果：{report}。先跑 analyze --dataset {name}。")
        return 2
    cards = json.loads(report.read_text(encoding="utf-8"))
    matched = [card for card in cards
               if (card.get("dataset") or {}).get("source_id") == source_id]
    if not matched:
        print(f"数据集中没有 source_id={source_id} 的候选。")
        return 2
    for card in matched:
        print(build_evidence_card(card))
    return 0


def cmd_dataset_export(name: str, target: str | None, fmt: str) -> int:
    _, output_dir = _dataset_dirs(name)
    source = output_dir / ("report.md" if fmt == "markdown" else "report.json")
    if not source.exists():
        print(f"还没有可导出的报告：{source}。先跑 analyze。")
        return 2
    destination = Path(target) if target else source
    if target:
        write_report(destination, source.read_text(encoding="utf-8"))
    print(f"已导出（{fmt}）：{destination}")
    print("口径：标价不等于成交价；未知成本不会当成 0；模拟数据已标注。")
    return 0


def cmd_demo() -> int:
    """Offline synthetic demo. No browser, no network, no account."""
    demo_dir = EXAMPLES / "synthetic"
    if not demo_dir.exists():
        print(f"!! 找不到模拟样例目录：{demo_dir}")
        return 2
    try:
        dataset = dataset_input.load(demo_dir, "synthetic")
        analysis = dataset_analysis.analyze(dataset, load_assumptions())
    except dataset_input.DatasetError as exc:
        print(f"!! {exc}")
        return 2
    started = now().isoformat()
    output_dir = DATASET_OUTPUT / "synthetic"
    paths = dataset_analysis.write_outputs(analysis, output_dir, started)
    print("=== 模拟演示（无网络、无账号）===")
    print("以下全部是模拟数据，只用于验证计算与流程，不得当作真实机会。")
    for card in analysis["cards"]:
        band = card.get("price_band") or {}
        print(f"- {card['dataset']['source_id']} [{card['verdict']}] "
              f"样本 {band.get('samples', 0)} 条 / 采购 "
              f"{(card.get('source_offer') or {}).get('price_raw') or '未知'}")
    for label, path in paths.items():
        print(f"{label}：{path}")
    return 0


def cmd_watch_once(config: str | None) -> int:
    """One check over local snapshots, then exit. Not a background monitor."""
    thresholds = watch_module.load_thresholds(Path(config) if config else CONFIG_PATH)
    with connect(DB_PATH) as conn:
        dates = distinct_dates(conn)
        rows = fetch(conn)
    if not dates:
        print("还没有任何快照。先跑 market compare 或 opportunity scan。")
        return 2
    series = watch_module.history_by_item(rows)
    alerts, suppressed = watch_module.compare_series(series, thresholds)
    print(watch_module.render(alerts, suppressed, thresholds, dates))
    items = [{"kind": alert.kind, "platform": alert.platform, "item_id": alert.item_id,
              "message": alert.message, "values": alert.values,
              "suggestion": alert.suggestion} for alert in alerts]
    too_short = len(dates) < 2
    note = ("只有一次采样（%s），不能判断变化；这里只检查数据是否过期。" % dates[-1]
            if too_short else "只比较相邻两次采样，不是持续监控。")
    path = write_changes(build_changes(
        source_command="watch once", collected_at=now().isoformat(), dates=dates,
        thresholds=thresholds, items=items, note=note, suppressed=suppressed))
    print(f"\n变化文件：{path}")
    return 0


# ---------------------------------------------------------------- trend

def cmd_trend_show(platform: str | None) -> int:
    with connect(DB_PATH) as conn:
        dates = distinct_dates(conn)
    if not dates:
        print("还没有任何快照。先跑 market compare。")
        return 2
    print(f"快照日期：{', '.join(dates)}")

    def publish(items: list[dict], note: str) -> None:
        path = write_changes(build_changes(
            source_command="trend show", collected_at=now().isoformat(), dates=dates,
            thresholds={}, items=items, note=note))
        print(f"\n变化文件：{path}")

    if len(dates) < 2:
        print("只有一天数据，不能判断变化。")
        publish([], f"只有一天快照（{dates[0]}），不能对比历史。")
        return 0
    with connect(DB_PATH) as conn:
        rows = fetch(conn, platform=platform)
    by_item: dict[tuple[str, str], dict[str, Decimal]] = {}
    for row in rows:
        value = row["price_value"]
        if value is None:
            continue
        key = (row["platform"], row["item_id"])
        by_item.setdefault(key, {})[row["observed_date"]] = Decimal(str(value))
    changes = []
    for key, series in by_item.items():
        if len(series) < 2:
            continue
        ordered = sorted(series.items())
        first, last = ordered[0][1], ordered[-1][1]
        if first == last:
            continue
        pct = ((last - first) / first * 100).quantize(Decimal("0.01"))
        changes.append((key, first, last, pct))
    if not changes:
        print("已有样本中没有价格变化。")
        publish([], "同平台同商品的早期与最新采样价格相同。")
        return 0
    print("\n价格变化（同平台同商品，不同日期）：")
    items = []
    for (platform_name, item_id), first, last, pct in changes:
        direction = "涨" if last > first else "降"
        print(f"- [{platform_name}] {item_id}  {first} → {last}  {direction}{abs(pct)}%")
        items.append({"kind": "trend", "platform": platform_name, "item_id": item_id,
                      "message": f"价格{direction} {abs(pct)}%：{first} → {last}",
                      "values": {"first": str(first), "last": str(last),
                                 "change_pct": float(pct), "dates": [dates[0], dates[-1]]},
                      "suggestion": "先核对是否同一 SKU、是否带优惠条件，再判断涨跌。"})
    print("\n提示：这些变化仍可能来自不同 SKU 或不同优惠条件，未核对前不算市场涨跌。")
    publish(items, "比较同平台同商品的早期与最新采样，未核对 SKU 与优惠条件。")
    return 0


# ---------------------------------------------------------------- pack

def cmd_pack_search(pack_name: str, side: str, start: int, count: int,
                    gap: int | None, limit: int, keywords: str | None,
                    file: str | None, refresh: bool = False) -> int:
    try:
        name, all_kw = packs.resolve_keywords(pack=pack_name, keywords=keywords, file=file)
        spec = (packs.load_pack(pack_name) if pack_name and packs.pack_path(pack_name).exists()
                else {"id": name, "source_platforms": ["1688"],
                      "retail_platforms": ["manmanbuy"],
                      "gap_seconds": 45, "keywords": all_kw})
        platforms = packs.platforms_for(spec, side)
        wait = packs.check_gap(platforms, gap if gap is not None else packs.default_gap(spec, side))
        chunk = packs.slice_keywords(all_kw, start, count)
        covered = {} if refresh else packs.coverage_for_date(chunk, platforms)
    except packs.PackError as exc:
        print(str(exc))
        return 2

    def done(keyword: str) -> bool:
        return all(keyword in covered.get(platform, set()) for platform in platforms)

    pending = [kw for kw in chunk if not done(kw)]
    skipped = [kw for kw in chunk if done(kw)]
    print(f"词包 {name} · {side} · 第 {start}–{start + len(chunk) - 1} 组 / 共 {len(all_kw)} 组；"
          f"间隔 {wait} 秒；平台 {','.join(platforms)}。失败不重试。")
    if skipped:
        print(f"今天已采过，跳过 {len(skipped)} 组（--refresh 可强制重查）：{'、'.join(skipped)}")
    if not pending:
        print("本批全部已有今日快照，未发任何请求。")
        return cmd_pack_board(name if packs.pack_path(name).exists() else pack_name, side,
                              keywords, file)

    for index, keyword in enumerate(pending):
        if index:
            time.sleep(wait)
        position = all_kw.index(keyword) + 1
        print(f"\n--- {position}. {keyword} ---")
        code = cmd_market_compare(keyword, platforms, limit, 0)
        if code != 0:
            print(f"已停在第 {position} 组 `{keyword}`，不重试、不改间隔。")
            return code
    return cmd_pack_board(name if packs.pack_path(name).exists() else pack_name, side,
                          keywords, file)


def cmd_pack_board(pack_name: str, side: str, keywords: str | None, file: str | None) -> int:
    try:
        name, all_kw = packs.resolve_keywords(pack=pack_name, keywords=keywords, file=file)
        spec = (packs.load_pack(pack_name) if pack_name and packs.pack_path(pack_name).exists()
                else {"id": name, "source_platforms": ["1688"],
                      "retail_platforms": ["taobao", "manmanbuy"], "keywords": all_kw})
        source_items = packs.fetch_pack_items(all_kw, spec.get("source_platforms") or ["1688"])
        # Read every retail source already in the snapshot library: manmanbuy is the
        # primary, taobao is an optional cross-check, and old rows stay visible.
        retail_items = packs.fetch_pack_items(all_kw, packs.RETAIL_READ_PLATFORMS)
        picks = packs.load_picks().get("picked") or []
        frontend = packs.write_pack_payload(name, all_kw, source_items, retail_items, picks)
        if side == "source":
            path = packs.write_source_board(name, all_kw, source_items, picks)
            n = len(source_items)
        else:
            path = packs.write_source_board(f"{name}-retail", all_kw, retail_items, [])
            n = len(retail_items)
    except packs.PackError as exc:
        print(str(exc))
        return 2
    print(f"{'货源勾选板' if side == 'source' else '零售板'}：{path}  （{n} 条去重快照）")
    print(f"管理端数据：{frontend}")
    return 0


def cmd_pack_pick(action: str, platform: str | None, item_id: str | None,
                  file: str | None, pack_name: str | None) -> int:
    try:
        if action == "list":
            data = packs.load_picks()
            rows = data.get("picked") or []
            if not rows:
                print("还没有勾选货源。打开货源板勾选并导出，或 pack pick set。")
                return 0
            print(f"已勾选 {len(rows)} 个货源（pack={data.get('pack') or '未标注'}）：")
            for row in rows:
                print(f"- {row.get('platform')} {row.get('item_id')} {row.get('price_raw') or row.get('price_value') or ''} {(row.get('title') or '')[:40]}")
            return 0
        if action == "clear":
            packs.pick_clear()
            print("已清空勾选。")
            return 0
        if action == "import":
            n = packs.pick_import(Path(file), pack_name)
            print(f"已导入勾选，当前 {n} 个。路径：{packs.PICK_PATH}")
            return 0
        extra = {}
        if platform and item_id:
            found = packs.fetch_pack_items(
                packs.load_pack(pack_name)["keywords"] if pack_name and packs.pack_path(pack_name).exists() else [],
                [platform])
            for row in found:
                if row["item_id"] == str(item_id):
                    extra = row
                    break
        packs.pick_set(platform, item_id, pack_name, extra)
        print(f"已勾选 {platform} {item_id}。这不是同款确认。")
        return 0
    except packs.PackError as exc:
        print(str(exc))
        return 2


def cmd_pack_compare(pack_name: str, keywords: str | None, file: str | None) -> int:
    try:
        name, all_kw = packs.resolve_keywords(pack=pack_name, keywords=keywords, file=file)
        spec = (packs.load_pack(pack_name) if pack_name and packs.pack_path(pack_name).exists()
                else {"id": name, "retail_platforms": ["taobao", "manmanbuy"], "keywords": all_kw})
        try:
            ingested = packs.ingest_latest_picks(name)
            print(f"已自动读取勾选：{ingested}")
        except packs.PackError:
            ingested = None
        picks = packs.enrich_picks_from_db(packs.load_picks().get("picked") or [], all_kw)
        if not picks:
            print("还没有勾选货源，无法比价。先 pack search --side source，再在货源板勾选。")
            return 2
        retail = packs.fetch_pack_items(all_kw, packs.RETAIL_READ_PLATFORMS)
        source = packs.fetch_pack_items(all_kw, spec.get("source_platforms") or ["1688"])
        packs.write_pack_payload(name, all_kw, source, retail, picks)
        path = packs.write_compare_board(name, picks, retail)
    except packs.PackError as exc:
        print(str(exc))
        return 2
    print(f"勾选 {len(picks)} 个货源 vs 零售 {len(retail)} 条。")
    print("差价是未核同款粗算，不是有空间。")
    print(f"比价板：{path}")
    for src in picks:
        usable = [packs.coarse_gap(src, row) for row in retail]
        usable = [g for g in usable if g]
        title = (src.get("title") or src.get("item_id") or "")[:32]
        if not usable:
            print(f"- {title}：无可粗算零售价")
            continue
        best = max(usable, key=lambda g: g["gap"])
        print(f"- {title} 货源 ¥{best['source']} 零售最高无条件 ¥{best['retail']} 粗算差 ¥{best['gap']}（未核同款）")
    return 0


def cmd_pack_new(pack_id: str, theme: str, keywords_str: str | None, from_ai: str | None) -> int:
    try:
        if from_ai:
            raw_keywords = packs.load_keywords_from_file(Path(from_ai))
        elif keywords_str:
            raw_keywords = [k.strip() for k in keywords_str.split(",") if k.strip()]
        else:
            print("请提供 --keywords 或 --from-ai。")
            return 2
        path = packs.create_pack(pack_id, theme, raw_keywords)
        print(f"新词包创建成功：{path}（已通过泛词与重词率校验）")
        print(f"可直接在界面执行，或在终端运行：python -m wangfengqi pack search --pack {pack_id} --side source")
        return 0
    except packs.PackError as exc:
        print(f"创建词包失败：{exc}")
        return 2


def cmd_pack_list_packs() -> int:
    items = packs.list_packs()
    if not items:
        print("暂无已配置词包。用 pack new 创建一个。")
        return 0
    print(f"已有词包 {len(items)} 个：")
    for item in items:
        print(f"- {item['id']:20s} 主题：{item['theme']}（{item['keywords_count']} 组词）")
    return 0


def cmd_pack_export_analysis(pack_id: str) -> int:
    try:
        path = packs.export_analysis_bundle(pack_id)
        print(f"AI 分析包已导出：{path}")
        print("提示：文件包含货源、零售与粗算差价摘要，不含任何凭据，可直接发给 AI 分析。")
        return 0
    except packs.PackError as exc:
        print(f"导出分析包失败：{exc}")
        return 2


def cmd_pack_backfill_images(pack_id: str) -> int:
    res = packs.backfill_images(pack_id)
    print(f"主图回填完成：扫描 {res['scanned']} 条缺失记录，成功离线补齐 {res['updated']} 条。")
    try:
        packs.refresh_pack_boards()
    except Exception:
        pass
    return 0


def cmd_pack_summary(pack_id: str) -> int:
    try:
        path = packs.write_batch_summary(pack_id)
        print(f"批次采集摘要已生成：{path}\n")
        print(path.read_text(encoding="utf-8"))
        return 0
    except packs.PackError as exc:
        print(f"生成批次摘要失败：{exc}")
        return 2


def cmd_pack_health(days: int) -> int:
    res = packs.check_data_sources_health(days=days)
    print(f"数据源健康巡检报告（近 {days} 天）：")
    for site, metrics in res["sources"].items():
        alert = f"  !! {metrics['alert']}" if metrics.get("alert") else ""
        print(f"- {site:12s} 调用 {metrics['total_calls']:3d} 次 | 成功率 {metrics['success_rate']:5.1f}% | "
              f"空结果 {metrics['empty_results']} | 均条数 {metrics['avg_items_per_call']}{alert}")
    if res.get("alerts"):
        print("\n=== 异常告警 ===")
        for a in res["alerts"]:
            print(f"- {a}")
    else:
        print("\n各数据源状态正常，未见连续异常。")
    return 0


def cmd_pack_mark(source_platform: str, source_item_id: str,
                  target_platform: str, target_item_id: str,
                  status: str, reason: str = "") -> int:
    try:
        record = match_store.set_match(source_platform, source_item_id,
                                       target_platform, target_item_id,
                                       status, reason)
        print(f"人工标记已记录：[{record['status']}] {record['source_platform']}:{record['source_item_id']} "
              f"vs {record['target_platform']}:{record['target_item_id']}")
        if record.get("reason"):
            print(f"理由：{record['reason']}")
        print(f"数据已同步至唯一交换文件：{match_store.MATCHES_CSV_PATH}")
        try:
            packs.refresh_pack_boards()
        except Exception:
            pass
        return 0
    except match_store.MatchError as exc:
        print(f"标记失败：{exc}")
        return 2


# ---------------------------------------------------------------- session

def _short_url(url: str | None) -> str:
    """精简链接：1688 详情页的跟踪参数会把输出撑爆，只留能定位商品的最小形态。

    与 desktop/cli_render.cjs 的 shortUrl 保持同一口径。
    """
    text = str(url or "")
    match = re.search(r"detail\.1688\.com/offer/(\d+)", text)
    if match:
        return "https://detail.1688.com/offer/%s.html" % match.group(1)
    if len(text) <= 110:
        return text
    return text.split("?")[0]


def _fmt_money(value) -> str:
    if not isinstance(value, (int, float)):
        return "—"
    text = ("%.0f" % value) if value >= 100 else ("%.2f" % value)
    text = text.rstrip("0").rstrip(".") if "." in text else text
    return "¥" + text


def _print_batch(payload: dict, fmt: str = "text") -> None:
    """把桌面核心返回的批次结果打印成人读格式。

    口径与 desktop/cli_render.cjs 一致：先给结论（货源/零售中位、价差），
    再按平台列表；share 只留价格+标题+链接。
    """
    summary = payload.get("summary") or {}
    keyword = payload.get("keyword") or ""
    results = payload.get("results") or []

    if fmt == "share":
        print("# %s" % keyword)
        for row in results:
            if not row.get("ok"):
                continue
            items = row.get("shaped") or []
            if not items:
                continue
            print("")
            print("## %s（%d 条）" % (row.get("name") or row.get("platform"), len(items)))
            for index, item in enumerate(items, 1):
                price = _fmt_money((item.get("price") or {}).get("value"))
                meta = [item.get("mall") or ""]
                low = item.get("historicalLow") or {}
                if low.get("isLow") and low.get("label"):
                    meta.append(low["label"])
                print("%d. %s  %s" % (index, price, item.get("title") or ""))
                meta_text = " · ".join([m for m in meta if m])
                if meta_text:
                    print("   %s" % meta_text)
                print("   %s" % _short_url(item.get("url")))
        print("")
        print("— 数据为页面抓取值，未核同款，非利润承诺")
        return

    total = summary.get("totalCount") or 0
    fetched = summary.get("fetchedCount") or total
    head = "%s  ·  %d 个平台  ·  %s 条" % (keyword, len(payload.get("platforms") or []), total)
    if fetched and fetched != total:
        head = "%s  ·  %d 个平台  ·  %d 条（共抓 %d）" % (
            keyword, len(payload.get("platforms") or []), total, fetched)
    print(head)
    if payload.get("observedAt"):
        print("ⓘ 页面抓取值 %s，未核同款，非利润" % str(payload["observedAt"])[:19].replace("T", " "))
    if payload.get("mode") == "lowest":
        print("ⓘ 只列带历史新低信号的商品")

    if summary.get("sourceMedian") is not None or summary.get("retailMedian") is not None:
        print("")
        bits = []
        if summary.get("sourceMedian") is not None:
            bits.append("货源中位 %s" % _fmt_money(summary["sourceMedian"]))
        if summary.get("retailMedian") is not None:
            bits.append("零售中位 %s" % _fmt_money(summary["retailMedian"]))
        if summary.get("multiple"):
            bits.append("粗算价差 %s×" % summary["multiple"])
        print("  " + "   ".join(bits))

    for row in results:
        print("")
        label = row.get("name") or row.get("platform")
        items = row.get("shaped") or []
        if not row.get("ok"):
            print("%s  ·  失败" % label)
            print("   %s" % (row.get("message") or row.get("guard") or ""))
            continue
        print("%s  ·  %d 条" % (label, len(items)))
        for index, item in enumerate(items, 1):
            price = _fmt_money((item.get("price") or {}).get("value"))
            low = item.get("historicalLow") or {}
            tags = []
            if low.get("isLow") and low.get("label"):
                tags.append("★" + low["label"])
            if item.get("mall"):
                tags.append(item["mall"])
            print("  %2d. %-8s %s" % (index, price, (item.get("title") or "")[:46]))
            if tags:
                print("      %s" % " · ".join(tags))
            if item.get("url"):
                print("      %s" % item["url"])


def cmd_platform(action: str, platform: str | None = None,
                 keyword: str | None = None, platforms: str | None = None,
                 limit: int = 15, as_json: bool = False,
                 verbose: bool = False, top: int = 10, sort: str = "price-asc",
                 fmt: str = "text", history_id: str | None = None,
                 refetch: bool = False, lowest: bool = False,
                 level: str = "", log_limit: int = 50, item_id: str | None = None,
                 detail_top: int = 3, source: str | None = None,
                 target: str | None = None, reason: str | None = None,
                 mode: str = "dropship") -> int:
    """平台与会话命令。逻辑全在桌面核心（desktop/core.cjs），这里只做展示。

    界面（平台工作台页面）能做的事，这里都能做：
      list / login / audit / fetch / open
    """
    from wangfengqi import nodebridge

    if not nodebridge.available():
        print("桌面核心不可用。请先启动客户端：D:/望风起/start_desktop.bat")
        return 2

    try:
        if action == "list":
            rows = nodebridge.platform_list()
            if as_json:
                print(json.dumps(rows, ensure_ascii=False, indent=2))
                return 0
            print("平台清单：")
            for row in rows:
                tag = "可拉取" if row.get("hasExtractor") else "未接提取器"
                need = "需登录" if row.get("needLogin") else "公开源"
                print(f"  {row['id']:<10} {row['name']:<12} {tag:<10} {need}")
            return 0

        if action == "login":
            rows = nodebridge.login_state()
            if as_json:
                print(json.dumps(rows, ensure_ascii=False, indent=2))
                return 0
            print("平台登录态：")
            for row in rows:
                logged = row.get("loggedIn")
                flag = "—" if logged is None else ("已登录" if logged else "未登录")
                hits = ", ".join(row.get("loginHits") or []) or "-"
                print(f"  {row['name']:<12} Cookie {row['cookieCount']:>3}  {flag:<6}  {hits}")
            return 0

        if action == "audit":
            result = nodebridge.call("env-audit", {"platform": platform})
            if as_json:
                print(json.dumps(result, ensure_ascii=False, indent=2))
                return 0
            issues = result.get("issues") or []
            print(f"环境自检（Chromium {result.get('chromium')}，来源 {result.get('source')}）")
            if issues:
                print(f"  发现 {len(issues)} 处差异：")
                for item in issues:
                    print("   -", item)
            else:
                print("  通过：未发现 Electron 痕迹")
            if verbose:
                print(json.dumps(result.get("probe") or {}, ensure_ascii=False, indent=2))
            return 0

        if action in ("fetch", "lowest"):
            names = [x.strip() for x in (platforms or "").split(",") if x.strip()]
            payload = nodebridge.call(
                action,
                {"platforms": names, "keyword": keyword or "", "limit": limit, "top": top, "sort": sort},
            )
            if fmt == "json" or as_json:
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0
            _print_batch(payload, fmt)
            return 0

        if action == "history":
            rows = nodebridge.call("history-list", {"limit": limit, "keyword": keyword or ""})
            if as_json:
                print(json.dumps(rows, ensure_ascii=False, indent=2))
                return 0
            if not rows:
                print("还没有搜索历史。跑一次 fetch 就会记录。")
                return 0
            print("最近搜索：")
            for row in rows:
                print("  %s  %-14s %-30s %4d 条  %s" % (
                    str(row.get("observedAt", ""))[:19].replace("T", " "),
                    str(row.get("keyword", ""))[:14],
                    ",".join(row.get("platforms") or [])[:30],
                    int(row.get("totalCount") or 0),
                    row.get("id", ""),
                ))
            print("\n回看：platform show --id <id>    重搜：platform show --id <id> --refetch")
            return 0

        if action == "show":
            if not history_id:
                print("缺少 --id（先用 platform history 看列表）")
                return 2
            if refetch:
                saved = nodebridge.call("history-get", {"id": history_id})
                payload = nodebridge.call(
                    "lowest" if lowest else "fetch",
                    {
                        "platforms": saved.get("platforms") or [],
                        "keyword": saved.get("keyword") or "",
                        "limit": limit,
                        "top": top,
                        "sort": sort,
                    },
                )
            else:
                payload = nodebridge.call("history-get", {"id": history_id})
            if fmt == "json" or as_json:
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0
            _print_batch(payload, fmt)
            return 0

        if action == "detail":
            if not platform or not item_id:
                print("缺少 --platform 或 --item-id")
                return 2
            data = nodebridge.call("detail", {"platform": platform, "itemId": item_id})
            if as_json:
                print(json.dumps(data, ensure_ascii=False, indent=2))
                return 0
            if not data.get("ok"):
                print("详情拉取失败：%s" % (data.get("message") or data.get("guard") or ""))
                return 2
            print("%s" % (data.get("title") or ""))
            print("  offer: %s   起批: %s 件" % (data.get("offerId"), data.get("moq")))
            if data.get("attractionPrice"):
                print("  ⚠ %s ¥%s（诱导价，不是商品价）" % (data.get("attractionLabel") or "活动价", data.get("attractionPrice")))
            print("  真实价格区间：¥%s ~ ¥%s" % (data.get("priceLow"), data.get("priceHigh")))
            for sku in data.get("skus") or []:
                print("    - %-28s ¥%-8s 库存 %s" % (sku.get("spec"), sku.get("price"), sku.get("stock")))
            for tier in data.get("tiers") or []:
                print("    阶梯：≥%s 件 ¥%s" % (tier.get("beginAmount"), tier.get("price")))
            return 0

        if action == "compare":
            if not keyword:
                print("缺少 --keyword")
                return 2
            # 渲染（分组卡片/成本公式/方案推荐）只在 cli_render.cjs 里实现一份，
            # Python 侧透传，避免两套排版不一致。
            args = ["compare"]
            if history_id:
                args += ["--id", history_id]
            if keyword:
                args += ["--keyword", keyword]
            if platforms:
                args += ["--platforms", platforms]
            if limit:
                args += ["--limit", str(limit)]
            if detail_top is not None:
                args += ["--detail-top", str(detail_top)]
            args += ["--format", "json" if as_json else fmt]
            return nodebridge.run_passthrough(args)

        # ── 需要渲染的命令：透传给 Node CLI（渲染只有一份实现）──
        if action in ("collect", "compare-confirmed", "quota", "window-diag"):
            args = [action]
            for flag_name, value in (
                ("keyword", keyword), ("platforms", platforms), ("limit", limit),
                ("detail-top", detail_top), ("mode", mode), ("format", fmt),
            ):
                if value in (None, ""):
                    continue
                args += ["--" + flag_name, str(value)]
            return nodebridge.run_passthrough(args)

        # ── 人工核对类：直接走本机 RPC，不拼命令行参数 ──
        # 原因：Electron/Chromium 会吃掉部分开关后的参数（实测 `--tgt <值> --limit 15`
        # 会让主进程连脚本都不加载），拼参数的外壳很容易踩到这类坑。
        if action == "sources":
            data = nodebridge.call("source-list", {})
            items = data.get("items") or []
            if not items:
                print("还没有标货源。用 collect 拉候选，再 mark 标一个。")
                return 0
            print(f"已标货源 {len(items)} 个：")
            for it in items:
                pairs = nodebridge.call("match-list", {}).get("store") or {}
                n = sum(1 for r in pairs.values()
                        if str(r.get("source_item_id")) == str(it.get("itemId"))
                        and r.get("status") == "confirmed")
                print(f"  {it.get('platform')}:{it.get('itemId')}  对比项 {n}   {str(it.get('title') or '')[:44]}")
            return 0

        if action in ("mark", "unmark"):
            if not platform or not item_id:
                print("缺少 --platform 与 --item-id")
                return 2
            if action == "mark":
                nodebridge.call("source-mark", {"item": {"platform": platform, "itemId": item_id}})
                print(f"已标为货源：{platform}:{item_id}")
            else:
                r = nodebridge.call("source-unmark", {"platform": platform, "itemId": item_id})
                print(f"已取消货源：{platform}:{item_id}，清掉配对 {r.get('removedPairs', 0)} 条")
            return 0

        if action == "matches":
            store = nodebridge.call("match-list", {}).get("store") or {}
            rows = sorted(store.values(), key=lambda r: str(r.get("confirmed_at") or ""), reverse=True)
            if not rows:
                print("还没有人工确认记录。")
                return 0
            conf = sum(1 for r in rows if r.get("status") == "confirmed")
            print(f"人工确认 {conf} 条，否决 {len(rows) - conf} 条：")
            for r in rows:
                tag = "同款" if r.get("status") == "confirmed" else "否决"
                print(f"  [{tag}] {r.get('source_platform')}:{r.get('source_item_id')} → "
                      f"{r.get('target_platform')}:{r.get('target_item_id')}   "
                      f"{str(r.get('target_title') or '')[:34]}")
            return 0

        if action in ("confirm", "reject"):
            src, tgt = (source or ""), (target or "")
            if ":" not in src or ":" not in tgt:
                print("格式：--source 1688:1069730314007 --target jd:100281711627")
                return 2
            sp, si = src.split(":", 1)
            tp, ti = tgt.split(":", 1)
            if sp == tp and si == ti:
                print("货源和对比项不能是同一条")
                return 2
            marks = nodebridge.call("source-list", {}).get("items") or []
            if not any(str(m.get("itemId")) == si and m.get("platform") == sp for m in marks):
                nodebridge.call("source-mark", {"item": {"platform": sp, "itemId": si}})
                print(f"提示：{sp}:{si} 之前没标货源，已自动标上")
            nodebridge.call("match-save", {"pairs": [{
                "sourcePlatform": sp, "sourceItemId": si,
                "targetPlatform": tp, "targetItemId": ti,
                "status": "confirmed" if action == "confirm" else "rejected",
                "reason": reason or "",
            }]})
            store = nodebridge.call("match-list", {}).get("store") or {}
            n = sum(1 for r in store.values()
                    if str(r.get("source_item_id")) == si and r.get("status") == "confirmed")
            verb = "已确认同款" if action == "confirm" else "已否决"
            print(f"{verb}：{sp}:{si} → {tp}:{ti}（该货源现有 {n} 个对比项）")
            return 0

        if action == "state":
            if not platform:
                print("缺少 --platform")
                return 2
            print(json.dumps(nodebridge.call("fetch-state", {"platform": platform}), ensure_ascii=False, indent=2))
            return 0

        if action == "logs":
            entries = nodebridge.call(
                "logs", {"level": level, "platform": platform or "", "limit": log_limit}
            )
            for entry in entries:
                print("[%s] %s %s%s %s: %s" % (
                    entry.get("level"), str(entry.get("ts", ""))[11:19],
                    entry.get("scope"), "/" + str(entry["platform"]) if entry.get("platform") else "",
                    entry.get("action"), entry.get("message"),
                ))
            print("\n共 %d 条" % len(entries))
            return 0

        if action == "fetch_legacy_unused":
            names = [x.strip() for x in (platforms or "").split(",") if x.strip()]
            results = nodebridge.fetch_many(names, keyword or "", limit)
            if as_json:
                payload = {
                    "keyword": keyword,
                    "results": [
                        {
                            "platform": name,
                            "status": tr.status.value,
                            "message": tr.message,
                            "items": [
                                {
                                    "id": it.item_id,
                                    "title": it.title,
                                    "url": it.url,
                                    "price": str(it.price.value) if it.price and it.price.value else None,
                                    "mall": it.extra.get("mall"),
                                    "image": it.extra.get("image_url"),
                                }
                                for it in tr.items
                            ],
                        }
                        for name, tr in results.items()
                    ],
                }
                print(json.dumps(payload, ensure_ascii=False, indent=2))
                return 0

            ok_count = sum(1 for tr in results.values() if tr.ok)
            print("关键词「%s」· %d 个平台 · %d 成功" % (keyword, len(results), ok_count))
            for name, tr in results.items():
                print("")
                print("== %s == %d 条（%s）" % (name, len(tr.items), tr.status.value))
                if not tr.ok:
                    print("   ", (tr.message or "")[:160])
                for index, item in enumerate(tr.items, 1):
                    price = str(item.price.value) if item.price and item.price.value else "?"
                    mall = item.extra.get("mall") or "-"
                    print("   %2d. %s" % (index, item.title[:46]))
                    print("       ¥%s  |  %s" % (price, mall))
            return 0

        if action == "open":
            print(f"正在打开 {platform} 内置视窗…（请在该窗口里完成登录 / 验证）")
            result = nodebridge.call("open-platform", {"platform": platform})
            print(result.get("message") if isinstance(result, dict) else result)
            return 0

        print(f"未知动作：{action}")
        return 2

    except nodebridge.BridgeError as exc:
        print(f"核心调用失败：{exc}")
        return 2


def cmd_session(action: str, site: str = "1688", context_id: str | None = None,
                confirm: bool = False) -> int:
    if policy.mode(site) != policy.AUTOMATION_ALLOWED:
        print(f"{site} 当前策略不允许访问，不能绑定；不会修改策略。")
        return 2
    try:
        if action == "profiles":
            profiles = sessions.connected_profiles()
            for profile in profiles:
                print(f"浏览器目录标识：{profile['contextId']}  扩展：{profile.get('extensionVersion', '未知')}")
            if not profiles:
                print("未找到已连接的 Chrome 用户目录。")
            return 0 if profiles else 2
        if action == "forget":
            sessions.forget_binding(site)
            print("已撤销本地查询许可；没有关闭、导航或修改 Chrome 标签。")
            return 0
        if action == "bind":
            if not confirm:
                print("请先在日常 Chrome 中选中已登录的 1688 标签，再加 --confirm-active-tab。"
                      "查询会在该标签内导航；本命令不会代你登录。")
                return 2
            check = sessions.bind_active(site, context_id)
        else:
            check = sessions.check_binding(site)
        print(check.message)
        return 0 if check.ready else 2
    except sessions.BindingError as exc:
        print(str(exc))
        return 2


# ---------------------------------------------------------------- entry

def main(argv: list[str] | None = None) -> int:
    _setup_stdio()
    parser = argparse.ArgumentParser(prog="wangfengqi", description="望风起 CLI")
    sub = parser.add_subparsers(dest="cmd", required=True)

    session = sub.add_parser("session", help="显式绑定现有 1688 Chrome 标签，不新开临时窗口")
    session_sub = session.add_subparsers(dest="session_cmd", required=True)
    for action in ("bind", "status", "profiles", "forget"):
        command = session_sub.add_parser(action)
        command.add_argument("--site", default="1688", choices=["1688"])
        if action == "bind":
            command.add_argument("--context-id", default=None, help="有多个 Chrome 用户目录时明确选择")
            command.add_argument("--confirm-active-tab", action="store_true",
                                 help="已在日常 Chrome 中选中已登录的 1688 标签，允许在此标签查询")

    platform = sub.add_parser(
        "platform",
        help="平台与会话（与桌面工作台对等，全部走同一个桌面核心）")
    platform_sub = platform.add_subparsers(dest="platform_cmd", required=True)
    platform_sub.add_parser("list", help="平台清单：哪些可拉取、是否需登录")
    platform_sub.add_parser("login", help="各平台登录态（Cookie 数、凭证）")
    pf_audit = platform_sub.add_parser("audit", help="内置浏览器指纹自检（不联网）")
    pf_audit.add_argument("--platform", default=None, help="指定平台（默认通用沙箱）")
    pf_audit.add_argument("--verbose", action="store_true", help="打印完整特征")
    for name, help_text in (
        ("fetch", "多平台并发拉取"),
        ("lowest", "只看历史新低（30/60/180天低价、再降价、历史最低）"),
    ):
        cmd = platform_sub.add_parser(name, help=help_text)
        cmd.add_argument("--keyword", required=True)
        cmd.add_argument("--platforms", default="1688,taobao,jd,gwdang,manmanbuy")
        cmd.add_argument("--limit", type=int, default=15, help="每平台抓取上限")
        cmd.add_argument("--top", type=int, default=10, help="每平台展示条数（0=全部）")
        cmd.add_argument("--sort", default="price-asc",
                         choices=["price-asc", "price-desc", "sales", "default"],
                         help="排序，默认价格升序")
        cmd.add_argument("--format", default="text",
                         choices=["text", "table", "md", "share", "json"],
                         help="text 带结论；share 只留价格/标题/链接；md 可贴文档")
        cmd.add_argument("--json", action="store_true", help="等价于 --format json")

    pf_open = platform_sub.add_parser("open", help="打开平台内置视窗（登录 / 过验证）")
    pf_open.add_argument("--platform", required=True)

    pf_hist = platform_sub.add_parser("history", help="最近搜索记录（可回看/重搜）")
    pf_hist.add_argument("--limit", type=int, default=30)
    pf_hist.add_argument("--keyword", default=None, help="按关键词筛选")
    pf_hist.add_argument("--json", action="store_true")

    pf_show = platform_sub.add_parser("show", help="回看某次搜索的完整结果")
    pf_show.add_argument("--id", required=True, help="history 里列出的 id")
    pf_show.add_argument("--refetch", action="store_true", help="联网重搜（沿用当时平台与关键词）")
    pf_show.add_argument("--lowest", action="store_true", help="重搜时只看历史新低")
    pf_show.add_argument("--top", type=int, default=0, help="重搜时每平台展示条数")
    pf_show.add_argument("--format", default="text",
                         choices=["text", "table", "md", "share", "json"])
    pf_show.add_argument("--json", action="store_true")

    pf_compare = platform_sub.add_parser(
        "compare", help="智能比价：同款分组 + 到手成本 + 上架方案（货源用 1688 详情 SKU 价）")
    pf_compare.add_argument("--keyword", default=None, help="商品关键词（用 --id 复用历史时可省）")
    pf_compare.add_argument("--id", default=None, help="复用某次搜索历史的快照，不重新拉列表")
    pf_compare.add_argument("--platforms", default="1688,taobao,jd,gwdang",
                            help="默认四个主力平台（慢慢买价格噪声多，按需加）")
    pf_compare.add_argument("--limit", type=int, default=12, help="每平台列表条数")
    pf_compare.add_argument("--detail-top", type=int, default=3,
                            help="取几条 1688 详情拿确切 SKU 价（每条约 +20 秒，6 小时内走缓存）")
    pf_compare.add_argument("--format", default="text",
                            choices=["text", "table", "md", "share", "json"])
    pf_compare.add_argument("--json", action="store_true")

    pf_detail = platform_sub.add_parser("detail", help="查单个商品的确切价（SKU 价 / 阶梯价 / 起批量）")
    pf_detail.add_argument("--platform", default="1688")
    pf_detail.add_argument("--item-id", required=True, help="商品 id（1688 的 offer id）")
    pf_detail.add_argument("--json", action="store_true")

    # ── 三步流程（与界面顺序一致：拉候选 → 人工核对 → 比价）──
    pf_collect = platform_sub.add_parser("collect", help="第1步：只拉候选，不做同款判断")
    pf_collect.add_argument("--keyword", default=None)
    pf_collect.add_argument("--id", default=None, help="复用历史快照")
    pf_collect.add_argument("--platforms", default="1688,taobao,jd")
    pf_collect.add_argument("--limit", type=int, default=12)
    pf_collect.add_argument("--detail-top", type=int, default=1,
                            help="取几条 1688 详情（每条约 20 秒，消耗配额）")
    pf_collect.add_argument("--format", default="text", choices=["text", "json"])

    platform_sub.add_parser("sources", help="查看已标货源")

    for name, help_text in (("mark", "第2步：标为货源（任意平台）"),
                            ("unmark", "取消货源标记（连带清配对）")):
        cmd = platform_sub.add_parser(name, help=help_text)
        cmd.add_argument("--platform", required=True)
        cmd.add_argument("--item-id", required=True)

    pf_confirm = platform_sub.add_parser("confirm", help="第2步：确认是同款对比项")
    pf_reject = platform_sub.add_parser("reject", help="第2步：确认不是同款")
    for cmd in (pf_confirm, pf_reject):
        cmd.add_argument("--source", required=True, help="格式 1688:1069730314007")
        cmd.add_argument("--target", required=True, help="格式 jd:100281711627")
        cmd.add_argument("--reason", default=None)

    platform_sub.add_parser("matches", help="查看人工确认记录")

    pf_cf = platform_sub.add_parser("compare-confirmed", help="第3步：只对人工确认过的配对比价")
    pf_cf.add_argument("--mode", default="dropship", choices=["dropship", "stock"])
    pf_cf.add_argument("--format", default="text", choices=["text", "table", "share", "json"])
    pf_cf.add_argument("--export", action="store_true", help="导出 Markdown + Excel")

    platform_sub.add_parser("quota", help="各平台本小时剩余配额")
    platform_sub.add_parser("window-diag", help="内置视窗可见性诊断")

    pf_state = platform_sub.add_parser("state", help="某平台拉取状态（是否卡验证、冷却剩余）")
    pf_state.add_argument("--platform", required=True)

    pf_logs = platform_sub.add_parser("logs", help="运行日志（排障用）")
    pf_logs.add_argument("--level", default="", choices=["", "debug", "info", "warn", "error"])
    pf_logs.add_argument("--platform", default=None)
    pf_logs.add_argument("--limit", type=int, default=50)

    source = sub.add_parser("source", help="货源搜索")
    source_sub = source.add_subparsers(dest="source_cmd", required=True)
    source_sub.add_parser("doctor", help="检查 OpenCLI 浏览器桥")
    s_search = source_sub.add_parser("search", help="关键词搜索 1688")
    s_search.add_argument("--keyword", required=True)
    s_search.add_argument("--limit", type=int, default=5)

    market = sub.add_parser("market", help="多平台比价")
    market_sub = market.add_subparsers(dest="market_cmd", required=True)
    m_compare = market_sub.add_parser("compare", help="跨平台关键词比价并落盘")
    m_compare.add_argument("--keyword", required=True)
    m_compare.add_argument("--platforms", default="taobao,jd")
    m_compare.add_argument("--limit", type=int, default=10)
    m_compare.add_argument("--detail", type=int, default=0,
                           help="每个平台额外拉取前 N 个详情")

    hot = sub.add_parser("hot", help="内容热点线索")
    hot_sub = hot.add_subparsers(dest="hot_cmd", required=True)
    h_scan = hot_sub.add_parser("scan", help="小红书/抖音内容线索")
    h_scan.add_argument("--keyword", required=True)
    h_scan.add_argument("--limit", type=int, default=10)

    opp = sub.add_parser("opportunity", help="候选机会")
    opp_sub = opp.add_subparsers(dest="opp_cmd", required=True)
    o_scan = opp_sub.add_parser("scan", help="货源＋出货口生成证据卡")
    o_scan.add_argument("--keyword", required=True)
    o_scan.add_argument("--source", default="1688",
                        help="货源平台，任意平台均可（1688/taobao/jd/pdd）")
    o_scan.add_argument("--platforms", default="taobao,manmanbuy",
                        help="出货目标平台，逗号分隔。京东价走 manmanbuy，禁止直连京东。")
    o_scan.add_argument("--limit", type=int, default=10)
    o_scan.add_argument("--top", type=int, default=3)
    o_scan.add_argument("--sell-price", type=str, default=None)
    o_scan.add_argument("--fulfilment", default=None, choices=["dropship", "self_stock"],
                        help="履约方式；零售货源默认 self_stock")
    o_scan.add_argument("--detail", type=int, default=0,
                        help=f"额外拉取详情页数（货源 1 个 + 对照），上限 {MAX_DETAIL_FETCHES}，"
                             "用于详情主图与 SKU 价证据")

    match = sub.add_parser("match", help="人工确认同款（confirmed 只能人工给出）")
    match_sub = match.add_subparsers(dest="match_cmd", required=True)
    m_set = match_sub.add_parser("set", help="记录一条人工决定")
    m_set.add_argument("--source-platform", required=True)
    m_set.add_argument("--source-item-id", required=True)
    m_set.add_argument("--target-platform", required=True)
    m_set.add_argument("--target-item-id", required=True)
    m_set.add_argument("--status", required=True, choices=list(match_store.STATUSES))
    m_set.add_argument("--reason", default="")
    m_list = match_sub.add_parser("list", help="查看人工确认记录")
    m_list.add_argument("--source-item-id", default=None)
    m_forget = match_sub.add_parser("forget", help="删除一条人工确认")
    for command in (m_forget,):
        command.add_argument("--source-platform", required=True)
        command.add_argument("--source-item-id", required=True)
        command.add_argument("--target-platform", required=True)
        command.add_argument("--target-item-id", required=True)
    m_import = match_sub.add_parser("import", help="从 matches.csv 批量导入人工决定")
    m_import.add_argument("--file", required=True)

    trend = sub.add_parser("trend", help="快照变化")
    trend_sub = trend.add_subparsers(dest="trend_cmd", required=True)
    t_show = trend_sub.add_parser("show", help="对比已有快照的价格变化")
    t_show.add_argument("--platform", default=None)

    dataset = sub.add_parser("dataset", help="离线 CSV 数据集（无网络、无账号）")
    dataset_sub = dataset.add_subparsers(dest="dataset_cmd", required=True)
    d_import = dataset_sub.add_parser("import", help="校验并登记 CSV 数据集")
    d_import.add_argument("--dataset", required=True, help="数据集名称")
    d_import.add_argument("--sources", default=None, help="sources.csv 路径")
    d_import.add_argument("--listings", default=None, help="listings.csv 路径")
    d_import.add_argument("--matches", default=None, help="matches.csv 路径")
    d_import.add_argument("--template", action="store_true",
                          help="只生成带表头的空白模板")
    d_analyze = dataset_sub.add_parser("analyze", help="生成证据卡与报告")
    d_analyze.add_argument("--dataset", required=True)
    d_analyze.add_argument("--source-platform", default="1688")
    d_analyze.add_argument("--sell-price", default=None)
    d_analyze.add_argument("--keyword", default=None)
    d_analyze.add_argument("--top", type=int, default=0, help="只分析前 N 个货源，0 为全部")
    d_analyze.add_argument("--snapshot", action="store_true", help="同时写一份日期快照")
    d_analyze.add_argument("--publish", action="store_true",
                           help="把真实数据集结果发布到前端最新结果")
    d_show = dataset_sub.add_parser("show", help="打印一个货源的证据卡")
    d_show.add_argument("--dataset", required=True)
    d_show.add_argument("--source-id", required=True)
    d_export = dataset_sub.add_parser("export", help="导出报告文件")
    d_export.add_argument("--dataset", required=True)
    d_export.add_argument("--format", default="markdown", choices=["markdown", "json"])
    d_export.add_argument("--target", default=None)

    sub.add_parser("demo", help="离线模拟演示（无网络、无账号）")
    watch = sub.add_parser("watch", help="阈值提醒")
    watch_sub = watch.add_subparsers(dest="watch_cmd", required=True)
    watch_once = watch_sub.add_parser("once", help="只检查一次并退出，不是后台监控")
    watch_once.add_argument("--config", default=None)

    serve = sub.add_parser("serve", help="启动本地执行服务（R16：允许工作台界面直接发起查询与控制）")
    serve.add_argument("--port", type=int, default=19826)

    pack_cmd = sub.add_parser("pack", help="词包：先货源勾选，再零售比价")
    pack_sub = pack_cmd.add_subparsers(dest="pack_cmd", required=True)
    p_search = pack_sub.add_parser("search", help="按词包多轮搜索（source=1688，retail=淘宝+慢慢买）")
    p_board = pack_sub.add_parser("board", help="从快照生成货源/零售板")
    p_compare = pack_sub.add_parser("compare", help="勾选货源 vs 零售板粗看差价")
    for command in (p_search, p_board, p_compare):
        command.add_argument("--pack", default="magnetic-dressup")
        command.add_argument("--keywords", default=None, help="逗号分隔，保底 20 组，覆盖词包")
        command.add_argument("--file", default=None, help="词包 JSON 路径")
    p_search.add_argument("--side", required=True, choices=["source", "retail"])
    p_search.add_argument("--from", dest="from_index", type=int, default=1)
    p_search.add_argument("--count", type=int, default=4, help="本轮组数，默认 4")
    p_search.add_argument("--gap", type=int, default=None, help="组间隔秒，默认词包 45，不能低于平台最小间隔")
    p_search.add_argument("--limit", type=int, default=8)
    p_search.add_argument("--refresh", action="store_true",
                          help="今日已采过也重查（默认跳过，避免重复请求）")
    p_board.add_argument("--side", default="source", choices=["source", "retail"])
    p_pick = pack_sub.add_parser("pick", help="勾选货源")
    pick_sub = p_pick.add_subparsers(dest="pick_cmd", required=True)
    pk_set = pick_sub.add_parser("set")
    pk_set.add_argument("--platform", required=True)
    pk_set.add_argument("--item-id", required=True)
    pk_set.add_argument("--pack", default=None)
    pk_import = pick_sub.add_parser("import")
    pk_import.add_argument("--file", required=True)
    pk_import.add_argument("--pack", default=None)
    pick_sub.add_parser("list")
    pick_sub.add_parser("clear")

    p_new = pack_sub.add_parser("new", help="创建新词包（保底 20 组，防泛词，防重复）")
    p_new.add_argument("--id", required=True, help="词包唯一标识")
    p_new.add_argument("--theme", required=True, help="词包方向主题")
    p_new.add_argument("--keywords", default=None, help="逗号分隔关键词，至少 20 组")
    p_new.add_argument("--from-ai", default=None, help="从文件导入 AI 生成的词（纯文本或 JSON）")
    p_new.add_argument("--from-file", default=None, help="从词表文件导入（与 --from-ai 等价）")

    p_mark = pack_sub.add_parser("mark", help="人工标记同款或排除（R7）")
    p_mark.add_argument("--source-platform", default="1688", help="货源平台，默认 1688")
    p_mark.add_argument("--source-item-id", required=True, help="货源商品 ID")
    p_mark.add_argument("--target-platform", required=True, help="对照零售平台")
    p_mark.add_argument("--target-item-id", required=True, help="对照零售商品 ID")
    p_mark.add_argument("--status", required=True, choices=list(match_store.STATUSES), help="标记状态")
    p_mark.add_argument("--reason", default="", help="标记理由")

    pack_sub.add_parser("list", help="查看所有已有词包")

    p_ea = pack_sub.add_parser("export-analysis", help="导出 AI 分析包（不含任何凭据）")
    p_ea.add_argument("--pack", default="magnetic-dressup")

    p_bf = pack_sub.add_parser("backfill-images", help="离线回填历史缺失主图（R6）")
    p_bf.add_argument("--pack", default="plush-pillow")

    p_sm = pack_sub.add_parser("summary", help="生成批次采集覆盖与缺口摘要（R8）")
    p_sm.add_argument("--pack", default="plush-pillow")

    p_hl = pack_sub.add_parser("health", help="数据源健康度巡检（R9）")
    p_hl.add_argument("--days", type=int, default=7, help="回溯天数，默认 7 天")

    args = parser.parse_args(argv)
    if args.cmd == "session":
        return cmd_session(args.session_cmd, args.site, getattr(args, "context_id", None),
                           getattr(args, "confirm_active_tab", False))
    if args.cmd == "platform":
        return cmd_platform(args.platform_cmd, getattr(args, "platform", None),
                            getattr(args, "keyword", None),
                            getattr(args, "platforms", None),
                            getattr(args, "limit", 15),
                            getattr(args, "json", False),
                            getattr(args, "verbose", False),
                            top=getattr(args, "top", 10),
                            sort=getattr(args, "sort", "price-asc"),
                            fmt=getattr(args, "format", "text"),
                            history_id=getattr(args, "id", None),
                            refetch=getattr(args, "refetch", False),
                            lowest=getattr(args, "lowest", False),
                            level=getattr(args, "level", ""),
                            log_limit=getattr(args, "limit", 50),
                            item_id=getattr(args, "item_id", None),
                            detail_top=getattr(args, "detail_top", 3),
                            source=getattr(args, "source", None),
                            target=getattr(args, "target", None),
                            reason=getattr(args, "reason", None),
                            mode=getattr(args, "mode", "dropship"))
    if args.cmd == "source":
        if args.source_cmd == "doctor":
            return cmd_source_doctor()
        return cmd_source_search(args.keyword, args.limit)
    if args.cmd == "market":
        platforms = [p.strip() for p in args.platforms.split(",") if p.strip()]
        return cmd_market_compare(args.keyword, platforms, args.limit, args.detail)
    if args.cmd == "hot":
        return cmd_hot_scan(args.keyword, args.limit)
    if args.cmd == "opportunity":
        platforms = [p.strip() for p in args.platforms.split(",") if p.strip()]
        sell = Decimal(args.sell_price) if args.sell_price else None
        return cmd_opportunity_scan(args.keyword, args.source, platforms, args.limit,
                                    args.top, sell, args.fulfilment, args.detail)
    if args.cmd == "match":
        return cmd_match(args.match_cmd, getattr(args, "source_platform", None),
                         getattr(args, "source_item_id", None),
                         getattr(args, "target_platform", None),
                         getattr(args, "target_item_id", None),
                         getattr(args, "status", None), getattr(args, "reason", ""),
                         getattr(args, "file", None))
    if args.cmd == "dataset":
        if args.dataset_cmd == "import":
            return cmd_dataset_import(args.dataset, args.sources, args.listings,
                                      args.matches, args.template)
        if args.dataset_cmd == "analyze":
            sell = Decimal(args.sell_price) if args.sell_price else None
            return cmd_dataset_analyze(args.dataset, args.source_platform, sell,
                                       args.keyword, args.top, args.snapshot, args.publish)
        if args.dataset_cmd == "show":
            return cmd_dataset_show(args.dataset, args.source_id)
        return cmd_dataset_export(args.dataset, args.target, args.format)
    if args.cmd == "demo":
        return cmd_demo()
    if args.cmd == "watch":
        return cmd_watch_once(args.config)
    if args.cmd == "serve":
        from wangfengqi.serve import run_server
        return run_server(args.port)
    if args.cmd == "trend":
        return cmd_trend_show(args.platform)
    if args.cmd == "pack":
        if args.pack_cmd == "search":
            return cmd_pack_search(args.pack, args.side, args.from_index, args.count,
                                   args.gap, args.limit, args.keywords, args.file,
                                   args.refresh)
        if args.pack_cmd == "board":
            return cmd_pack_board(args.pack, args.side, args.keywords, args.file)
        if args.pack_cmd == "compare":
            return cmd_pack_compare(args.pack, args.keywords, args.file)
        if args.pack_cmd == "new":
            from_ai = getattr(args, "from_ai", None) or getattr(args, "from_file", None)
            return cmd_pack_new(args.id, args.theme, args.keywords, from_ai)
        if args.pack_cmd == "list":
            return cmd_pack_list_packs()
        if args.pack_cmd == "export-analysis":
            return cmd_pack_export_analysis(args.pack)
        if args.pack_cmd == "backfill-images":
            return cmd_pack_backfill_images(args.pack)
        if args.pack_cmd == "summary":
            return cmd_pack_summary(args.pack)
        if args.pack_cmd == "health":
            return cmd_pack_health(args.days)
        if args.pack_cmd == "mark":
            return cmd_pack_mark(args.source_platform, args.source_item_id,
                                 args.target_platform, args.target_item_id,
                                 args.status, args.reason)
        if args.pack_cmd == "pick":
            return cmd_pack_pick(args.pick_cmd, getattr(args, "platform", None),
                                 getattr(args, "item_id", None), getattr(args, "file", None),
                                 getattr(args, "pack", None))
    return 1
