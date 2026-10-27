'use strict';

/**
 * 接线测试
 *
 * compare.test.cjs 测的是「算法对不对」，这里测的是「参数有没有接错」——
 * 之前吃过两次亏：界面传 historyId 但函数先校验 keyword、快照多套了一层结构。
 * 这类 bug 只有把入口矩阵铺开测才兜得住。
 *
 * 只测纯函数，不联网、不读盘。
 */

const assert = require('assert');
const core = require('./core.cjs');

// ───────────────────── 候选装配 ─────────────────────

function shaped(over = {}) {
  return {
    platform: 'jd',
    itemId: '1001',
    title: '桶装水抽水器 电动',
    url: 'https://item.jd.com/1001.html',
    image: 'https://img/x.jpg',
    mall: '某店',
    price: { value: 20, high: null, list: null, kind: 'fixed' },
    moq: null,
    shipping: null,
    sortPrice: 20,
    ...over,
  };
}

{
  // 1) 普通直连条目：原样进候选
  const { offers, retailItems } = core.buildCandidatesFromRows([
    { platform: 'jd', shaped: [shaped()] },
  ]);
  assert.strictEqual(offers.size, 1);
  assert.strictEqual(retailItems.length, 1);
  assert.strictEqual(offers.get('jd:1001').platform, 'jd');
  assert.strictEqual(offers.get('jd:1001').via, null, '直连条目没有 via');
}

{
  // 2) 聚合站条目认出真实平台 → 归到真实平台，并标 via
  const { offers } = core.buildCandidatesFromRows([
    { platform: 'gwdang', shaped: [shaped({ platform: 'gwdang', itemId: 'dp99', realUrl: 'https://item.jd.com/2002.html' })] },
  ]);
  const c = offers.get('jd:dp99');
  assert.ok(c, '应归到 jd');
  assert.strictEqual(c.via, 'gwdang', '记下来源是购物党');
  assert.ok(c.url.includes('item.jd.com'), '链接换成真实商品页');
}

{
  // 3) 学到的映射优先于提取器猜测，且用真实 itemId 合并去重
  const { offers } = core.buildCandidatesFromRows(
    [
      { platform: 'jd', shaped: [shaped({ itemId: '100281711627' })] },
      { platform: 'gwdang', shaped: [shaped({ platform: 'gwdang', itemId: 'dp622009205920' })] },
    ],
    {
      learnedLookup: (p, id) =>
        p === 'gwdang' && id === 'dp622009205920'
          ? { real_platform: 'jd', real_item_id: '100281711627', final_url: 'https://item.jd.com/100281711627.html' }
          : null,
    }
  );
  assert.strictEqual(offers.size, 1, '两条路径的同一条商品应合并成一条');
  const merged = offers.get('jd:100281711627');
  assert.strictEqual(merged.via, null, '合并后保留直连数据');
  assert.strictEqual(merged.alsoVia, 'gwdang', '但要记下聚合站也见过');
}

{
  // 4) 聚合站但认不出真实平台 → 保持原平台（后面归为参考源）
  const { offers } = core.buildCandidatesFromRows([
    { platform: 'gwdang', shaped: [shaped({ platform: 'gwdang', itemId: 'dp1' })] },
  ]);
  assert.ok(offers.get('gwdang:dp1'), '认不出就留在原平台');
  assert.strictEqual(offers.get('gwdang:dp1').via, null);
}

{
  // 5) 没有 shaped 时用 items 兜底（历史快照可能只有 items）
  const { retailItems } = core.buildCandidatesFromRows([
    { platform: 'jd', items: [{ id: '9', title: 'x', url: 'u', price_text: '¥9.9' }] },
  ]);
  assert.strictEqual(retailItems.length, 1);
  assert.strictEqual(retailItems[0].platform, 'jd');
}

// ───────────────────── 比价组装配 ─────────────────────

