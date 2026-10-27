"""把「人工确认后的比价结果」导出成 Markdown + Excel。

为什么放 Python：Node 侧没有 xlsx 库，而 Python 侧 openpyxl 已经在
price_list.py 里用过。导出格式只保留这一份实现，CLI 与界面都调它，
避免两边排版不一致。

用法（由 desktop/export.cjs 调用，也可单独跑）：

    python -m wangfengqi.export_compare <payload.json> [--out-dir DIR]

payload.json 就是 core.compareConfirmed(...) 的输出。
输出两个文件的绝对路径（JSON），失败时非零退出并打印原因。
"""
from __future__ import annotations

import argparse
import io
import json
import sys
from datetime import datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
DEFAULT_OUT_DIR = ROOT / "data" / "比价"

PLATFORM_LABEL = {
    "1688": "1688",
    "taobao": "淘宝",
    "jd": "京东",
    "pdd": "拼多多",
    "douyin": "抖店",
    "gwdang": "购物党",
    "manmanbuy": "慢慢买",
}

KIND_LABEL = {
    "listing": "可上架",
    "peer": "同为批发",
    "reference": "比价站参考价",
}


def _plat(name: Any) -> str:
    return PLATFORM_LABEL.get(str(name), str(name) if name else "—")


def _title(payload: dict) -> str:
    """标题：关键词优先，其次首个商品名（compare-confirmed 可以不给关键词）。"""
    raw = (payload.get("keyword") or "").strip()
    if raw:
        return raw
    groups = payload.get("groups") or []
    return ((groups[0].get("title") or "")[:28] if groups else "") or "比价"


def _money(value: Any) -> str:
    if value is None or value == "":
        return "价格未知"
    try:
        num = float(value)
    except (TypeError, ValueError):
        return str(value)
    return f"¥{num:g}"


def _pct(value: Any) -> str:
    if value is None:
        return "—"
    try:
        return f"{float(value) * 100:g}%"
    except (TypeError, ValueError):
        return str(value)


def _stamp(payload: dict, fallback: str) -> str:
    raw = payload.get("observedAt") or ""
    try:
        return datetime.fromisoformat(str(raw).replace("Z", "+00:00")).strftime("%Y-%m-%d %H:%M")
    except ValueError:
        return fallback


def _flat_rows(payload: dict) -> dict[str, list[list[Any]]]:
    """把 payload 摊平成四张表。"""
    groups = payload.get("groups") or []
    summary_rows: list[list[Any]] = []
    source_rows: list[list[Any]] = []
    listing_rows: list[list[Any]] = []
    ref_rows: list[list[Any]] = []

    for g in groups:
        title = g.get("title") or ""
        cost = g.get("cost") or {}
        plans = [t for t in (g.get("targets") or []) if t.get("kind") == "listing"]
        best = plans[0] if plans else None

        summary_rows.append([
            g.get("groupId") or "",
            title,
            (g.get("sources") or [{}])[0].get("price"),
            cost.get("total"),
            len(g.get("sources") or []),
            len(g.get("targets") or []),
            _plat(best.get("platform")) if best else "",
            best.get("price") if best else "",
            best.get("contribution") if best else "",
            best.get("verdict") if best else "还没有可上架平台",
        ])

        for sp in g.get("sources") or []:
            source_rows.append([
                g.get("groupId") or "",
                title,
                _plat(sp.get("platform")),
                sp.get("specName") or "（无规格名）",
                sp.get("price"),
                sp.get("stock"),
                sp.get("moq"),
                sp.get("shipping"),
                sp.get("priceSource"),
            ])

        for t in g.get("targets") or []:
            if t.get("kind") == "listing":
                listing_rows.append([
                    g.get("groupId") or "",
                    title,
                    _plat(t.get("platform")),
                    t.get("price"),
                    t.get("listPrice"),
                    _pct(t.get("feeRate")),
                    t.get("fee"),
                    t.get("contribution"),
                    t.get("breakeven"),
                    t.get("targetPrice"),
                    {"recommended": "★ 推荐", "possible": "勉强可做", "no_margin": "不建议"}.get(t.get("verdict"), t.get("verdict")),
                    t.get("title") or "",
                    t.get("url") or "",
                ])
            else:
                ref_rows.append([
                    g.get("groupId") or "",
                    title,
                    KIND_LABEL.get(t.get("kind"), t.get("kind")),
                    _plat(t.get("platform")),
                    t.get("price"),
                    t.get("gap"),
                    t.get("gapPct"),
                    t.get("note") or "",
                    t.get("title") or "",
                    t.get("url") or "",
                ])

    return {
        "summary": summary_rows,
        "sources": source_rows,
        "listings": listing_rows,
        "refs": ref_rows,
    }


