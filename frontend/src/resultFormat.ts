/**
 * 结果展示用的纯函数（与 CLI 的 cli_render.cjs 保持同一套口径）
 *
 * 这里**不做价格解析**——解析在 desktop/price_parse.cjs，结论在 core.cjs。
 * 前端只负责把已经结构化的字段变成文案和宽度。
 */

import type { ShapedItem } from './domain';

/** 金额：¥46.8 / ¥3.95，去掉无意义的 .00 */
export function money(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  const fixed = value >= 100 ? value.toFixed(0) : value.toFixed(2);
  return '¥' + fixed.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
}

/** 主价格文案：区间价显示区间，阶梯价显示起批价 */
export function priceText(item: ShapedItem): string {
  const { price } = item;
  if (!price || typeof price.value !== 'number') return '价格未知';
  if (price.kind === 'ranged' && typeof price.high === 'number') {
    return `${money(price.value)}~${money(price.high).replace('¥', '')}`;
  }
  return money(price.value);
}

/** 价格类型的中文说明 */
export function priceKindLabel(item: ShapedItem): string {
  if (item.priceKind === 'tiered') return '阶梯价';
  if (item.priceKind === 'ranged') return '区间价（未落到规格）';
  return '';
}

/** 起批量 */
export function moqText(item: ShapedItem): string {
  if (!item.moq || !item.moq.minQty) return '';
  return `${item.moq.minQty}${item.moq.unit || ''}起`;
}

/** 运费 */
export function shippingText(item: ShapedItem): string {
  if (!item.shipping) return '';
  if (item.shipping.included) return '包邮';
  return `运费 ${money(item.shipping.value)}`;
}

/** 销量 */
export function salesText(item: ShapedItem): string {
  if (!item.sales || !item.sales.count) return '';
  const n = item.sales.count;
  if (n >= 10000) return `销量 ${(n / 10000).toFixed(1).replace(/\.0$/, '')}万+`;
  return `销量 ${n}+`;
}

/** 阶梯价拆成可读段落 */
export function tierTexts(item: ShapedItem): string[] {
  if (!item.tiers || item.tiers.length < 2) return [];
  return item.tiers.map((t) =>
    t.maxQty
      ? `${t.minQty}~${t.maxQty}${t.unit || ''} ${money(t.price)}`
      : `≥${t.minQty}${t.unit || ''} ${money(t.price)}`
  );
}

/** 划线原价 */
export function listPriceText(item: ShapedItem): string {
  if (!item.price || item.price.list === null) return '';
  return money(item.price.list);
}

/** 无图时的原因文案（不能留白，也不能假装有图） */
export function imageFallback(item: ShapedItem): string {
  if (!item.image) return '该来源本次未采集图片';
  return '';
}

export type SortKey = 'default' | 'price-asc' | 'price-desc' | 'sales';

export function sortItems(items: ShapedItem[], key: SortKey): ShapedItem[] {
  if (key === 'default') return items;

  // 无价格的商品始终排在最后（否则降序时 Infinity 会跑最前面）
  const priced = items.filter((it) => typeof it.sortPrice === 'number');
  const unpriced = items.filter((it) => typeof it.sortPrice !== 'number');
  const price = (it: ShapedItem) => it.sortPrice as number;

  if (key === 'price-asc') {
    return [...priced.sort((a, b) => price(a) - price(b)), ...unpriced];
  }
  if (key === 'price-desc') {
    return [...priced.sort((a, b) => price(b) - price(a)), ...unpriced];
  }
  if (key === 'sales') {
    return [...items].sort((a, b) => (b.sales?.count || 0) - (a.sales?.count || 0));
  }
  return items;
}

export interface FilterState {
  pricedOnly: boolean;
  withImageOnly: boolean;
  lowOnly?: boolean;
}

/** 历史新低标签（没有就返回空串） */
export function lowLabel(item: ShapedItem): string {
  const low = item.historicalLow;
  return low && low.isLow && low.label ? low.label : '';
}

/** 新低强度：天数越大越稀有，用于排序 */
export function lowRank(item: ShapedItem): number {
  const low = item.historicalLow;
  if (!low || !low.isLow) return -1;
  return low.days ?? 1;
}

export function filterItems(items: ShapedItem[], filter: FilterState): ShapedItem[] {
  return items.filter((it) => {
    if (filter.pricedOnly && typeof it.sortPrice !== 'number') return false;
    if (filter.withImageOnly && !it.image) return false;
    if (filter.lowOnly && !(it.historicalLow && it.historicalLow.isLow)) return false;
    return true;
  });
}

/** 结论条一句话：能不能做，先只说差价，不说利润 */
export function conclusionText(summary?: {
  sourceMedian: number | null;
  retailMedian: number | null;
  multiple: number | null;
}): string {
  if (!summary) return '';
  if (summary.multiple === null) return '样本不足，还看不出版差价';
  if (summary.multiple >= 2) return `零售约为货源的 ${summary.multiple} 倍，有价差空间（未核同款）`;
  if (summary.multiple >= 1.3) return `零售约为货源的 ${summary.multiple} 倍，价差偏薄（未核同款）`;
  return `零售仅约为货源的 ${summary.multiple} 倍，基本没有价差`;
}

// ───────────────────────── V2 迭代 3：异常价 / 单位价 ─────────────────────────

