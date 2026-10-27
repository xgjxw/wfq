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


// ── 三档报价：价格带很宽时不能用中位数当结论 ──
{
  const band = c.priceBand([2.77, 15.7, 99]);
  assert.strictEqual(band.n, 3);
  assert.ok(band.p25 < band.median && band.median < band.p75, '三档必须递增');
  assert.strictEqual(band.low, 2.77);
  assert.strictEqual(band.high, 99);
  assert.ok(band.spread > 2, '倍差要算出来');

  const single = c.priceBand([10]);
  assert.strictEqual(single.p25, 10);
  assert.strictEqual(single.spread, 1, '单条数据倍差为 1');

  // 价格带 ¥2.77~99 的同款组：判定必须用 P25，不能拿 P75 说话
  const spreadReport = c.compare({
    keyword: '抽水器',
    sources: [{ platform: '1688', itemId: 'A1', title: '桶装水抽水器 手动压水器', price: 1.55, shipping: 3, moq: 1 }],
    retails: [
      { platform: 'gwdang', itemId: 'G1', title: '桶装水抽水器 手压式', price: 2.77 },
      { platform: 'gwdang', itemId: 'G2', title: '桶装水抽水器 手压式', price: 15.7 },
      { platform: 'gwdang', itemId: 'G3', title: '桶装水抽水器 手压式', price: 99 },
    ],
    assumptions: { feeRates: { gwdang: 0.06 }, shippingPerUnit: 3, targetContribution: 5 },
  });
  const p = spreadReport.groups[0].plans[0];
  assert.ok(p.scenarios.conservative && p.scenarios.neutral && p.scenarios.optimistic, '三档情景都要给');
  assert.strictEqual(p.contribution, p.scenarios.conservative.contribution, 'headline 用保守档');
  assert.ok(p.optimisticContribution > p.conservativeContribution, '乐观应高于保守');
  assert.notStrictEqual(p.verdict, 'recommended', '价格带这么宽不该判 recommended');
  // 保守价 9.23 已低于保本 6.32? 不，9.23 > 6.32，所以可能是 possible；但绝不能是 recommended
  assert.ok(['possible', 'no_margin'].includes(p.verdict), '宽价格带只能 possible 或 no_margin');
}

// ── 保守口径统计 ──
{
  const rep = c.compare({
    keyword: 'x',
    sources: [{ platform: '1688', itemId: 'A', title: '保温杯 500ml 不锈钢', price: 10, shipping: 5, moq: 1 }],
    retails: [
      { platform: 'taobao', itemId: 'T1', title: '保温杯 500ml 不锈钢', price: 11 },
      { platform: 'taobao', itemId: 'T2', title: '保温杯 500ml 不锈钢', price: 12 },
    ],
    assumptions: { feeRates: { taobao: 0.06 }, shippingPerUnit: 5, targetContribution: 5 },
  });
  assert.ok(rep.summary.conservativePositiveCount != null, '必须有保守口径统计');
  const plan = rep.groups[0].plans[0];
  assert.ok(plan.conservativeContribution <= plan.neutralContribution, '保守 ≤ 中性');
  assert.ok(plan.neutralContribution <= plan.optimisticContribution, '中性 ≤ 乐观');
}

console.log('三档报价用例通过');


