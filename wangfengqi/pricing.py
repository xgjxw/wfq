"""Contribution profit and max affordable CAC. Decimal only, no float money.

Two fulfilment modes are modelled separately, because they have different costs:

- dropship: the source ships to the end buyer. Only valid when the source is a
  wholesale/dropship-capable supplier.
- self_stock: you buy at the source, receive the goods, and ship them onward.
  This is the mode that applies to retail-platform sourcing, and it costs an
  extra leg of shipping plus handling.
"""
from __future__ import annotations

from dataclasses import dataclass
from decimal import Decimal, ROUND_HALF_UP

FULFILMENT_DROPSHIP = "dropship"
FULFILMENT_SELF_STOCK = "self_stock"


def _d(value) -> Decimal:
    return Decimal(str(value))


def money(value: Decimal) -> str:
    return str(value.quantize(Decimal("0.01"), rounding=ROUND_HALF_UP))


@dataclass
class Assumptions:
    platform_fee_rate: Decimal
    packaging_cost: Decimal
    after_sales_reserve_rate: Decimal
    other_variable_cost: Decimal
    target_contribution: Decimal
    default_shipping_cost: Decimal = Decimal("5.0")
    reship_cost: Decimal = Decimal("6.0")

    @classmethod
    def from_dict(cls, data: dict) -> "Assumptions":
        return cls(
            platform_fee_rate=_d(data["platform_fee_rate"]),
            packaging_cost=_d(data["packaging_cost"]),
            after_sales_reserve_rate=_d(data["after_sales_reserve_rate"]),
            other_variable_cost=_d(data["other_variable_cost"]),
            target_contribution=_d(data["target_contribution"]),
            default_shipping_cost=_d(data.get("default_shipping_cost", 5.0)),
            reship_cost=_d(data.get("reship_cost", 6.0)),
        )


@dataclass
class Scenario:
    fulfilment: str
    sell_price: Decimal
    purchase: Decimal
    source_shipping: Decimal
    reship: Decimal
    platform_fee: Decimal
    packaging: Decimal
    after_sales: Decimal
    other: Decimal
    contribution_before_cac: Decimal
    max_cac: Decimal

    @property
    def total_fulfilment(self) -> Decimal:
        return self.source_shipping + self.reship


def scenario(sell_price, purchase, shipping, assumptions: Assumptions,
             fulfilment: str = FULFILMENT_DROPSHIP,
             reship: Decimal | None = None) -> Scenario:
    """Compute contribution and the max affordable CAC.

    `reship` is added on top of the source-side shipping when fulfilling from
    own stock. Pass it explicitly; the default comes from the assumptions.
    """
    if fulfilment not in (FULFILMENT_DROPSHIP, FULFILMENT_SELF_STOCK):
        raise ValueError(f"unknown fulfilment mode: {fulfilment}")

    sell = _d(sell_price)
    buy = _d(purchase)
    ship = _d(shipping)
    if fulfilment == FULFILMENT_SELF_STOCK:
        extra = assumptions.reship_cost if reship is None else _d(reship)
    else:
        extra = Decimal("0") if reship is None else _d(reship)

    platform_fee = (sell * assumptions.platform_fee_rate).quantize(Decimal("0.01"))
    packaging = assumptions.packaging_cost
    after_sales = (sell * assumptions.after_sales_reserve_rate).quantize(Decimal("0.01"))
    other = assumptions.other_variable_cost

    before_cac = (sell - buy - ship - extra - platform_fee - packaging
                  - after_sales - other)
    return Scenario(
        fulfilment=fulfilment,
        sell_price=sell,
        purchase=buy,
        source_shipping=ship,
        reship=extra,
        platform_fee=platform_fee,
        packaging=packaging,
        after_sales=after_sales,
        other=other,
        contribution_before_cac=before_cac,
        max_cac=before_cac - assumptions.target_contribution,
    )