SUMMARY_HEAD = ["组", "商品", "货源价", "到手成本", "货源档位", "对比项", "推荐平台", "上架价", "单件贡献", "判定"]
SOURCE_HEAD = ["组", "商品", "平台", "规格", "价格", "库存", "起批", "运费", "价格来源"]
LISTING_HEAD = ["组", "商品", "平台", "上架价", "划线价", "佣金率", "佣金", "单件贡献", "保本价", "达目标需", "判定", "对标商品", "链接"]
REF_HEAD = ["组", "商品", "类型", "平台", "价格", "价差", "价差%", "说明", "商品", "链接"]


def build_markdown(payload: dict) -> str:
    rows = _flat_rows(payload)
    assumptions = payload.get("assumptions") or {}
    mode = "一件代发（零货源）" if assumptions.get("mode") == "dropship" else "自己囤货发货"
    summary = payload.get("summary") or {}

    lines: list[str] = []
    lines.append(f"# {_title(payload)} · 比价结果")
    lines.append("")
    lines.append(f"- 页面抓取值：{_stamp(payload, '未知')}")
    lines.append(f"- 业务模式：{mode}")
    lines.append(
        f"- 货源组 {summary.get('groupCount', 0)} 个 · 对比项 {summary.get('targetCount', 0)} 个 · "
        f"保守口径下 {summary.get('conservativePositiveCount', 0)} 组有空间"
    )
    lines.append("- **只统计人工确认过的配对**，未核对过的商品不参与比价")
    lines.append("")

    if not rows["summary"]:
        lines.append("（没有可导出的货源组：先标货源并勾选对比项）")
        lines.append("")

    for g in payload.get("groups") or []:
        gid = g.get("groupId") or ""
        title = g.get("title") or ""
        cost = g.get("cost") or {}
        lines.append(f"## {gid} {title}")
        lines.append("")

        lines.append("**货源**")
        lines.append("")
        lines.append("| 平台 | 规格 | 价格 | 库存 | 起批 | 运费 | 价格来源 |")
        lines.append("|---|---|---|---|---|---|---|")
        for sp in g.get("sources") or []:
            lines.append(
                f"| {_plat(sp.get('platform'))} | {sp.get('specName') or '—'} | {_money(sp.get('price'))} | "
                f"{sp.get('stock') if sp.get('stock') is not None else '—'} | "
                f"{sp.get('moq') if sp.get('moq') is not None else '—'} | "
                f"{_money(sp.get('shipping')) if sp.get('shipping') is not None else '—'} | "
                f"{sp.get('priceSource')} |"
            )
        lines.append("")
        lines.append(
            f"**到手成本 {_money(cost.get('total'))}**"
            f" = {_money(cost.get('purchase'))} 采购"
            + (f" + {_money(cost.get('shipping'))} 运费" if cost.get("shipping") else "")
            + (f" + {_money(cost.get('packaging'))} 包装" if cost.get("packaging") else "")
            + (f" + {_money(cost.get('afterSales'))} 售后计提" if cost.get("afterSales") else "")
        )
        lines.append("")

        plans = [t for t in (g.get("targets") or []) if t.get("kind") == "listing"]
        refs = [t for t in (g.get("targets") or []) if t.get("kind") != "listing"]

        if plans:
            lines.append("**上架方案（零售渠道，扣佣金后算单件贡献）**")
            lines.append("")
            lines.append("| 平台 | 上架价 | 划线价 | 佣金率 | 佣金 | 单件贡献 | 保本价 | 达目标需 | 判定 |")
            lines.append("|---|---|---|---|---|---|---|---|---|")
            for t in plans:
                verdict = {"recommended": "★ 推荐", "possible": "勉强可做", "no_margin": "不建议"}.get(
                    t.get("verdict"), t.get("verdict")
                )
                lines.append(
                    f"| {_plat(t.get('platform'))} | {_money(t.get('price'))} | "
                    f"{_money(t.get('listPrice')) if t.get('listPrice') else '—'} | "
                    f"{_pct(t.get('feeRate'))} | {_money(t.get('fee'))} | {_money(t.get('contribution'))} | "
                    f"{_money(t.get('breakeven'))} | {_money(t.get('targetPrice'))} | {verdict} |"
                )
            lines.append("")
        else:
            lines.append("**上架方案**：还没有可上架的零售平台（只能作价差参考）")
            lines.append("")

        if refs:
            lines.append("**参考价（批发同行 / 第三方比价站，不算上架平台）**")
            lines.append("")
            lines.append("| 类型 | 平台 | 价格 | 价差 | 价差% | 说明 |")
            lines.append("|---|---|---|---|---|---|")
            for t in refs:
                lines.append(
                    f"| {KIND_LABEL.get(t.get('kind'), t.get('kind'))} | {_plat(t.get('platform'))} | "
                    f"{_money(t.get('price'))} | {_money(t.get('gap'))} | "
                    f"{t.get('gapPct') if t.get('gapPct') is not None else '—'} | {t.get('note') or ''} |"
                )
            lines.append("")

        lines.append("**明细条目**")
        lines.append("")
        for t in plans or []:
            lines.append(f"- [{t.get('title')}]({t.get('url') or ''}) — {_plat(t.get('platform'))} {_money(t.get('price'))}")
        for t in refs or []:
            lines.append(
                f"- [{t.get('title')}]({t.get('url') or ''}) — {_plat(t.get('platform'))} {_money(t.get('price'))}"
                f"（{KIND_LABEL.get(t.get('kind'), t.get('kind'))}）"
            )
        lines.append("")

    lines.append("## 口径")
    lines.append("")
    for caveat in payload.get("caveats") or []:
        lines.append(f"- {caveat}")
    lines.append("")
    return "\n".join(lines)


