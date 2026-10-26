"""Turn a CSV dataset into the same evidence cards the scraper path produces.

Sharing one card builder matters: the price-evidence gate, the four-state verdict
and the pricing assumptions must not diverge between the online and offline paths
(docs/02 section 8, docs/03 section 5 "provider 输出统一字段").

Everything here is offline: no browser, no network, no account.
"""
from __future__ import annotations

import json
from decimal import Decimal
from pathlib import Path

from pathlib import Path

from wangfengqi import matches as match_store
from wangfengqi.dataset import Dataset, DatasetError, ListingRow, SourceRow, _price_column
from wangfengqi.normalize import CleanItem, parse_sales
from wangfengqi.pricing import FULFILMENT_DROPSHIP, FULFILMENT_SELF_STOCK
from wangfengqi.reports import (attach_listing_samples, build_compare_html,
                                build_evidence_card, build_summary_table, write_report)


def _source_item(row: SourceRow, platform: str) -> CleanItem:
    price = _price_column(row.price, row.price_high, None, None,
                          Path("sources.csv"), 0)
    return CleanItem(
        platform=platform, item_id=row.source_id,
        title=row.specs_text(), title_raw=row.specs_text(), title_cleaned=False,
        url=row.url or None, price=price, seller=row.seller or None,
        seller_raw=row.seller or None, seller_cleaned=False, sales=parse_sales(None),
        extra={"moq_text": row.moq_text or None, "stock_status": row.stock_status or None,
               "collected_at": row.collected_at or None, "data_kind": row.data_kind,
               "image_url": row.image_url or None},
    )


def _listing_item(row: ListingRow, path: Path | None = None, line: int = 0) -> CleanItem:
    price = _price_column(row.price, row.price_high, row.effective_price, row.conditions,
                          path or Path("listings.csv"), line)
    return CleanItem(
        platform=row.platform, item_id=row.listing_id,
        title=row.specs_text(), title_raw=row.specs_text(), title_cleaned=False,
        url=row.url or None, price=price, seller=row.shop_type or None,
        seller_raw=row.shop_type or None, seller_cleaned=False, sales=parse_sales(None),
        extra={"shop_type": row.shop_type or None, "collected_at": row.collected_at or None,
               "data_kind": row.data_kind, "image_url": row.image_url or None,
               "listing_shipping": str(row.shipping)
               if row.shipping is not None else None},
    )


def _known_matches(dataset: Dataset) -> dict:
    store: dict = {}
    for record in dataset.matches:
        key = match_store.pair_key("*", record["source_id"],
                                   record["listing_platform"], record["listing_id"])
        store[key] = {
            "source_platform": "*", "source_item_id": record["source_id"],
            "target_platform": record["listing_platform"],
            "target_item_id": record["listing_id"], "status": record["status"],
            "reason": record["reason"], "confirmed_at": record["confirmed_at"],
        }
    return store


def analyze(dataset: Dataset, assumptions, *, source_platform: str = "1688",
            sell_price: Decimal | None = None, keyword: str | None = None,
            top: int = 0) -> dict:
    """Build one card per source row, reusing the online card builder."""
    from wangfengqi.cli import _build_candidate  # lazy: cli imports this module

    if not dataset.sources:
        raise DatasetError("数据集里没有货源行，无法分析。")
    known = _known_matches(dataset)
    listing_path = Path("listings.csv")
    targets = [_listing_item(row, listing_path, index + 2)
               for index, row in enumerate(dataset.listings)]
    source_role = {
        "label": ("批发/工厂" if dataset.data_kind == "real" else "模拟货源"),
        "source_mode": "wholesale",
        "cost_note": "CSV 数据集：采购价与运费按文件填写，未核实部分保持为空。",
    }
    rows = dataset.sources[:top] if top else dataset.sources
    cards = []
    for row in rows:
        dropship = row.dropship is not False and row.price is not None
        fulfilment = FULFILMENT_DROPSHIP if dropship else FULFILMENT_SELF_STOCK
        card = _build_candidate(
            keyword or dataset.name, _source_item(row, source_platform), targets,
            assumptions, sell_price, source_platform, fulfilment, source_role,
            downstream_keyword=keyword or dataset.name, known_matches=known,
        )
        card["dataset"] = {"name": dataset.name, "data_kind": dataset.data_kind,
                           "source_id": row.source_id,
                           "moq_text": row.moq_text or None,
                           "stock_status": row.stock_status or None,
                           "dropship": None if row.dropship is None else row.dropship,
                           "source_shipping": None if row.shipping is None
                           else str(row.shipping),
                           "collected_at": row.collected_at or None}
        cards.append(card)
    attach_listing_samples(cards)
    return {"dataset": dataset.name, "data_kind": dataset.data_kind,
            "source_platform": source_platform,
            "platforms": sorted({row.platform for row in dataset.listings}),
            "notes": dataset.notes, "cards": cards}


