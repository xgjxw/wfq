"""CSV dataset input for the offline path (docs/02 section 3-4, docs/03 section 4).

Three inputs, exactly as the design doc names them:

- sources.csv   upstream supply: price, dropship flag, MOQ, shipping, stock, data kind
- listings.csv  downstream quotes: list price, conditional effective price, conditions
- matches.csv   human same-product decisions (also loadable via `match import`)

Rules taken from the docs:
- every row carries `data_kind`; real and synthetic data never mix in one dataset
  (docs/03 section 6);
- an invalid amount is an error naming file, line and field, never a silent zero
  (docs/02 section 8, docs/04 section 4);
- an unknown cost stays empty instead of becoming 0 (docs/04 section 2);
- duplicate ids are rejected rather than merged.
"""
from __future__ import annotations

import csv
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation
from pathlib import Path

DATA_KINDS = ("real", "synthetic")
_SOURCE_COLUMNS = ("source_id", "title", "price", "data_kind")
_LISTING_COLUMNS = ("listing_id", "platform", "title", "price", "data_kind")
# Optional but useful: the scraper stores a search thumbnail, and the human
# confirmation step needs the picture, not only the price (docs/02 section 6).
_IMAGE_COLUMNS = ("image_url", "main_image")


class DatasetError(ValueError):
    """A dataset problem that can be pointed at file, line and field."""


def _amount(text: str, path: Path, line: int, column: str, hint: str = "") -> Decimal | None:
    raw = (text or "").strip()
    if not raw:
        return None
    try:
        value = Decimal(raw)
    except InvalidOperation:
        extra = f"。{hint}" if hint else "（金额用十进制字符串，最多两位小数）"
        raise DatasetError(f"{path.name} 第 {line} 行 {column} 不是合法金额：{raw!r}{extra}")
    if value < 0:
        raise DatasetError(f"{path.name} 第 {line} 行 {column} 不能为负：{raw!r}")
    if value.as_tuple().exponent < -2:
        raise DatasetError(f"{path.name} 第 {line} 行 {column} 超过两位小数：{raw!r}")
    return value


_SHIPPING_HINT = "运费只填金额；包邮请填 0.00，并把「包邮」写进 shipping_note 列。"


def _kind(text: str, path: Path, line: int) -> str:
    kind = (text or "").strip().lower()
    if kind in ("模拟", "演示", "synthetic", "demo"):
        return "synthetic"
    if kind in ("真实", "real"):
        return "real"
    raise DatasetError(f"{path.name} 第 {line} 行 data_kind 必须是 real 或 synthetic，"
                       f"收到 {text!r}。数据性质不能省略，模拟数据不得混入真实数据集。")


def _flag(text: str, path: Path, line: int, column: str) -> bool | None:
    raw = (text or "").strip().lower()
    if not raw:
        return None
    if raw in ("是", "true", "1", "yes", "y"):
        return True
    if raw in ("否", "false", "0", "no", "n"):
        return False
    raise DatasetError(f"{path.name} 第 {line} 行 {column} 只能填是/否，收到 {text!r}")


def _price_column(price: Decimal | None, price_high: Decimal | None,
                  effective: Decimal | None, conditions: str | None, path: Path,
                  line: int):
    """Separate list price, conditional price, unbound range and confirmed price.

    docs/09 section 4 keeps these apart; a conditional or range price is never
    promoted to an unconditional effective price just because it is smaller.
    """
    from wangfengqi.normalize import PriceField
    from wangfengqi.status import FieldStatus

    if price is not None and price_high is not None and price_high < price:
        raise DatasetError(f"{path.name} 第 {line} 行 price_high 小于 price，"
                           "区间上下界写反了。")
    if conditions and conditions.strip():
        value = effective if effective is not None else price
        return PriceField(raw=str(value) if value is not None else None, value=value,
                          conditions=conditions.strip(), status=FieldStatus.PARTIAL)
    if price_high is not None:
        # A price range is not bound to a colour/size SKU, so it stays partial and
        # is excluded from the market band by the price-evidence gate.
        low = price if price is not None else price_high
        raw = f"{low}-{price_high}" if price is not None else str(price_high)
        return PriceField(raw=raw, value=low, value_high=price_high,
                          status=FieldStatus.PARTIAL)
    if effective is not None:
        return PriceField(raw=str(effective), value=effective, status=FieldStatus.OK)
    if price is None:
        return PriceField(raw=None, status=FieldStatus.UNKNOWN)
    return PriceField(raw=str(price), value=price, status=FieldStatus.OK)


