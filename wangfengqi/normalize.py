"""Normalize messy platform text. Never invent values; keep raw alongside cleaned."""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal, InvalidOperation

from wangfengqi.status import FieldStatus, SalesKind

# Leading junk that platforms prepend to seller names, e.g.
#   "已售40万+3万+人种草浪莎京东自营"
#   "149券满1享5折节日价保猫人京东自营旗舰店"
# The cleaner consumes a contiguous run of these tokens from the start only.
_JD_JUNK_TOKEN = re.compile(
    r"(?:"
    r"[券折满享节价保领减降限时秒杀补贴包邮赠礼卡元起邮广告日天元万]"
    r"|已售[\d\.\+万]*"
    r"|[\d\.\+万]*人?(?:种草|付款|看过|收藏|购买|加购)"
    r"|飙升[\d\.]*倍?"
    r"|[\d\.]*倍"
    r"|种草飙升[\d\.]+倍"
    r"|好评[\d\.\+万]*"
    r"|日销[\d\.\+万]*"
    r"|[\d\.\+%]+"
    r"|[|丨·・、,，/\\\-—\s]+"
    r")"
)

# Trailing badge text appended to JD titles
_JD_TRAIL_JUNK = re.compile(r"(?:热卖榜第\d+名|广告|自营)+$")

# Front-end template artifacts that leak into displayed text.
# The artifact may run straight into Chinese text, e.g. "undefined尼龙合金腰带".
_JS_ARTIFACT = re.compile(
    r"^(?:undefined|null|NaN)(?:[\s:：\-—]+)?(?=[\u4e00-\u9fff]|$)",
    re.IGNORECASE,
)

_MIN_SHOP_CHARS = 4


_AMOUNT = re.compile(r"(\d+(?:\.\d+)?)")
_CONDITION = re.compile(r"[（(]([^）)]*)[）)]")
# "14.90-42.90" or "14.90~42.90" is a real range; "56.46元+0.44元" is not.
_RANGE = re.compile(r"(\d+(?:\.\d+)?)\s*[-~至]\s*(\d+(?:\.\d+)?)")

_CN_UNITS = {
    "万": Decimal("10000"),
}


def _to_decimal(text: str) -> Decimal | None:
    try:
        return Decimal(text)
    except (InvalidOperation, TypeError):
        return None


@dataclass
class PriceField:
    raw: str | None
    value: Decimal | None = None
    value_high: Decimal | None = None
    list_price: Decimal | None = None
    conditions: str | None = None
    status: FieldStatus = FieldStatus.UNKNOWN

    @property
    def is_range(self) -> bool:
        return self.value_high is not None and self.value is not None and self.value_high != self.value


_ORIGIN_LABEL = re.compile(r"(?:原价|划线价|划线|定价|标价)\s*[¥￥]?\s*(\d+(?:\.\d+)?)")
_SALE_LABEL = re.compile(r"(?:券后|促销价|活动价|现价|折后|到手价|到手)\s*[¥￥]?\s*(\d+(?:\.\d+)?)")
_YEN_AMOUNT = re.compile(r"[¥￥]\s*(\d+(?:\.\d+)?)")
_UNCONFIRMED = frozenset({"?", "？", "起", "起?", "?起", "起？", "？起"})
_CONDITIONAL_MARKS = ("券后", "需用券", "淘金币", "优惠券", "88VIP", "满减")
_ORIGIN_KEYS = (
    "list_price", "list_price_text", "original_price", "origin_price",
    "underline_price", "price_origin", "market_price",
)


def merge_list_price(price: PriceField, original: Decimal | None) -> PriceField:
    """Record a higher original/list price beside the current price. Never invent one."""
    if original is None or price.value is None or original <= price.value:
        return price
    if price.list_price is None or original > price.list_price:
        price.list_price = original
    return price


def attach_list_price_from_row(price: PriceField, row: dict | None) -> PriceField:
    if not row:
        return price
    for key in _ORIGIN_KEYS:
        raw = row.get(key)
        if raw in (None, ""):
            continue
        parsed = parse_price(str(raw))
        price = merge_list_price(price, parsed.list_price or parsed.value)
    return price


def _join_conditions(parts: list[str]) -> str | None:
    seen: list[str] = []
    for part in parts:
        text = (part or "").strip()
        if text and text not in seen:
            seen.append(text)
    return "; ".join(seen) or None


def _unconfirmed_marker(text: str) -> bool:
    return text.replace(" ", "") in _UNCONFIRMED


