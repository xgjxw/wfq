/** 纯 Node 自检：node source_plan.test.cjs */
const assert = require('assert');
const sp = require('./source_plan.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

const hot = [
  { key: 'gwdang|1', platform: 'gwdang', itemId: '1', title: '网红大白鹅公仔抱枕女生床上玩偶可爱枕头靠垫儿童大号毛绒玩具', price: 29.9, url: 'u1', mall: '京喜自营官方店', hotScore: 7 },
  { key: 'gwdang|2', platform: 'gwdang', itemId: '2', title: '8H 汽车头枕车用座椅护颈枕记忆棉车载颈椎靠枕', price: 74.7, url: 'u2', mall: '8H车品', hotScore: 6 },
  { key: 'gwdang|3', platform: 'gwdang', itemId: '3', title: '爱尚熊正版小奶龙玩偶公仔毛绒玩具睡觉抱枕', price: 59.9, url: 'u3', mall: '爱尚熊', hotScore: 5 },
];

// ── 锚点 ──
ok('pickAnchors 按热度取前 N 个，带平台/id', () => {
  const a = sp.pickAnchors(hot, { maxAnchors: 2 });
  assert.strictEqual(a.length, 2);
  assert.strictEqual(a[0].id, 'gwdang:1');
  assert.strictEqual(a[0].price, 29.9);
  assert.strictEqual(a[0].mall, '京喜自营官方店');
});

ok('pickAnchors 可以按平台过滤', () => {
  assert.strictEqual(sp.pickAnchors(hot, { platforms: ['manmanbuy'] }).length, 0);
  assert.strictEqual(sp.pickAnchors(hot, { platforms: ['gwdang'] }).length, 3);
});

// ── 计划 ──
ok('buildPlan 每个锚点给出查询（默认只排 1 条，省配额）', () => {
  const plan = sp.buildPlan(sp.pickAnchors(hot, { maxAnchors: 1 }));
  assert.strictEqual(plan[0].queries.length, 1);
  assert.ok(plan[0].queries[0].includes('抱枕') || plan[0].queries[0].includes('公仔'), plan[0].queries[0]);
  assert.ok(plan[0].allQueries.length >= 1);
});

ok('buildPlan 能给备选查询（路线三）', () => {
  const plan = sp.buildPlan(sp.pickAnchors(hot, { maxAnchors: 1 }), { queriesPerAnchor: 3 });
  assert.ok(plan[0].queries.length >= 2, JSON.stringify(plan[0].queries));
  assert.strictEqual(plan[0].queries[0], plan[0].allQueries[0]);
});

ok('planFromKeywords 直接用词当锚点', () => {
  const plan = sp.planFromKeywords(['抱枕', '腰靠']);
  assert.strictEqual(plan.length, 2);
  assert.strictEqual(plan[0].id, 'kw:抱枕');
  assert.deepStrictEqual(plan[0].queries, ['抱枕']);
  assert.strictEqual(plan[0].price, null);
});

ok('groupByQuery 同一个查询只搜一次（热门榜会刷屏同一类商品）', () => {
  const plan = sp.buildPlan(
    sp.pickAnchors(
      [
        { platform: 'gwdang', itemId: '1', title: '卡皮巴拉毛绒玩具公仔A' },
        { platform: 'gwdang', itemId: '2', title: '卡皮巴拉毛绒玩具公仔B' },
        { platform: 'gwdang', itemId: '3', title: '爱尚熊大熊玩偶C' },
      ],
      { maxAnchors: 3 }
    )
  );
  const groups = sp.groupByQuery(plan);
  assert.strictEqual(groups.length, 2, JSON.stringify(groups.map((g) => g.query)));
  assert.strictEqual(groups.find((g) => g.query.startsWith('卡皮巴拉')).anchors.length, 2);
});

ok('pickAnchors 把同一款的 1个装/2个装 合成一个锚点', () => {
  const a = sp.pickAnchors(
    [
      { platform: 'gwdang', itemId: '1', title: '卡皮巴拉毛绒公仔 1个装' },
      { platform: 'gwdang', itemId: '2', title: '卡皮巴拉毛绒公仔 2个装' },
      { platform: 'gwdang', itemId: '3', title: '爱尚熊大熊玩偶' },
    ],
    { maxAnchors: 5 }
  );
  assert.strictEqual(a.length, 2, JSON.stringify(a.map((x) => x.title)));
});

// ── 价格倍数 ──
ok('priceMultiple 只算比值，缺值返回 null', () => {
  assert.strictEqual(sp.priceMultiple(100, 25), 4);
  assert.strictEqual(sp.priceMultiple(null, 25), null);
  assert.strictEqual(sp.priceMultiple(100, null), null);
  assert.strictEqual(sp.priceMultiple(100, 0), null);
});

// ── 打分 ──
const anchor = { platform: 'gwdang', itemId: 'A', title: '爱尚熊正版小奶龙玩偶公仔毛绒玩具睡觉抱枕', price: 59.9 };

ok('疑似同款：标题高度重合、无冲突', () => {
  const r = sp.scoreCandidates(anchor, [
    { itemId: 'X1', title: '小奶龙玩偶公仔毛绒玩具睡觉抱枕', price: 18 },
  ]);
  assert.strictEqual(r.tier, 'likely');
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].platform, '1688');
  assert.strictEqual(r.items[0].priceMultiple, 3.33);
});