def build_xlsx(path: Path, payload: dict) -> Path:
    from openpyxl import Workbook
    from openpyxl.styles import Alignment, Font, PatternFill
    from openpyxl.utils import get_column_letter

    rows = _flat_rows(payload)
    wb = Workbook()

    head_fill = PatternFill("solid", fgColor="EDEBFF")
    head_font = Font(bold=True, color="3A3363")

    def sheet(ws, head, data, widths):
        ws.append(head)
        for cell in ws[1]:
            cell.fill = head_fill
            cell.font = head_font
            cell.alignment = Alignment(vertical="center")
        for row in data:
            ws.append(row)
        for i, width in enumerate(widths, start=1):
            ws.column_dimensions[get_column_letter(i)].width = width
        ws.freeze_panes = "A2"

    ws = wb.active
    ws.title = "汇总"
    sheet(ws, SUMMARY_HEAD, rows["summary"], [6, 34, 10, 12, 10, 8, 12, 10, 12, 14])

    sheet(wb.create_sheet("货源与成本"), SOURCE_HEAD, rows["sources"], [6, 34, 8, 22, 10, 10, 8, 10, 14])
    sheet(wb.create_sheet("上架方案"), LISTING_HEAD, rows["listings"], [6, 34, 8, 10, 10, 9, 9, 12, 10, 12, 14, 34, 40])
    sheet(wb.create_sheet("参考价"), REF_HEAD, rows["refs"], [6, 34, 14, 8, 10, 10, 9, 40, 34, 40])

    caveat_ws = wb.create_sheet("口径")
    caveat_ws.append(["说明"])
    for cell in caveat_ws[1]:
        cell.fill = head_fill
        cell.font = head_font
    for caveat in payload.get("caveats") or []:
        caveat_ws.append([caveat])
    caveat_ws.column_dimensions["A"].width = 110

    path.parent.mkdir(parents=True, exist_ok=True)
    wb.save(path)
    return path


def export(payload: dict, out_dir: Path | None = None) -> dict[str, str]:
    out_dir = Path(out_dir) if out_dir else DEFAULT_OUT_DIR
    out_dir.mkdir(parents=True, exist_ok=True)

    raw_keyword = (payload.get("keyword") or "").strip()
    if not raw_keyword:
        # compare-confirmed 可以不给关键词，用首个商品名兜底，别产出「比价-比价-…」
        groups = payload.get("groups") or []
        raw_keyword = (groups[0].get("title") or "")[:24] if groups else ""
    keyword = raw_keyword.replace("/", "_").replace("\\", "_").strip() or "比价"
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    base = f"比价-{keyword}-{stamp}"

    md_path = out_dir / f"{base}.md"
    xlsx_path = out_dir / f"{base}.xlsx"

    with io.open(md_path, "w", encoding="utf-8") as handle:
        handle.write(build_markdown(payload))
    build_xlsx(xlsx_path, payload)

    return {"markdown": str(md_path.resolve()), "xlsx": str(xlsx_path.resolve())}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m wangfengqi.export_compare")
    parser.add_argument("payload", help="compareConfirmed 输出的 JSON 文件")
    parser.add_argument("--out-dir", default=None, help="输出目录（默认 data/比价）")
    args = parser.parse_args(argv)

    try:
        with io.open(args.payload, "r", encoding="utf-8") as handle:
            payload = json.load(handle)
    except (OSError, ValueError) as exc:
        print(f"读取 payload 失败：{exc}", file=sys.stderr)
        return 2

    try:
        paths = export(payload, Path(args.out_dir) if args.out_dir else None)
    except Exception as exc:  # noqa: BLE001 - 导出失败要把原因原样带回给调用方
        print(f"导出失败：{exc}", file=sys.stderr)
        return 2

    print(json.dumps(paths, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
