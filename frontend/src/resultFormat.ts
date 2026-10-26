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
