"""Heuristic pre-screening for candidate retail listings (R5).

Sorts retail listings into 'likely' (stronger same-product candidates) and
'other' (conflicts or extreme price multipliers). This is a sorting suggestion
to reduce human visual review by >= 50%; it NEVER confirms a product.
"""
from __future__ import annotations

from decimal import Decimal, InvalidOperation
from wangfengqi.matching import extract_specs, Specs


def _parse_dec(val: object) -> Decimal | None:
    if val is None or val == "":
        return None
    try:
        return Decimal(str(val))
    except (InvalidOperation, TypeError):
        return None


def prescreen(source: dict, retail: dict) -> tuple[str, list[str]]:
    """Classify retail listing relative to source into ('likely' | 'other', reasons).

    Criteria:
    - other: explicit category/piece/gender conflict, or price ratio < 0.7 or > 8.0
    - likely: category/piece compatible and reasonable retail ratio
    """
    reasons: list[str] = []

    s_title = source.get("title") or ""
    r_title = retail.get("title") or ""

    s_specs: Specs = extract_specs(s_title)
    r_specs: Specs = extract_specs(r_title)

    # 1. Hard conflicts from specs
    if s_specs.category and r_specs.category and s_specs.category != r_specs.category:
        reasons.append(f"类目不同：{s_specs.category} vs {r_specs.category}")
        return "other", reasons

    if s_specs.piece and r_specs.piece and s_specs.piece != r_specs.piece:
        reasons.append(f"件数规格不同：{s_specs.piece} vs {r_specs.piece}")
        return "other", reasons

    if s_specs.gender and r_specs.gender and s_specs.gender != r_specs.gender:
        reasons.append(f"定位不同：{s_specs.gender} vs {r_specs.gender}")
        return "other", reasons

    # 2. Price multiplier ratio checks
    s_price = _parse_dec(source.get("price_value"))
    r_price = _parse_dec(retail.get("price_value"))

    if s_price is not None and r_price is not None and s_price > 0 and r_price > 0:
        ratio = r_price / s_price
        if ratio < Decimal("0.7"):
            reasons.append(f"零售单价远低于货源价（{ratio:.1f}x，可能为配件或散件）")
            return "other", reasons
        if ratio > Decimal("8.0"):
            reasons.append(f"零售单价高于货源价8倍（{ratio:.1f}x，可能为大型组合或整箱）")
            return "other", reasons
        reasons.append(f"价格倍率合理（{ratio:.1f}x）")

    # 3. Compatible signals
    if s_specs.category and s_specs.category == r_specs.category:
        reasons.append(f"类目相符：{s_specs.category}")
    if s_specs.piece and s_specs.piece == r_specs.piece:
        reasons.append(f"件数相符：{s_specs.piece}")

    if not reasons:
        reasons.append("规格未明确冲突")

    return "likely", reasons