def parse_price(text: str | None) -> PriceField:
    """Parse a displayed price plus any attached purchase conditions.

    Only an explicit A-B / A~B pattern counts as a range. Extra amounts such as
    "56.46元+0.44元淘金币" are conditions, not a second price. Conditions must be
    preserved: "22.45元（需买2件，需用券）" is not an unconditional 22.45 price.

    When the page shows both an original and a sale price (Amazon-style), the
    current/sale amount is `value` and the struck-through original is `list_price`.
    Coupon/qualified sale prices still keep their conditions so they cannot enter
    the market band.
    """
    if text is None or not str(text).strip():
        return PriceField(raw=None, status=FieldStatus.UNKNOWN)
    raw = str(text).strip()

    conditions: list[str] = []
    match = _CONDITION.search(raw)
    if match:
        conditions.append(match.group(1).strip())

    body = _CONDITION.sub("", raw).strip()
    range_match = _RANGE.search(body)
    if range_match:
        low = _to_decimal(range_match.group(1))
        high = _to_decimal(range_match.group(2))
        if low is not None and high is not None and low != high:
            return PriceField(
                raw=raw,
                value=min(low, high),
                value_high=max(low, high),
                conditions=_join_conditions(conditions),
                status=FieldStatus.PARTIAL,
            )

    origin_match = _ORIGIN_LABEL.search(body)
    sale_match = _SALE_LABEL.search(body)
    if origin_match or sale_match:
        origin = _to_decimal(origin_match.group(1)) if origin_match else None
        sale = _to_decimal(sale_match.group(1)) if sale_match else None
        if sale is None:
            first = _AMOUNT.search(body)
            sale = _to_decimal(first.group(1)) if first else None
        if sale is None:
            return PriceField(raw=raw, conditions=_join_conditions(conditions),
                              status=FieldStatus.UNKNOWN)
        for mark in _CONDITIONAL_MARKS:
            if mark in body:
                conditions.append(mark)
                break
        list_price = origin if origin is not None and origin > sale else None
        return PriceField(
            raw=raw, value=sale, list_price=list_price,
            conditions=_join_conditions(conditions), status=FieldStatus.OK,
        )

    if "+" not in body and "＋" not in body:
        yen = [amount for amount in (_to_decimal(m.group(1)) for m in _YEN_AMOUNT.finditer(body))
               if amount is not None]
        if len(yen) >= 2:
            low, high = min(yen), max(yen)
            if high > low:
                return PriceField(
                    raw=raw, value=low, list_price=high,
                    conditions=_join_conditions(conditions), status=FieldStatus.OK,
                )

    first = _AMOUNT.search(body)
    if not first:
        return PriceField(raw=raw, conditions=_join_conditions(conditions),
                          status=FieldStatus.UNKNOWN)
    value = _to_decimal(first.group(1))
    if value is None:
        return PriceField(raw=raw, conditions=_join_conditions(conditions),
                          status=FieldStatus.UNKNOWN)

    trailing = body[first.end():].strip(" 元¥+、,，;；")
    if trailing:
        if _unconfirmed_marker(trailing):
            conditions.append("列表未给确定价")
        else:
            conditions.append(trailing)
    return PriceField(raw=raw, value=value,
                      conditions=_join_conditions(conditions),
                      status=FieldStatus.OK)


@dataclass
class SalesField:
    raw: str | None
    value: Decimal | None = None
    kind: SalesKind = SalesKind.UNKNOWN
    status: FieldStatus = FieldStatus.UNKNOWN


_SALES_WITH_UNIT = re.compile(r"([\d\.]+)\s*\+?\s*(万|件|套|人|个)")


def parse_sales(text: str | None) -> SalesField:
    """Parse sales/view counts.

    A number must carry a unit to count. "全网销量3.7" has no unit and stays
    unknown instead of becoming a small quantity.
    """
    if text is None or not str(text).strip():
        return SalesField(raw=None, status=FieldStatus.UNKNOWN)
    raw = str(text).strip()

    kind = SalesKind.UNKNOWN
    if "付款" in raw or "购买" in raw:
        kind = SalesKind.PAID_BUYERS
    elif "看过" in raw or "浏览" in raw:
        kind = SalesKind.VIEWED
    elif "已售" in raw or "销量" in raw or "件" in raw or "套" in raw or "人" in raw:
        kind = SalesKind.SOLD_UNITS

    match = _SALES_WITH_UNIT.search(raw.replace(",", ""))
    if not match:
        return SalesField(raw=raw, kind=SalesKind.UNKNOWN, status=FieldStatus.UNKNOWN)
    parsed = _to_decimal(match.group(1))
    if parsed is None:
        return SalesField(raw=raw, kind=kind, status=FieldStatus.UNKNOWN)
    if match.group(2) == "万":
        return SalesField(raw=raw, value=parsed * _CN_UNITS["万"], kind=kind,
                          status=FieldStatus.OK)
    return SalesField(raw=raw, value=parsed, kind=kind, status=FieldStatus.OK)


def clean_seller(text: str | None) -> tuple[str | None, bool]:
    """Strip promo/badge noise that platforms glue onto seller names.

    Only cuts a prefix when a plausible shop name remains after it.
    """
    if text is None or not str(text).strip():
        return None, False
    raw = str(text).strip()
    cut = 0
    for match in _JD_JUNK_TOKEN.finditer(raw):
        if match.start() != cut:
            break
        remaining = len(raw) - match.end()
        if remaining < _MIN_SHOP_CHARS:
            break
        cut = match.end()
    cleaned = raw[cut:].strip()
    if not cleaned:
        return raw, False
    return cleaned, cleaned != raw


def clean_title(text: str | None) -> tuple[str | None, bool]:
    if text is None or not str(text).strip():
        return None, False
    raw = str(text).strip()
    cleaned = raw
    before = cleaned
    for _ in range(3):
        stripped = _JS_ARTIFACT.sub("", cleaned).strip()
        if stripped == cleaned:
            break
        cleaned = stripped
    if cleaned.startswith("广告"):
        cleaned = cleaned[len("广告"):].strip()
    cleaned = _JD_TRAIL_JUNK.sub("", cleaned).strip()
    if not cleaned:
        return raw, False
    return cleaned, cleaned != before


@dataclass
class CleanItem:
    platform: str
    item_id: str | None
    title: str | None
    title_raw: str | None
    title_cleaned: bool
    url: str | None
    price: PriceField
    seller: str | None
    seller_raw: str | None
    seller_cleaned: bool
    sales: SalesField
    extra: dict = field(default_factory=dict)