// ── 功能属性 / 品牌 / 关键词堆砌：同款判定的关键三刀 ──
{
  const judge = (a, b) =>
    c.judgeSame(c.extractProductSpecs(a), c.extractProductSpecs(b),
      c.diceSimilarity(c.normalizeTitle(a), c.normalizeTitle(b)));

  // 电动 vs 手动：类目都是抽水器，但绝不能算同款
  assert.strictEqual(judge('桶装水抽水器 电动抽水泵', '桶装水抽水器 手动压水器').level, 'conflict',
    '电动与手动必须判冲突');

  // 折叠 vs 台式
  assert.strictEqual(judge('抽水器 折叠式', '抽水器 台式一体').level, 'conflict', '安装形态冲突');

  // 品牌不同
  assert.strictEqual(judge('美的保温杯500ml', '苏泊尔保温杯500ml').level, 'conflict', '品牌冲突');

  // 品牌相同 → 可以 strong
  assert.strictEqual(judge('美的保温杯500ml', '美的保温杯 500ml 大容量').level, 'strong', '品牌一致应可判 strong');

  // 标题把电动/手动一起堆砌 → 判不了，最多 weak（不能误报 strong）
  const junk = judge('新款桶装水抽水器电动饮水机手动压水器折叠式智能充电抽水机', '桶装水抽水器 手动压水器');
  assert.strictEqual(junk.level, 'weak', '关键词堆砌时不允许判 strong');
  assert.ok(junk.reasons.some((r) => r.includes('矛盾')), '要说明为什么判不了');

  // 真同款仍然 strong
  assert.strictEqual(judge('桶装水抽水器电动抽水泵折叠', '桶装水抽水器电动抽水泵折叠').level, 'strong');
}

console.log('同款判定用例通过');


// ── 人工确认优先于规则（这是 confirmed 的唯一来源）──
{
  const sources = [{ platform: '1688', itemId: 'OFFER1', offerId: 'OFFER1', title: '桶装水抽水器 电动抽水泵', price: 6.5, shipping: null }];
  const retails = [
    { platform: 'jd', itemId: 'J1', title: '桶装水抽水器 手动压水器', price: 25 },
    { platform: 'jd', itemId: 'J2', title: '桶装水抽水器 电动自动上水', price: 18 },
  ];
  const asm = { mode: 'dropship', feeRates: { jd: 0.08 } };

  // 没有人工记录：手动那条按规则被判冲突剔除
  const auto = c.compare({ keyword: 'x', sources, retails, assumptions: asm }).groups[0];
  assert.ok(!auto.retails.some((r) => r.itemId === 'J1'), '规则应剔除电动 vs 手动');
  assert.notStrictEqual(auto.level, 'confirmed', '规则永远不能产生 confirmed');

  // 人工确认 J1 + 人工否决 J2
  const manualLinks = new Map([
    ['1688:OFFER1', { confirmed: new Set(['jd:J1']), rejected: new Set(['jd:J2']) }],
  ]);
  const human = c.compare({ keyword: 'x', sources, retails, assumptions: asm, manualLinks }).groups[0];
  assert.ok(human.retails.some((r) => r.itemId === 'J1' && r.matchLevel === 'confirmed'), '人工确认的必须入组');
  assert.ok(!human.retails.some((r) => r.itemId === 'J2'), '人工否决的规则不得翻案');
  assert.strictEqual(human.level, 'confirmed', '人工确认后组级别为 confirmed');
  assert.ok(human.reasons.some((r) => r.includes('人工确认')), '理由要写明人工确认');
}

console.log('人工确认用例通过');


// ── 平台性质三分：只有真实零售渠道才算上架方案 ──
{
  assert.strictEqual(c.platformKind('taobao'), 'retail');
  assert.strictEqual(c.platformKind('jd'), 'retail');
  assert.strictEqual(c.platformKind('1688'), 'wholesale');
  assert.strictEqual(c.platformKind('gwdang'), 'aggregator');
  assert.strictEqual(c.platformKind('manmanbuy'), 'aggregator');

  const rep = c.compareConfirmed({
    keyword: 'x',
    assumptions: { mode: 'dropship', feeRates: { jd: 0.08, gwdang: 0.06 } },
    groups: [{
      sourceKey: '1688:A',
      sources: [{ platform: '1688', itemId: 'A', title: '货源', price: 6.5 }],
      targets: [
        { platform: 'jd', itemId: 'J', title: '京东同款', price: 25 },
        { platform: 'gwdang', itemId: 'G', title: '购物党展示价', price: 18 },
        { platform: 'manmanbuy', itemId: 'M', title: '慢慢买展示价', price: 20 },
        { platform: '1688', itemId: 'B', title: '另一个批发', price: 8 },
      ],
    }],
  });
  const g = rep.groups[0];
  const by = Object.fromEntries(g.targets.map((t) => [t.platform, t]));

  // 京东是唯一能算上架方案的
  assert.strictEqual(by.jd.kind, 'listing', '京东是零售渠道');
  assert.ok(by.jd.contribution != null, 'listing 必须有单件贡献');
  assert.strictEqual(g.plans.length, 1, '只有 1 个可上架平台');

  // 聚合站必须是 reference，且不带佣金/贡献
  assert.strictEqual(by.gwdang.kind, 'reference', '购物党是第三方比价站');
  assert.strictEqual(by.gwdang.fee, undefined, '聚合站不该有佣金');
  assert.strictEqual(by.gwdang.contribution, undefined, '聚合站不该有单件贡献');
  assert.strictEqual(by.manmanbuy.kind, 'reference');
  assert.ok(by.gwdang.note && by.gwdang.note.includes('不是你'), '要说明它不是销售渠道');

  // 1688 是批发同行
  assert.strictEqual(by['1688'].kind, 'peer', '1688 是批发对照');
  assert.strictEqual(by['1688'].fee, undefined);

  // 排序：listing → peer → reference
  assert.deepStrictEqual(g.targets.map((t) => t.kind), ['listing', 'peer', 'reference', 'reference']);
}