const candidateSet = {
  sources: [
    {
      platform: '1688', itemId: 'A1', title: '货源A', url: 'u1', image: 'i1',
      priceLow: 5.3, priceSource: 'detail-sku',
      specs: [
        { specName: '基础款', price: 5.3, stock: 100, moq: 1, shipping: null },
        { specName: '升级款', price: 6.3, stock: 50, moq: 1, shipping: null },
      ],
    },
    {
      platform: 'taobao', itemId: 'T1', title: '淘宝同款', price: 12.9, url: 'u2', image: 'i2', mall: '某店',
    },
    {
      platform: '1688', itemId: 'B2', title: '另一个批发', priceLow: 8, url: 'u3',
    },
  ],
  retails: [
    { platform: 'taobao', itemId: 'T1', title: '淘宝同款', price: 12.9, listPrice: 16.9, url: 'u2', image: 'i2', mall: '某店' },
    { platform: '1688', itemId: 'B2', title: '另一个批发', price: 8, url: 'u3' },
  ],
};

{
  // 1) 没有候选 → 报明确错误（不是静默返回空组）
  assert.throws(
    () => core.buildConfirmedGroups({ sources: [{ platform: '1688', itemId: 'A1' }], candidateSet: null, linksFor: () => ({ confirmed: new Set() }) }),
    /没有候选数据/,
    '缺候选要报可读错误'
  );
}

{
  // 2) 正常装配：SKU 档位展开、对比项解析、priceSource 透传
  const r = core.buildConfirmedGroups({
    sources: [{ platform: '1688', itemId: 'A1', title: '货源A', url: 'u1', image: 'i1' }],
    candidateSet,
    linksFor: () => ({ confirmed: new Set(['taobao:T1']) }),
  });
  assert.strictEqual(r.groups.length, 1);
  assert.strictEqual(r.orphan, 0);
  const g = r.groups[0];
  assert.strictEqual(g.sourceKey, '1688:A1');
  assert.strictEqual(g.sources.length, 2, '两个 SKU 档位都要带上');
  assert.strictEqual(g.sources[0].specName, '基础款');
  assert.strictEqual(g.sources[0].priceSource, 'detail-sku');
  assert.strictEqual(g.targets.length, 1);
  assert.strictEqual(g.targets[0].platform, 'taobao');
  assert.strictEqual(g.targets[0].listPrice, 16.9, '划线价要透传');
}

{
  // 3) 货源不能当自己的对比项；找不到的对比项静默跳过（商品可能下架）
  const r = core.buildConfirmedGroups({
    sources: [{ platform: '1688', itemId: 'A1', title: '货源A' }],
    candidateSet,
    linksFor: () => ({ confirmed: new Set(['1688:A1', 'jd:GONE']) }),
  });
  assert.strictEqual(r.groups[0].targets.length, 0, '自配对与不存在的目标都要被剔除');
}

{
  // 4) 货源没有可用价格 → 计入 orphan，不产生空组
  const r = core.buildConfirmedGroups({
    sources: [{ platform: '1688', itemId: 'NOPE', title: '不在候选里' }],
    candidateSet,
    linksFor: () => ({ confirmed: new Set() }),
  });
  assert.strictEqual(r.groups.length, 0);
  assert.strictEqual(r.orphan, 1, '要能报告有几个货源取不到价格');
}

{
  // 5) 没勾任何对比项 → 组仍要生成（界面提示「还没勾对比项」，而不是消失）
  const r = core.buildConfirmedGroups({
    sources: [{ platform: '1688', itemId: 'A1', title: '货源A' }],
    candidateSet,
    linksFor: () => ({ confirmed: new Set() }),
  });
  assert.strictEqual(r.groups.length, 1);
  assert.strictEqual(r.groups[0].targets.length, 0);
}

{
  // 6) 只有列表价的货源也能装配（priceSource 回落为 list-approx）
  const r = core.buildConfirmedGroups({
    sources: [{ platform: '1688', itemId: 'B2', title: '另一个批发' }],
    candidateSet,
    linksFor: () => ({ confirmed: new Set() }),
  });
  assert.strictEqual(r.groups.length, 1, '靠 price 字段也要能算');
  assert.strictEqual(r.groups[0].sources[0].priceSource, 'list-approx');
}

console.log('core 接线自检全部通过');