/** 组内价格中位数（只用可比价） */
export function comparableMedian(items: ShapedItem[]): number | null {
  const vals = items.map((it) => it.comparablePrice).filter((v): v is number => typeof v === 'number').sort((a, b) => a - b);
  if (!vals.length) return null;
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 ? vals[mid] : (vals[mid - 1] + vals[mid]) / 2;
}

/**
 * 异常价（计划 §2.3）：≤0.5 元，或高于同组中位价 20 倍 → 标「异常」，不参与统计
 * @returns 'too-low' | 'too-high' | null
 */
export function abnormalPrice(item: ShapedItem, median: number | null): 'too-low' | 'too-high' | null {
  const v = typeof item.comparablePrice === 'number' ? item.comparablePrice : null;
  if (v == null) return null;
  if (v <= 0.5) return 'too-low';
  if (median != null && median > 0 && v > median * 20) return 'too-high';
  return null;
}

/**
 * 单位价（计划 §4 迭代3 第 6 条）
 *
 * 只做三类，别的类目一律返回 null（界面上显示「—」）：
 *   杯壶 → 元/100ml　纸品 → 元/100 抽、元/卷　米面 → 元/500g
 * 规格抽不到或有歧义 → 返回 null，**宁可不显示，也不给错数**
 */
export interface UnitPrice {
  text: string;
  /** 抽到的规格原文，界面上说明「按什么折算」 */
  basis: string;
  /** 0~1：只有单一明确数字时为 1，区间或多数字时降低 */
  confidence: number;
}

const UNIT_RULES: Array<{ name: string; test: (t: string) => boolean; extract: (t: string) => { value: number; unit: string; label: string; per: number; perLabel: string } | null }> = [
  {
    name: '杯壶',
    test: (t) => /杯|壶|保温|水杯|焖烧/.test(t),
    extract: (t) => {
      const mm = /(\d+(?:\.\d+)?)\s*(ml|毫升|l|升)/i.exec(t);
      if (!mm) return null;
      const raw = Number(mm[1]);
      if (!Number.isFinite(raw) || raw <= 0) return null;
      const ml = /^(l|升)$/i.test(mm[2]) ? raw * 1000 : raw;
      if (ml < 50 || ml > 20000) return null; // 明显不是杯壶容量
      return { value: ml, unit: 'ml', label: `${ml}ml`, per: 100, perLabel: '100ml' };
    },
  },
  {
    name: '纸品',
    test: (t) => /抽纸|卷纸|纸抽|卫生纸|纸巾/.test(t),
    extract: (t) => {
      const draw = /(\d{2,4})\s*抽/.exec(t);
      if (draw) return { value: Number(draw[1]), unit: '抽', label: `${draw[1]}抽`, per: 100, perLabel: '100抽' };
      const roll = /(\d+)\s*卷/.exec(t);
      if (roll) return { value: Number(roll[1]), unit: '卷', label: `${roll[1]}卷`, per: 1, perLabel: '卷' };
      return null;
    },
  },
  {
    name: '米面',
    test: (t) => /大米|香米|面粉|挂面|面包粉|糯米/.test(t),
    extract: (t) => {
      const kgm = /(\d+(?:\.\d+)?)\s*(kg|千克|公斤|g|克)/i.exec(t);
      if (!kgm) return null;
      const raw = Number(kgm[1]);
      if (!Number.isFinite(raw) || raw <= 0) return null;
      const g = /^(kg|千克|公斤)$/i.test(kgm[2]) ? raw * 1000 : raw;
      if (g < 200 || g > 50000) return null;
      return { value: g, unit: 'g', label: `${g}g`, per: 500, perLabel: '500g' };
    },
  },
];

export function unitPrice(item: ShapedItem): UnitPrice | null {
  const price = typeof item.comparablePrice === 'number' ? item.comparablePrice : null;
  if (price == null || price <= 0) return null;
  const title = String(item.title || '');
  for (const rule of UNIT_RULES) {
    if (!rule.test(title)) continue;
    const spec = rule.extract(title);
    if (!spec) return null;
    const per = price / (spec.value / spec.per);
    if (!Number.isFinite(per) || per <= 0 || per > 100000) return null;
    // 标题里出现多个不同容量/重量时，置信度打折（避免按错那个数字折算）
    const numbers = (title.match(/\d+(?:\.\d+)?\s*(?:ml|毫升|l|升|g|克|kg|抽|卷)/gi) || []).length;
    const confidence = numbers <= 1 ? 1 : numbers === 2 ? 0.6 : 0.4;
    return {
      text: `¥${per.toFixed(2)}/${spec.perLabel}`,
      basis: spec.label,
      confidence,
    };
  }
  return null;
}

/**
 * 是否算「创新低」
 *
 * 坑：只有 1~2 个采样点时，「当前价 ≤ 历史最低」必然成立，
 * 于是天天喊新低。所以要求至少 MIN_DAYS_FOR_LOW 天日采样才敢下结论。
 */
export const MIN_DAYS_FOR_LOW = 3;

export function isNewLow(cur: number | null, min: number | null, days: number): boolean {
  if (cur == null || min == null) return false;
  if (!(days >= MIN_DAYS_FOR_LOW)) return false;
  return cur <= min;
}