ok('件数冲突直接 reject（*1个 vs *2个 这类假同款）', () => {
  const r = sp.scoreCandidates(
    { platform: 'manmanbuy', itemId: 'B', title: '桶装水抽水器手压式吸水器*1个', price: 20 },
    [{ itemId: 'Y1', title: '桶装水抽水器手压式吸水器*2个', price: 20 }]
  );
  assert.strictEqual(r.tier, 'none');
  assert.strictEqual(r.counts.rejected, 1);
  assert.ok(r.rejected[0].conflicts.join('').includes('件数'));
});

ok('shaped 结构的 price 是对象也能取数（界面传进来的就是这种）', () => {
  const anchor2 = { platform: 'gwdang', itemId: 'A', title: '爱尚熊小奶龙玩偶公仔毛绒玩具', price: 59.9 };
  const r = sp.scoreCandidates(anchor2, [
    { itemId: 's1', title: '小奶龙玩偶公仔毛绒玩具', price: { value: 14, high: null, kind: 'plain' }, comparablePrice: 14, url: 'u' },
  ]);
  assert.strictEqual(r.items[0].price, 14);
  assert.strictEqual(r.items[0].priceMultiple, 4.28);
});

ok('同一张主图（imageId 相等）算强证据，但件数冲突照样否掉', () => {
  const img = 'https://cbu01.alicdn.com/img/ibank/O1CN01abc123_!!221-0-cib.jpg';
  const anchorA = { platform: 'gwdang', itemId: 'q', title: '毛绒公仔抱枕*1个', price: 30, image: img };
  // 同图、无冲突 → 给「同一张主图」理由
  const r1 = sp.scoreCandidates(anchorA, [
    { itemId: 'k1', title: '毛绒公仔抱枕*1个', price: 10, image: img, url: 'u' },
  ]);
  assert.strictEqual(r1.items[0].sameImage, true);
  assert.ok(r1.items[0].reasons.join('').includes('同一张主图'));
  // 同图但件数不同（*1个 vs *2个）→ 仍然 reject，不许冒充同款
  const r2 = sp.scoreCandidates(anchorA, [
    { itemId: 'k2', title: '毛绒公仔抱枕*2个', price: 10, image: img, url: 'u' },
  ]);
  assert.strictEqual(r2.counts.rejected, 1);
});

ok('打分权重按实测标定：主图让位给标题', () => {
  assert.ok(sp.SCORE_OPTS.weightTitle > sp.SCORE_OPTS.weightImage);
  assert.strictEqual(sp.SCORE_OPTS.imageVeto, 0.35);
});