@dataclass
class SourceRow:
    source_id: str
    title: str
    specs: str
    price: Decimal | None
    price_high: Decimal | None
    dropship: bool | None
    moq_text: str
    shipping: Decimal | None
    stock_status: str
    url: str
    collected_at: str
    data_kind: str
    seller: str = ""
    image_url: str = ""

    def specs_text(self) -> str:
        return " ".join(part for part in (self.title, self.specs) if part)


@dataclass
class ListingRow:
    listing_id: str
    platform: str
    title: str
    specs: str
    price: Decimal | None
    price_high: Decimal | None
    effective_price: Decimal | None
    conditions: str
    shipping: Decimal | None
    shop_type: str
    url: str
    collected_at: str
    data_kind: str
    shipping_note: str = ""
    image_url: str = ""

    def specs_text(self) -> str:
        return " ".join(part for part in (self.title, self.specs) if part)


@dataclass
class Dataset:
    name: str
    data_kind: str
    sources: list[SourceRow] = field(default_factory=list)
    listings: list[ListingRow] = field(default_factory=list)
    matches: list[dict] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)


def _rows(path: Path, required: tuple[str, ...]) -> tuple[list[dict], list[str]]:
    if not path.exists():
        raise DatasetError(f"找不到输入文件：{path}")
    with path.open("r", encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        columns = set(reader.fieldnames or [])
        missing = [column for column in required if column not in columns]
        if missing:
            raise DatasetError(f"{path.name} 缺少必需列：{', '.join(missing)}")
        return list(reader), sorted(columns)


def _image(row: dict) -> str:
    """Optional image column. Only absolute http(s) URLs are kept."""
    for column in _IMAGE_COLUMNS:
        raw = (row.get(column) or "").strip()
        if not raw:
            continue
        if raw.startswith("//"):
            raw = "https:" + raw
        if raw.startswith(("https://", "http://")) and not raw.lower().startswith("javascript:"):
            return raw
    return ""


def _check_range(price: Decimal | None, price_high: Decimal | None, path: Path,
                 line: int) -> None:
    if price is not None and price_high is not None and price_high < price:
        raise DatasetError(f"{path.name} 第 {line} 行 price_high 小于 price，区间上下界写反了。")


def read_sources(path: Path) -> list[SourceRow]:
    rows, _ = _rows(path, _SOURCE_COLUMNS)
    seen: set[str] = set()
    result: list[SourceRow] = []
    for line, row in enumerate(rows, start=2):
        source_id = (row.get("source_id") or "").strip()
        if not source_id:
            raise DatasetError(f"{path.name} 第 {line} 行 source_id 为空。稳定 ID 不能省略。")
        if source_id in seen:
            raise DatasetError(f"{path.name} 第 {line} 行 source_id 重复：{source_id}")
        seen.add(source_id)
        if not (row.get("title") or "").strip():
            raise DatasetError(f"{path.name} 第 {line} 行 title 为空。")
        price = _amount(row.get("price"), path, line, "price")
        price_high = _amount(row.get("price_high"), path, line, "price_high")
        _check_range(price, price_high, path, line)
        result.append(SourceRow(
            source_id=source_id, title=(row.get("title") or "").strip(),
            specs=(row.get("specs") or "").strip(),
            price=price, price_high=price_high,
            dropship=_flag(row.get("dropship"), path, line, "dropship"),
            moq_text=(row.get("moq") or "").strip(),
            shipping=_amount(row.get("shipping"), path, line, "shipping", _SHIPPING_HINT),
            stock_status=(row.get("stock_status") or "").strip(),
            url=(row.get("url") or "").strip(),
            collected_at=(row.get("collected_at") or "").strip(),
            data_kind=_kind(row.get("data_kind"), path, line),
            seller=(row.get("seller") or "").strip(),
            image_url=_image(row),
        ))
    return result


def read_listings(path: Path) -> list[ListingRow]:
    rows, _ = _rows(path, _LISTING_COLUMNS)
    seen: set[str] = set()
    result: list[ListingRow] = []
    for line, row in enumerate(rows, start=2):
        listing_id = (row.get("listing_id") or "").strip()
        platform = (row.get("platform") or "").strip()
        if not listing_id:
            raise DatasetError(f"{path.name} 第 {line} 行 listing_id 为空。")
        if listing_id in seen:
            raise DatasetError(f"{path.name} 第 {line} 行 listing_id 重复：{listing_id}")
        seen.add(listing_id)
        if not platform:
            raise DatasetError(f"{path.name} 第 {line} 行 platform 为空。")
        if not (row.get("title") or "").strip():
            raise DatasetError(f"{path.name} 第 {line} 行 title 为空。")
        price = _amount(row.get("price"), path, line, "price")
        price_high = _amount(row.get("price_high"), path, line, "price_high")
        _check_range(price, price_high, path, line)
        result.append(ListingRow(
            listing_id=listing_id, platform=platform,
            title=(row.get("title") or "").strip(),
            specs=(row.get("specs") or "").strip(),
            price=price, price_high=price_high,
            effective_price=_amount(row.get("effective_price"), path, line, "effective_price"),
            conditions=(row.get("conditions") or "").strip(),
            shipping=_amount(row.get("shipping"), path, line, "shipping", _SHIPPING_HINT),
            shop_type=(row.get("shop_type") or "").strip(),
            url=(row.get("url") or "").strip(),
            collected_at=(row.get("collected_at") or "").strip(),
            data_kind=_kind(row.get("data_kind"), path, line),
            shipping_note=(row.get("shipping_note") or "").strip(),
            image_url=_image(row),
        ))
    return result


def read_matches(path: Path) -> list[dict]:
    if not path.exists():
        return []
    rows, columns = _rows(path, ("source_id", "listing_id", "status"))
    if "listing_platform" not in columns and "platform" not in columns:
        raise DatasetError(f"{path.name} 缺少列：listing_platform")
    result: list[dict] = []
    for line, row in enumerate(rows, start=2):
        status = (row.get("status") or "").strip().lower()
        if status not in ("confirmed", "rejected", "pending"):
            raise DatasetError(f"{path.name} 第 {line} 行 status 必须是 "
                               "confirmed/rejected/pending，收到 "
                               f"{row.get('status')!r}")
        result.append({
            "source_id": (row.get("source_id") or "").strip(),
            "listing_platform": (row.get("listing_platform") or row.get("platform") or "").strip(),
            "listing_id": (row.get("listing_id") or "").strip(),
            "status": status,
            "reason": (row.get("reason") or "").strip(),
            "confirmed_at": (row.get("confirmed_at") or "").strip(),
        })
    return result


def load(dataset_dir: Path, name: str | None = None) -> Dataset:
    """Load one dataset directory and enforce a single data kind."""
    dataset_dir = Path(dataset_dir)
    sources = read_sources(dataset_dir / "sources.csv")
    listings = read_listings(dataset_dir / "listings.csv")
    matches = read_matches(dataset_dir / "matches.csv")
    kinds = {row.data_kind for row in sources} | {row.data_kind for row in listings}
    if len(kinds) > 1:
        raise DatasetError(
            f"{dataset_dir} 混用了真实与模拟数据（{'/'.join(sorted(kinds))}）。"
            "docs/03 第 6 节要求两者独立命名空间，请拆成两个目录。")
    kind = kinds.pop() if kinds else "real"
    notes = []
    if kind == "synthetic":
        notes.append("本数据集为模拟数据，只用于验证计算与流程，不得当作真实机会。")
    unknown_cost = [row.source_id for row in sources
                    if row.price is None or row.shipping is None]
    if unknown_cost:
        notes.append("以下货源的采购价或运费未知，不会被当成 0："
                     + "、".join(unknown_cost[:10]))
    return Dataset(name=name or dataset_dir.name, data_kind=kind, sources=sources,
                   listings=listings, matches=matches, notes=notes)


def write_template(directory: Path) -> list[Path]:
    """Blank templates with the documented columns (docs/02 section 4)."""
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    written = []
    for filename, columns, sample in (
        ("sources.csv", ("source_id", "title", "specs", "price", "price_high", "dropship",
                         "moq", "shipping", "stock_status", "url", "seller", "image_url",
                         "collected_at", "data_kind"),
         ["S001", "示例商品 500ml 单只", "304不锈钢 500ml 单只", "6.50", "", "是",
          "1件起批", "5.00", "有货", "https://example.invalid/s001", "示例供应商", "",
          "2026-10-16T10:00:00+08:00", "synthetic"]),
        ("listings.csv", ("listing_id", "platform", "title", "specs", "price",
                          "price_high", "effective_price", "conditions", "shipping",
                          "shipping_note", "shop_type", "url", "image_url",
                          "collected_at", "data_kind"),
         ["L001", "taobao", "示例商品 500ml 单只", "304不锈钢 500ml 单只", "29.90", "",
          "", "", "0.00", "包邮", "白牌店", "https://example.invalid/l001", "",
          "2026-10-16T10:00:00+08:00", "synthetic"]),
        ("matches.csv", ("source_id", "listing_platform", "listing_id", "status",
                         "reason", "confirmed_at"),
         ["S001", "taobao", "L001", "confirmed", "人工核对规格一致",
          "2026-10-16T12:00:00+08:00"]),
    ):
        path = directory / filename
        path.write_text(",".join(columns) + "\r\n" + ",".join(sample) + "\r\n",
                        encoding="utf-8-sig")
        written.append(path)
    return written
