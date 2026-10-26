"""Brand and specification extraction plus match grading.

Title similarity alone never confirms a same product. Confirmed is human-set only.
"""
from __future__ import annotations

import re
from dataclasses import dataclass, field
from decimal import Decimal

from wangfengqi.status import BrandStatus, FieldStatus, MatchStatus

BRANDS = (
    "海澜之家", "名创优品", "收纳博士", "三丽鸥", "HelloKitty",
    "三枪", "红豆", "蕉内", "全棉时代", "都市丽人", "婷美", "七匹狼",
    "恒源祥", "南极人", "浪莎", "猫人", "宜而爽", "优衣库", "俞兆林", "北极绒",
    "雅鹿", "罗蒙", "花花公子", "芬腾", "蕉下", "宝娜斯", "无印良品", "爱慕",
    "舒雅", "AB内衣", "xueshan", "雪中飞", "波司登",
    "贝亲", "象印", "苏泊尔", "富光", "荣事达", "佳帮手", "彩虹", "冇心",
)

_GENDER = {
    "男": ("男", "男士", "男款", "男童", "青少年男"),
    "女": ("女", "女士", "女款", "女童"),
    "中性": ("情侣", "男女", "中性", "男女均可"),
}

_PIECE = {
    "套装": ("套装", "两件套", "2件套", "秋衣秋裤", "棉毛衫", "保暖内衣", "秋衣套装"),
    "单件": ("秋裤", "保暖裤", "打底裤", "线裤", "衬裤", "单件", "秋衣"),
}
# "秋裤" alone means single piece; a title containing both set words and 秋裤 is a set.
_SET_STRONG = ("套装", "两件套", "2件套", "秋衣秋裤", "情侣", "套装")

_MATERIAL = {
    "316": ("316l", "316L", "316不锈钢", "316"),
    "304": ("304不锈钢", "304"),
    "纯棉": ("纯棉", "全棉", "100%棉", "棉质", "棉布"),
    "精梳棉": ("精梳棉",),
    "德绒": ("德绒",),
    "锦纶": ("锦纶", "尼龙", "聚酰胺"),
    "聚酯纤维": ("聚酯纤维", "涤纶"),
    "羊毛": ("羊毛", "羊绒", "蚕丝"),
    "莫代尔": ("莫代尔",),
    "粘纤": ("粘纤", "粘胶"),
    "硅胶": ("硅胶", "软硅胶"),
    "PP": ("pp材质", "PP料", "PP塑料", "食品级pp", "食品级PP"),
    "不锈钢": ("不锈钢",),
}

# First match wins. More specific daily-goods labels must stay above generic ones.
_CATEGORY = (
    ("食品真空袋", ("熟食", "食品包装", "网纹路", "塑封袋", "真空食品")),
    ("棉被压缩袋", ("棉被", "衣服压缩", "衣物压缩", "羽绒服", "抽真空压缩",
                   "真空压缩袋")),
    ("充电暖手宝", ("充电暖手宝", "充电热水袋", "充电暖水袋", "充电式暖",
                   "电热宝", "usb暖手", "USB充电暖", "充电款")),
    ("暖贴", ("暖贴", "暖宝宝贴", "20贴", "生姜艾草")),
    ("保温杯", ("保温杯", "焖烧", "保温水杯")),
    ("手机支架", ("手机支架",)),
    ("眼镜防滑套", ("眼镜防滑", "眼镜防脱", "耳勾")),
    ("被子固定器", ("被子固定", "防跑被", "被角扣")),
    ("收纳盒", ("收纳盒", "收纳筒", "收纳箱")),
    ("置物架", ("置物架",)),
    ("保暖内衣", ("秋衣秋裤", "保暖内衣", "棉毛衫", "秋衣套装")),
    ("磁力拼图", ("磁力拼图书", "磁吸拼图书", "磁力拼图", "磁吸拼图",
                  "拼图书", "磁力贴", "磁吸贴")),
    ("安静书", ("安静书", "磁力书", "磁吸书")),
)

_NECK = {
    "圆领": ("圆领",),
    "半高领": ("半高领", "中高领"),
    "高领": ("高领", "堆堆领"),
    "V领": ("v领", "V领"),
    "低领": ("低领", "大领口"),
}