console.log('平台三分用例通过');


// ── 聚合站条目还原真实平台 ──
{
  const ur = require('./url_resolve.cjs');
  const p1 = ur.parseRealUrl('https://item.jd.com/100281711627.html');
  assert.deepStrictEqual(p1, { platform: 'jd', itemId: '100281711627' });

  const p2 = ur.parseRealUrl('https://item.taobao.com/item.htm?id=1077323730361');
  assert.strictEqual(p2.platform, 'taobao');
  assert.strictEqual(p2.itemId, '1077323730361');

  // 天猫归到淘宝
  assert.strictEqual(ur.parseRealUrl('https://detail.tmall.com/item.htm?id=612345678901').platform, 'taobao');

  // 聚合站自己的包装链接不能当成真实平台
  assert.strictEqual(ur.parseRealUrl('https://www.gwdang.com/crc64/dp622009205920-370'), null);
  assert.strictEqual(ur.parseRealUrl('https://cu.manmanbuy.com/discuxiao_592143495.aspx'), null);

  // 认不出就不猜
  assert.strictEqual(ur.parseRealUrl('https://example.com/x'), null);
  assert.strictEqual(ur.parseRealUrl(''), null);
}

console.log('聚合站还原用例通过');


// ── 图片指纹（辅助人工核验，不自动判定）──
{
  const ih = require('./image_hash.cjs');
  // 阿里图床唯一图片 id：卖家复用同一张主图时相同
  assert.strictEqual(
    ih.imageId('https://cbu01.alicdn.com/img/ibank/O1CN01sNDGU51VVsIMR6C6R_!!2217946392659-0-cib.jpg'),
    'o1cn01sndgu51vvsimr6c6r'
  );
  assert.strictEqual(ih.imageId('https://example.com/a.jpg'), null);

  // 同一哈希相似度 1，完全不同最低 0
  assert.strictEqual(ih.similarity('87aec2ea7a7ab6fa', '87aec2ea7a7ab6fa'), 1);
  assert.ok(ih.similarity('87aec2ea7a7ab6fa', '0123010c0c0c0c98') < 0.7);

  // webp 后缀要能转成可解码地址
  const dec = ih.toDecodable('https://x/O1CN01abc_!!1-0-cib.jpg_460x460q100.jpg_.webp');
  assert.ok(!dec.endsWith('.webp'), 'webp 要去掉');
  assert.ok(dec.endsWith('.jpg'), '应落到 jpg');
}

console.log('图片指纹用例通过');

console.log('compare 自检全部通过');
console.log('组数:', report.groups.length, '| 推荐组:', report.summary.recommendedCount);
report.groups.forEach((g) => {
  console.log(`  组 ${g.groupId} ${g.level} 货源 ¥${g.sources[0].price} 成本 ¥${g.cost.total}` +
    (g.best ? ` 最优 ${g.best.platform} ¥${g.best.listPrice} 贡献 ¥${g.best.contribution}` : ' 无方案'));
});
