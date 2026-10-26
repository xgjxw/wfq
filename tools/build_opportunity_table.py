"""Build the first opportunity table from saved 1688 details and Taobao downstream stats."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

from wangfengqi.pricing import Assumptions, money, scenario  # noqa: E402

for _s in (sys.stdout, sys.stderr):
    try:
        _s.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass

config = json.loads((ROOT / "config" / "example.json").read_text(encoding="utf-8"))
assumptions = Assumptions.from_dict(config["assumptions"])

rows = []
for cand in config["candidates"]:
    cases = []
    for label, purchase in (
        ("低档SKU（未核）", cand["purchase_low"]),
        ("高档SKU（未核）", cand["purchase_high"]),
    ):
        s = scenario(cand["sell_price"], purchase, cand["shipping_cost"], assumptions)
        cases.append({"case": label, "purchase": purchase, "result": s})
    rows.append({"candidate": cand, "cases": cases})

print(f"平台费 {assumptions.platform_fee_rate} | 包装 {assumptions.packaging_cost} | "
      f"售后准备 {assumptions.after_sales_reserve_rate} | 其他 {assumptions.other_variable_cost} | "
      f"目标贡献 {assumptions.target_contribution}")
print()

out = []
for row in rows:
    cand = row["candidate"]
    print("=" * 76)
    print(f"{cand['label']}")
    print(f"  货源 {cand['offer_id']}  {cand['seller']}  {cand['origin']}")
    print(f"  货源价 {cand['price_text']}  {cand['moq_text']}  {cand['sales_text']}")
    print(f"  下游白牌可比 {cand['downstream_low']} ~ {cand['downstream_high']}  "
          f"（{cand['downstream_note']}）")
    print(f"  本次假设售价 ¥{cand['sell_price']}")
    entry = {"candidate": cand, "cases": []}
    for case in row["cases"]:
        s = case["result"]
        verdict = "有空间" if s.max_cac > 0 else "无空间"
        print(f"    [{case['case']}] 采购 ¥{money(s.purchase)}  "
              f"→ 可用于获客 ¥{money(s.contribution_before_cac)}  "
              f"最大可承受获客 ¥{money(s.max_cac)}  {verdict}")
        entry["cases"].append(
            {
                "case": case["case"],
                "purchase": money(s.purchase),
                "contribution_before_cac": money(s.contribution_before_cac),
                "max_cac": money(s.max_cac),
                "verdict": verdict,
            }
        )
    out.append(entry)

(ROOT / "output" / "opportunity-table.json").write_text(
    json.dumps(out, ensure_ascii=False, indent=2), encoding="utf-8")
print()
print("saved:", ROOT / "output" / "opportunity-table.json")