_FUNCTION = {
    "充电": ("充电", "usb", "USB"),
    "抗菌": ("抗菌", "抑菌"),
    "发热": ("发热", "自发热", "恒温"),
    "加绒": ("加绒", "加厚绒"),
    "无痕": ("无痕",),
    "抗静电": ("抗静电",),
    "抗起球": ("抗起球",),
    "大码": ("大码", "加肥加大", "胖"),
    "加长": ("加长", "超长"),
    "薄款": ("薄款", "超薄"),
    "加厚": ("加厚",),
}


@dataclass
class Specs:
    brand: str | None = None
    brand_status: BrandStatus = BrandStatus.UNKNOWN
    gender: str | None = None
    piece: str | None = None
    materials: tuple[str, ...] = ()
    neck: str | None = None
    functions: tuple[str, ...] = ()
    gram_range: tuple[int, int] | None = None
    category: str | None = None
    pack_count: int | None = None
    capacity_ml: int | None = None
    unknown_fields: tuple[str, ...] = ()

    def as_dict(self) -> dict:
        return {
            "brand": self.brand,
            "brand_status": self.brand_status.value,
            "gender": self.gender,
            "piece": self.piece,
            "materials": list(self.materials),
            "neck": self.neck,
            "functions": list(self.functions),
            "gram_range": list(self.gram_range) if self.gram_range else None,
            "category": self.category,
            "pack_count": self.pack_count,
            "capacity_ml": self.capacity_ml,
            "unknown_fields": list(self.unknown_fields),
        }


def _first_hit(text: str, table: dict[str, tuple[str, ...]]) -> str | None:
    lowered = text.lower()
    for label, needles in table.items():
        for needle in needles:
            if needle.lower() in lowered:
                return label
    return None


def _all_hits(text: str, table: dict[str, tuple[str, ...]]) -> tuple[str, ...]:
    lowered = text.lower()
    hits = []
    for label, needles in table.items():
        if any(needle.lower() in lowered for needle in needles):
            hits.append(label)
    return tuple(hits)


def _category(text: str) -> str | None:
    lowered = text.lower()
    for label, needles in _CATEGORY:
        if any(needle.lower() in lowered for needle in needles):
            return label
    return None


def _pack(text: str) -> tuple[str | None, int | None]:
    match = re.search(r"(\d+)\s*件套", text)
    if match:
        return "套装", int(match.group(1))
    match = re.search(r"(\d+)\s*个装", text)
    if match:
        count = int(match.group(1))
        return ("套装" if count > 1 else "单件"), count
    match = re.search(r"(\d+)\s*对装", text)
    if match:
        return "套装", int(match.group(1)) * 2
    match = re.search(r"(\d+)\s*贴(?!心|纸)", text)
    if match:
        return "套装", int(match.group(1))
    if "单只" in text or "单支" in text:
        return "单件", 1
    return None, None


def _capacity_ml(text: str) -> int | None:
    match = re.search(r"(\d{2,4})\s*(?:ml|毫升)", text, re.IGNORECASE)
    return int(match.group(1)) if match else None


def extract_specs(*texts: str | None) -> Specs:
    text = " ".join(str(t) for t in texts if t)
    if not text.strip():
        return Specs(unknown_fields=("brand", "gender", "piece", "materials", "neck",
                                     "category"))

    brand = None
    for candidate in BRANDS:
        if candidate.lower() in text.lower():
            brand = candidate
            break
    brand_status = BrandStatus.RECOGNIZED if brand else BrandStatus.UNKNOWN

    piece = None
    if any(word in text for word in _SET_STRONG):
        piece = "套装"
    else:
        hit = _first_hit(text, {"单件": _PIECE["单件"]})
        piece = hit
    pack_piece, pack_count = _pack(text)
    if pack_piece:
        piece = pack_piece

    materials = _all_hits(text, _MATERIAL)
    if "304" in materials or "316" in materials:
        materials = tuple(item for item in materials if item != "不锈钢")
    neck = _first_hit(text, _NECK)
    functions = _all_hits(text, _FUNCTION)
    gender = _first_hit(text, _GENDER)
    category = _category(text)
    capacity_ml = _capacity_ml(text)

    grams: tuple[int, int] | None = None
    gram_matches = re.findall(r"(\d{2,3})\s*[-~至]\s*(\d{2,3})\s*克", text)
    if gram_matches:
        lo, hi = gram_matches[0]
        grams = (int(lo), int(hi))
    else:
        single = re.search(r"(\d{3})\s*克", text)
        if single:
            grams = (int(single.group(1)), int(single.group(1)))

    unknown = tuple(
        name for name, value in (
            ("brand", brand), ("gender", gender), ("piece", piece),
            ("materials", materials or None), ("neck", neck),
            ("category", category),
        ) if not value
    )
    return Specs(
        brand=brand, brand_status=brand_status, gender=gender, piece=piece,
        materials=materials, neck=neck, functions=functions,
        gram_range=grams, category=category, pack_count=pack_count,
        capacity_ml=capacity_ml, unknown_fields=unknown,
    )