ok('priceOf：优先 comparablePrice，其次 price.value，最后 sortPrice', () => {
  assert.strictEqual(sp.priceOf({ comparablePrice: 12, price: { value: 99 } }), 12);
  assert.strictEqual(sp.priceOf({ price: { value: 15 } }), 15);
  assert.strictEqual(sp.priceOf({ sortPrice: 8 }), 8);
  assert.strictEqual(sp.priceOf({ price: { value: null } }), null);
  assert.strictEqual(sp.priceOf(null), null);
});

ok('类目冲突直接 reject（腰靠 vs 毛绒公仔）', () => {
  const r = sp.scoreCandidates(
    { platform: '1688', itemId: 'C', title: '汽车腰靠头枕套装记忆棉靠垫', price: 14.5 },
    [{ itemId: 'Z1', title: '芙崽AI憨憨早教情感潮流毛绒陪伴机器人AI互动玩偶', price: 349 }]
  );
  assert.strictEqual(r.counts.rejected, 1);
  assert.ok(r.rejected[0].conflicts.join('').includes('类目'));
});

ok('同类但不同款 → comparable，且仍然只给 3 条', () => {
  const r = sp.scoreCandidates(anchor, [
    { itemId: 'a', title: '毛绒玩具公仔抱枕小奶龙恐龙', price: 15 },
    { itemId: 'b', title: '玩偶公仔毛绒玩具布娃娃', price: 12 },
    { itemId: 'c', title: '毛绒抱枕靠垫玩偶', price: 9 },
    { itemId: 'd', title: '公仔玩偶抱枕毛绒', price: 8 },
  ]);
  assert.strictEqual(r.tier, 'comparable');
  assert.strictEqual(r.items.length, 3);
});

ok('完全无关的候选不算找到', () => {
  const r = sp.scoreCandidates(anchor, [{ itemId: 'q', title: '不锈钢厨房置物架多层落地', price: 30 }]);
  assert.strictEqual(r.tier, 'none');
  assert.strictEqual(r.items.length, 0);
  assert.ok(r.counts.weak >= 1 || r.counts.rejected >= 1);
});

ok('没有主图证据时标 needsImageCheck（标题极像也不冒充确定）', () => {
  const r = sp.scoreCandidates(anchor, [{ itemId: 'w', title: '爱尚熊正版小奶龙玩偶公仔毛绒玩具睡觉抱枕', price: 20 }]);
  assert.strictEqual(r.items[0].basis, 'title-only');
  assert.strictEqual(r.items[0].needsImageCheck, true);
});

// ── 汇总 ──
ok('summarize 出总量与每行档位，并带上免责声明', () => {
  const results = [
    { plan: { id: 'gwdang:1', platform: 'gwdang', itemId: '1', title: '大鹅抱枕', price: 29.9, queries: ['抱枕'] }, candidates: [{ itemId: 'p', title: '大鹅抱枕毛绒公仔', price: 12 }] },
    { plan: { id: 'gwdang:2', platform: 'gwdang', itemId: '2', title: '汽车头枕', price: 74.7, queries: ['头枕'] }, candidates: [] },
  ];
  const rep = sp.summarize(results);
  assert.strictEqual(rep.totals.anchors, 2);
  assert.strictEqual(rep.totals.likely + rep.totals.comparable + rep.totals.none, 2);
  assert.ok(rep.disclaimer.includes('未核同款'));
  assert.strictEqual(rep.rows[1].tier, 'none');
  assert.strictEqual(rep.rows[0].queryUsed, '抱枕');
});

ok('summarize 记录被否掉的候选（给人看为什么否）', () => {
  const rep = sp.summarize([
    {
      plan: { id: 'x', platform: 'manmanbuy', itemId: 'x', title: '抽水器*1个', price: 20, queries: ['抽水器'] },
      candidates: [{ itemId: 'y', title: '抽水器*2个', price: 20 }],
    },
  ]);
  assert.strictEqual(rep.rows[0].tier, 'none');
  assert.ok(rep.rows[0].rejectedSample[0].conflicts.join('').includes('件数'));
});

console.log(`\n${pass} 项通过`);
