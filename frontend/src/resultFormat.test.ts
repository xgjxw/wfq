import { describe, expect, it } from 'vitest';
import type { ShapedItem } from './domain';
import {
  conclusionText,
  lowLabel,
  lowRank,
  filterItems,
  listPriceText,
  moqText,
  money,
  priceKindLabel,
  priceText,
  salesText,
  shippingText,
  sortItems,
  tierTexts,
  abnormalPrice,
  comparableMedian,
  unitPrice,
  isNewLow,
  MIN_DAYS_FOR_LOW,
} from './resultFormat';

function item(over: Partial<ShapedItem> = {}): ShapedItem {
  return {
    platform: '1688',
    itemId: '1',
    title: '测试商品',
    url: 'https://x/1',
    image: 'https://img/1.jpg',
    mall: '1688工厂',
    price: { value: 46.8, high: null, list: null, kind: 'fixed' },
    priceKind: 'fixed',
    tiers: [],
    moq: null,
    shipping: null,
    sales: null,
    signals: [],
    priceRaw: '¥46.80',
    sortPrice: 46.8,
    ...over,
  };
}

describe('money', () => {
  it('去掉无意义的零', () => {
    expect(money(46.8)).toBe('¥46.8');
    expect(money(3.95)).toBe('¥3.95');
    expect(money(100)).toBe('¥100');
    expect(money(120)).toBe('¥120');
  });
  it('空值不显示成 0', () => {
    expect(money(null)).toBe('—');
    expect(money(undefined)).toBe('—');
  });
});

describe('priceText', () => {
  it('确定价', () => {
    expect(priceText(item())).toBe('¥46.8');
  });
  it('区间价显示区间', () => {
    const it = item({ price: { value: 19.9, high: 29.9, list: null, kind: 'ranged' }, priceKind: 'ranged' });
    expect(priceText(it)).toBe('¥19.9~29.9');
  });
  it('缺价格时明说，不显示 ¥0', () => {
    const it = item({ price: { value: null, high: null, list: null, kind: 'unknown' }, priceKind: 'unknown', sortPrice: null });
    expect(priceText(it)).toBe('价格未知');
  });
});

describe('辅助文案', () => {
  it('起批 / 运费 / 销量', () => {
    expect(moqText(item({ moq: { minQty: 2, unit: '台' } }))).toBe('2台起');
    expect(shippingText(item({ shipping: { value: 3, included: false } }))).toBe('运费 ¥3');
    expect(shippingText(item({ shipping: { value: 0, included: true } }))).toBe('包邮');
    expect(salesText(item({ sales: { count: 74000, text: '' } }))).toBe('销量 7.4万+');
    expect(salesText(item({ sales: { count: 2500, text: '' } }))).toBe('销量 2500+');
  });
  it('划线原价', () => {
    expect(listPriceText(item({ price: { value: 46.8, high: null, list: 129, kind: 'fixed' } }))).toBe('¥129');
    expect(listPriceText(item())).toBe('');
  });
  it('价格类型', () => {
    expect(priceKindLabel(item({ priceKind: 'tiered' }))).toBe('阶梯价');
    expect(priceKindLabel(item({ priceKind: 'ranged' }))).toContain('未落到规格');
    expect(priceKindLabel(item())).toBe('');
  });
  it('阶梯价每档一段', () => {
    const it = item({
      priceKind: 'tiered',
      tiers: [
        { minQty: 2, maxQty: 119, unit: '台', price: 5.6 },
        { minQty: 120, maxQty: 41999, unit: '台', price: 5.5 },
        { minQty: 42000, maxQty: null, unit: '台', price: 5.4 },
      ],
    });
    expect(tierTexts(it)).toEqual(['2~119台 ¥5.6', '120~41999台 ¥5.5', '≥42000台 ¥5.4']);
  });
  it('只有一档时不重复显示', () => {
    expect(tierTexts(item({ tiers: [{ minQty: 2, maxQty: null, unit: '件', price: 5 }] }))).toEqual([]);
  });
});

describe('排序与筛选', () => {
  const items = [
    item({ itemId: 'a', sortPrice: 30, sales: { count: 100, text: '' } }),
    item({ itemId: 'b', sortPrice: 10, sales: { count: 9000, text: '' } }),
    item({ itemId: 'c', sortPrice: null, image: null, sales: null }),
  ];

  it('价格升序把无价的排最后', () => {
    expect(sortItems(items, 'price-asc').map((i) => i.itemId)).toEqual(['b', 'a', 'c']);
  });
  it('价格降序把无价的排最后', () => {
    expect(sortItems(items, 'price-desc').map((i) => i.itemId)).toEqual(['a', 'b', 'c']);
  });
  it('销量排序', () => {
    expect(sortItems(items, 'sales').map((i) => i.itemId)).toEqual(['b', 'a', 'c']);
  });
  it('只看有价', () => {
    expect(filterItems(items, { pricedOnly: true, withImageOnly: false }).map((i) => i.itemId)).toEqual(['a', 'b']);
  });
  it('只看有图', () => {
    expect(filterItems(items, { pricedOnly: false, withImageOnly: true }).map((i) => i.itemId)).toEqual(['a', 'b']);
  });
});