@dataclass
class MatchVerdict:
    status: MatchStatus
    reasons: list[str] = field(default_factory=list)
    conflicts: list[str] = field(default_factory=list)
    unknown: list[str] = field(default_factory=list)


QUOTE_STATUSES = frozenset({MatchStatus.CONFIRMED, MatchStatus.COMPARABLE})
NO_QUOTE_BASIS = "无可比同款，不出差价"
NO_QUOTE_CONCLUSION = (
    "无可比同款，不出差价。pending/rejected 仅供人工核对，不进入售价分位。"
)


def quote_targets(graded: list) -> list:
    """Listings whose match level allows them into sell-price stats.

    Pending and rejected never fill in for a missing comparable set.
    """
    return [item for item, verdict in graded if verdict.status in QUOTE_STATUSES]


def price_evidence(price) -> tuple[bool, str | None]:
    """Whether one listing's price may be used as downstream price evidence.

    docs/09 section 4 keeps list price, coupon conditions, unbound SKU ranges and
    the effective price as separate fields: only a single unconditional price is
    an effective price. docs/04 section 2/10 forbid presenting a conditional,
    limited or expired price as a definite opportunity, and forbid filling a
    missing cost in with zero. So anything that cannot be verified is excluded
    with a reason instead of being silently used.
    """
    if price is None:
        return False, "缺价格字段"
    if price.conditions:
        return False, "带购买条件未核实"
    if price.value_high is not None:
        return False, "区间价未绑定SKU"
    if price.value is None or price.status != FieldStatus.OK:
        return False, "价格证据不足"
    if price.value <= 0:
        return False, "价格非正值"
    return True, None


def price_band_targets(graded: list) -> tuple[list, dict]:
    """Comparable/confirmed pairs whose price is single, unconditional and usable.

    Returns (usable_items, excluded_reason_counts). Matching level alone is not
    enough: a comparable listing with a coupon price must not set the market band.
    """
    usable: list = []
    excluded: dict[str, int] = {}
    for item, verdict in graded:
        if verdict.status not in QUOTE_STATUSES:
            continue
        ok, reason = price_evidence(item.price)
        if ok:
            usable.append(item)
        elif reason:
            excluded[reason] = excluded.get(reason, 0) + 1
    return usable, excluded


# Longer phrases first so add() does not keep 磁力 and drop 磁力拼图.
_TITLE_KEEP = tuple(sorted((
    "迷你", "胶囊", "便携", "大容量", "儿童", "宝宝", "毛绒", "免打孔",
    "抽屉式", "口袋", "碗盖", "茶水分离",
    "磁力拼图书", "磁吸拼图书", "磁力拼图", "磁吸拼图", "拼图书",
    "磁力贴", "磁吸贴", "安静书", "磁力书", "磁吸书",
    "换装", "变装", "进阶", "磁力", "磁吸",
), key=len, reverse=True))

# Age words are too weak to be the whole downstream query ("儿童" pulls lotion).
_AGE_FILLER = frozenset({"儿童", "宝宝"})
_GENERIC_QUERY_TOKENS = frozenset({
    "儿童", "宝宝", "男士", "女士", "男童", "女童", "男", "女", "套装", "单件",
})
_CHILD_MARKERS = ("儿童", "宝宝", "童", "幼儿", "婴儿", "岁")


def _child_audience(title: str | None) -> bool:
    text = title or ""
    return any(marker in text for marker in _CHILD_MARKERS)