def render(analysis: dict, collected_at: str) -> str:
    kind = analysis["data_kind"]
    label = "模拟数据（不得当作真实机会）" if kind == "synthetic" else "真实小样本"
    title = ("# 候选证据卡（模拟数据）" if kind == "synthetic" else "# 候选证据卡")
    body = [f"{title} · {analysis['dataset']} · {collected_at}", "",
            f"> 数据性质：{label}。假设情景，不是实测利润。匹配未确认时不可据此上架。", ""]
    for note in analysis.get("notes") or []:
        body.append(f"> {note}")
    if analysis.get("notes"):
        body.append("")
    body.extend(["## 概要", "", build_summary_table(analysis["cards"]), ""])
    for card in analysis["cards"]:
        body.append(build_evidence_card(card))
    return "\n".join(body)


def write_outputs(analysis: dict, output_dir: Path, collected_at: str) -> dict[str, Path]:
    paths = {}
    paths["markdown"] = write_report(output_dir / "report.md", render(analysis, collected_at))
    paths["json"] = write_report(output_dir / "report.json",
                                 json.dumps(analysis["cards"], ensure_ascii=False, indent=2))
    paths["compare_html"] = write_report(
        output_dir / "compare.html",
        build_compare_html(analysis["dataset"], collected_at, analysis["cards"]))
    from wangfengqi.reports import build_ui_run, write_ui_run

    # The wfq.ui.v1 envelope lets the frontend read a dataset run the same way it
    # reads a scraped run. It is written inside the dataset folder, not published.
    payload = build_ui_run(
        kind="dataset", run_id=f"dataset-{analysis['dataset']}-{collected_at[:10]}",
        keyword=analysis["dataset"], collected_at=collected_at, cards=analysis["cards"],
        artifacts={name: str(path) for name, path in paths.items()},
        source=analysis.get("source_platform"),
        platforms=analysis.get("platforms") or [])
    payload["data_kind"] = analysis["data_kind"]
    paths["ui"] = write_ui_run(payload, runs_dir=output_dir / "runs",
                               frontend_latest=output_dir / "ui.json")
    return paths


def publish_to_frontend(analysis: dict, collected_at: str) -> Path:
    """Publish a real dataset run to the frontend slot the query page reads.

    Only real datasets reach this function; the caller refuses synthetic data so a
    simulation can never be displayed as a live opportunity.
    """
    if analysis.get("data_kind") != "real":
        raise DatasetError("只有真实数据集可以发布到前端。")
    from wangfengqi.reports import build_ui_run, write_ui_run

    payload = build_ui_run(
        kind="dataset", run_id=f"dataset-{analysis['dataset']}-{collected_at[:10]}",
        keyword=analysis["dataset"], collected_at=collected_at, cards=analysis["cards"],
        artifacts={}, source=analysis.get("source_platform"),
        platforms=analysis.get("platforms") or [])
    payload["data_kind"] = "real"
    return write_ui_run(payload, mirror_frontend=True)


def snapshot(analysis: dict, output_dir: Path, collected_at: str) -> Path:
    """Small dated dataset snapshot for later comparison (docs/03 section 3)."""
    """Small dated dataset snapshot for later comparison (docs/03 section 3)."""
    rows = []
    for card in analysis["cards"]:
        band = card.get("price_band") or {}
        rows.append({
            "source_id": (card.get("dataset") or {}).get("source_id"),
            "purchase": (card.get("source_offer") or {}).get("price_value"),
            "purchase_high": (card.get("source_offer") or {}).get("price_high"),
            "band_samples": band.get("samples"),
            "band_median": band.get("median"),
            "band_p25": band.get("p25"),
            "verdict": card.get("verdict"),
        })
    payload = {"dataset": analysis["dataset"], "data_kind": analysis["data_kind"],
               "collected_at": collected_at, "rows": rows}
    stamp = collected_at[:10]
    return write_report(output_dir / "snapshots" / f"{stamp}.json",
                        json.dumps(payload, ensure_ascii=False, indent=2))