describe('conclusionText', () => {
  it('价差够大', () => {
    expect(conclusionText({ sourceMedian: 5.6, retailMedian: 46, multiple: 8.2 })).toContain('8.2 倍');
    expect(conclusionText({ sourceMedian: 5.6, retailMedian: 46, multiple: 8.2 })).toContain('未核同款');
  });
  it('价差薄', () => {
    expect(conclusionText({ sourceMedian: 10, retailMedian: 14, multiple: 1.4 })).toContain('偏薄');
  });
  it('没价差', () => {
    expect(conclusionText({ sourceMedian: 10, retailMedian: 10.5, multiple: 1.1 })).toContain('基本没有价差');
  });
  it('样本不足', () => {
    expect(conclusionText({ sourceMedian: 10, retailMedian: null, multiple: null })).toContain('样本不足');
  });
});


describe('历史新低', () => {
  const low = (days: number | null, label = '30天低价') =>
    item({ historicalLow: { isLow: true, kind: 'dayLow', label, days } });
  const normal = item({ itemId: 'n', historicalLow: { isLow: false, kind: null, label: null, days: null } });

  it('有信号时返回标签', () => {
    expect(lowLabel(low(30))).toBe('30天低价');
    expect(lowLabel(normal)).toBe('');
    expect(lowLabel(item())).toBe('');
  });

  it('天数越大越稀有', () => {
    expect(lowRank(low(180))).toBeGreaterThan(lowRank(low(30)));
    expect(lowRank(normal)).toBe(-1);
  });

  it('只看新低筛选', () => {
    const items = [low(30), normal, low(180, '180天新低')];
    expect(filterItems(items, { pricedOnly: false, withImageOnly: false, lowOnly: true })).toHaveLength(2);
    expect(filterItems(items, { pricedOnly: false, withImageOnly: false })).toHaveLength(3);
  });
});

// ── V2 迭代 3：异常价 / 单位价 ──
describe('abnormalPrice', () => {
  const mk = (price: number | null) => ({ comparablePrice: price } as any);

  it('≤0.5 元算异常（1688 常见的 1 分钱占位）', () => {
    expect(abnormalPrice(mk(0.5), 20)).toBe('too-low');
    expect(abnormalPrice(mk(0.52), 20)).toBe(null);
  });

  it('高于中位价 20 倍算异常', () => {
    expect(abnormalPrice(mk(500), 20)).toBe('too-high');
    expect(abnormalPrice(mk(399), 20)).toBe(null);
  });

  it('没有可比价就不判', () => {
    expect(abnormalPrice(mk(null), 20)).toBe(null);
  });
});

describe('comparableMedian', () => {
  it('只用可比价，忽略条件价', () => {
    const items = [
      { comparablePrice: 10 } as any,
      { comparablePrice: 20 } as any,
      { comparablePrice: null } as any,
    ];
    expect(comparableMedian(items)).toBe(15);
  });
  it('没有可比价返回 null', () => {
    expect(comparableMedian([{ comparablePrice: null } as any])).toBe(null);
  });
});

describe('unitPrice', () => {
  it('杯壶：按 100ml 折算', () => {
    const r = unitPrice({ title: '不锈钢保温杯 500ml', comparablePrice: 18.6 } as any);
    expect(r?.text).toBe('¥3.72/100ml');
    expect(r?.confidence).toBe(1);
  });

  it('纸品：按 100 抽折算', () => {
    const r = unitPrice({ title: '抽纸 120抽 3层', comparablePrice: 9.9 } as any);
    expect(r?.text).toBe('¥8.25/100抽');
  });

  it('纸品：卷纸按卷折算', () => {
    const r = unitPrice({ title: '卷纸 12卷 加厚', comparablePrice: 24 } as any);
    expect(r?.text).toBe('¥2.00/卷');
  });

  it('米面：按 500g 折算', () => {
    const r = unitPrice({ title: '大米 5kg', comparablePrice: 39.9 } as any);
    expect(r?.text).toBe('¥3.99/500g');
  });

  it('规格抽不到 → 不显示（宁可不给，也不给错数）', () => {
    expect(unitPrice({ title: '保温杯 加厚款', comparablePrice: 20 } as any)).toBe(null);
  });

  it('不认识的类目 → 不显示', () => {
    expect(unitPrice({ title: '儿童磁力积木 100片', comparablePrice: 20 } as any)).toBe(null);
  });

  it('标题里有多个数字时置信度打折', () => {
    const r = unitPrice({ title: '保温杯 500ml 送 350ml 小杯', comparablePrice: 30 } as any);
    expect(r?.confidence).toBeLessThan(1);
  });

  it('条件价不参与单位价计算', () => {
    expect(unitPrice({ title: '保温杯 500ml', comparablePrice: null, finalPrice: 9.9 } as any)).toBe(null);
  });
});

describe('isNewLow（假新低防呆）', () => {
  it('只有 1 个采样点时不算新低（不然天天喊新低）', () => {
    expect(isNewLow(18.6, 18.6, 1)).toBe(false);
    expect(isNewLow(18.6, 18.6, 2)).toBe(false);
  });

  it('满 3 天且当前价 ≤ 历史最低才算新低', () => {
    expect(isNewLow(18.6, 18.6, MIN_DAYS_FOR_LOW)).toBe(true);
    expect(isNewLow(17.9, 18.6, 5)).toBe(true);
    expect(isNewLow(19.9, 18.6, 5)).toBe(false);
  });

  it('没有价格时不算', () => {
    expect(isNewLow(null, 18.6, 10)).toBe(false);
    expect(isNewLow(18.6, null, 10)).toBe(false);
  });
});