def refine_downstream_keyword(title: str | None, specs: Specs, fallback: str) -> str:
    """Build a narrower downstream query from the source offer, not the original broad keyword.

    Age/gender-only results fall back to the original keyword: a query of just
    儿童 or 女士 儿童 宝宝 is how lotion and kalimbas leaked into toy scans.
    """
    parts: list[str] = []

    def add(token: str | None) -> None:
        text = (token or "").strip()
        if not text or text in parts:
            return
        if any(text in existing or existing in text for existing in parts):
            return
        parts.append(text)

    def has_distinctive() -> bool:
        return any(part not in _GENERIC_QUERY_TOKENS for part in parts)

    add(specs.category)
    for material in specs.materials[:2]:
        add(material)
    if specs.capacity_ml:
        add(f"{specs.capacity_ml}ml")
    if specs.pack_count and specs.pack_count > 1:
        add(f"{specs.pack_count}件套")
    if specs.piece == "套装":
        add("套装")
    add(specs.neck)
    child = _child_audience(title)
    if specs.gender == "男":
        add("男童" if child else "男士")
    elif specs.gender == "女":
        add("女童" if child else "女士")
    for token in _TITLE_KEEP:
        if token not in (title or ""):
            continue
        if token in _AGE_FILLER and has_distinctive():
            continue
        add(token)
    fallback_text = (fallback or "").strip()
    if fallback_text and fallback_text in (title or ""):
        add(fallback_text)
    if not parts:
        return fallback_text or fallback
    if not has_distinctive():
        return fallback_text or " ".join(parts)
    return " ".join(parts)


def grade_match(source: Specs, target: Specs, human_confirmed: bool = False) -> MatchVerdict:
    """Grade whether two listings may be compared.

    Never returns CONFIRMED unless a human confirmed it.
    """
    reasons: list[str] = []
    conflicts: list[str] = []
    unknown: list[str] = []

    if source.category and target.category and source.category != target.category:
        conflicts.append(f"类目不同：{source.category} vs {target.category}")
    elif bool(source.category) != bool(target.category):
        unknown.append("类目未确认")

    if source.piece and target.piece and source.piece != target.piece:
        conflicts.append(f"件数不同：{source.piece} vs {target.piece}")
    if source.pack_count and target.pack_count and source.pack_count != target.pack_count:
        conflicts.append(f"包装件数不同：{source.pack_count} vs {target.pack_count}")
    if source.materials and target.materials:
        shared = set(source.materials) & set(target.materials)
        if not shared:
            conflicts.append(f"材质不同：{'/'.join(source.materials)} vs {'/'.join(target.materials)}")
        else:
            reasons.append(f"材质相符：{'/'.join(sorted(shared))}")
    if source.neck and target.neck and source.neck != target.neck:
        conflicts.append(f"领型不同：{source.neck} vs {target.neck}")
    if source.gender and target.gender and source.gender != target.gender:
        conflicts.append(f"性别定位不同：{source.gender} vs {target.gender}")
    if source.capacity_ml and target.capacity_ml:
        low, high = sorted((source.capacity_ml, target.capacity_ml))
        if high - low > max(50, int(low * 0.15)):
            conflicts.append(f"容量不同：{source.capacity_ml}ml vs {target.capacity_ml}ml")
        else:
            reasons.append(f"容量相近：{source.capacity_ml}ml / {target.capacity_ml}ml")
    elif source.capacity_ml or target.capacity_ml:
        unknown.append("容量未确认")

    if source.brand and target.brand and source.brand != target.brand:
        conflicts.append(f"品牌不同：{source.brand} vs {target.brand}")
    elif source.brand and not target.brand:
        conflicts.append(f"目标侧未识别品牌（对照侧为 {source.brand}），不能视为同款")
    elif target.brand and not source.brand:
        conflicts.append(f"货源的品牌未识别（对照侧为 {target.brand}），不能视为同款")

    if not source.piece or not target.piece:
        unknown.append("件数未确认")
    if not source.materials or not target.materials:
        unknown.append("材质未确认")

    if conflicts:
        return MatchVerdict(MatchStatus.REJECTED, reasons, conflicts, unknown)
    if human_confirmed:
        return MatchVerdict(MatchStatus.CONFIRMED, reasons + ["人工确认"], conflicts, unknown)
    if unknown:
        return MatchVerdict(MatchStatus.PENDING, reasons, conflicts, unknown)
    return MatchVerdict(MatchStatus.COMPARABLE, reasons + ["规格字段一致但未经人工确认"],
                        conflicts, unknown)
