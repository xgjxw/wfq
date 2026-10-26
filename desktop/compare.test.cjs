/** 纯 Node 自检：node compare.test.cjs */
const assert = require('assert');
const c = require('./compare.cjs');

// ── 规格抽取 ──
assert.deepStrictEqual(
  (() => {
    const s = c.extractProductSpecs('富光 316L不锈钢保温杯 500ml 2个装');
    return { category: s.category, material: s.material, capacityMl: s.capacityMl, pack: s.pack };
  })(),
  { category: '保温杯', material: '316不锈钢', capacityMl: 500, pack: 2 }
);

assert.strictEqual(c.extractProductSpecs('桶装水抽水器 2L 大容量').capacityMl, 2000);
assert.strictEqual(c.extractProductSpecs('手压式抽水泵').category, '抽水器');

// ── 同款判定 ──
const src = c.extractProductSpecs('316不锈钢保温杯 500ml');
const sameAs = c.extractProductSpecs('富光 316不锈钢保温杯 500ml 便携');
const diffCap = c.extractProductSpecs('316不锈钢保温杯 750ml');
const diffMat = c.extractProductSpecs('304不锈钢保温杯 500ml');
const diffCat = c.extractProductSpecs('不锈钢收纳架');

assert.strictEqual(c.judgeSame(src, sameAs, 0.7).level, 'strong');
assert.strictEqual(c.judgeSame(src, diffCap, 0.7).level, 'conflict');
assert.strictEqual(c.judgeSame(src, diffMat, 0.7).level, 'conflict');
assert.strictEqual(c.judgeSame(src, diffCat, 0.8).level, 'conflict');

// ── 成本核算 ──
const assumptions = {
  feeRates: { taobao: 0.06, jd: 0.08 },
  packaging: 1,
  afterSalesRate: 0.07,
  shippingPerUnit: 5,
  targetContribution: 5,
};
const cost = c.computeCost({ price: 1.55, shipping: 3 }, assumptions);
// 1.55 + 3 + 1 = 5.55；售后 5.55*0.07 = 0.39；合计 5.94
assert.deepStrictEqual(
  { purchase: cost.purchase, shipping: cost.shipping, packaging: cost.packaging, afterSales: cost.afterSales, total: cost.total },
  { purchase: 1.55, shipping: 3, packaging: 1, afterSales: 0.39, total: 5.94 }
);

// ── 方案判定 ──
const plan = c.computePlan('taobao', 12.9, cost, assumptions);
// 佣金 12.9*0.06=0.774 → 0.77；贡献 12.9-0.77-5.94 = 6.19
assert.strictEqual(plan.fee, 0.77);
assert.strictEqual(plan.contribution, 6.19);
assert.strictEqual(plan.verdict, 'recommended');
assert.strictEqual(plan.breakeven, 6.32); // 5.94/0.94

const thin = c.computePlan('taobao', 7.0, cost, assumptions);
assert.strictEqual(thin.contribution, 0.64);
assert.strictEqual(thin.verdict, 'possible');

const lose = c.computePlan('taobao', 5.0, cost, assumptions);
assert.ok(lose.contribution < 0);
assert.strictEqual(lose.verdict, 'no_margin');

// ── 分组 ──
const sources = [
  { platform: '1688', itemId: 'A1', title: '桶装水抽水器 手动压水器', specName: '基础款', price: 1.55, shipping: 3, moq: 1, stock: 250171, url: 'https://x/a1' },
  { platform: '1688', itemId: 'A2', title: '桶装水抽水器 手动压水器', specName: '升级款', price: 3.4, shipping: 3, moq: 1, stock: 303453, url: 'https://x/a2' },
];
const retails = [
  { platform: 'taobao', itemId: 'T1', title: '桶装水抽水器 手压式 压水器', price: 12.9, url: 'https://x/t1' },
  { platform: 'taobao', itemId: 'T2', title: '桶装水抽水器 手压式 压水器', price: 13.5, url: 'https://x/t2' },
  { platform: 'jd', itemId: 'J1', title: '桶装水抽水器 手压式', price: 6.9, url: 'https://x/j1' },
  { platform: 'taobao', itemId: 'T3', title: '不锈钢收纳架 三层', price: 59, url: 'https://x/t3' },
];
const report = c.compare({ keyword: '抽水器', sources, retails, assumptions });

assert.strictEqual(report.groups.length, 1, '同商品的两个 SKU 应共用一组');
assert.strictEqual(report.groups[0].sources.length, 2, '组内应有两个档位');
assert.strictEqual(report.groups[0].sources[0].price, 1.55, '组内按价格升序，最便宜的在前');
assert.strictEqual(report.summary.sourceCount, 2);
assert.ok(report.summary.retailCount >= 3);
// 收纳架类目冲突，不应被归入抽水器组
const allRetailIds = report.groups.flatMap((g) => g.retails.map((r) => r.itemId));
assert.ok(!allRetailIds.includes('T3'), '类目冲突的零售不该被归组');

// 组内应以最便宜档（¥1.55）核算
const first = report.groups[0];
assert.strictEqual(first.cost.purchase, 1.55, '成本按组内最便宜 SKU 核算');
assert.ok(first.plans.length >= 2, '淘宝与京东都应有方案');
assert.strictEqual(first.best.platform, first.plans[0].platform);
assert.ok(first.plans[0].contribution >= first.plans[1].contribution, '方案按贡献降序');

// 口径声明必须存在
assert.ok(report.caveats.some((x) => x.includes('未核同款')));
assert.ok(report.caveats.some((x) => x.includes('假设值')));
assert.ok(report.caveats.some((x) => x.includes('SKU')));

console.log('compare 自检全部通过');
console.log('组数:', report.groups.length, '| 推荐组:', report.summary.recommendedCount);
report.groups.forEach((g) => {
  console.log(`  组 ${g.groupId} ${g.level} 货源 ¥${g.sources[0].price} 成本 ¥${g.cost.total}` +
    (g.best ? ` 最优 ${g.best.platform} ¥${g.best.listPrice} 贡献 ¥${g.best.contribution}` : ' 无方案'));
});
