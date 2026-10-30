/** 纯 Node 自检：node hot_watch.test.cjs */
const assert = require('assert');
const hw = require('./hot_watch.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

const T0 = '2026-10-28T10:00:00.000Z';
const T1 = '2026-10-29T10:00:00.000Z';
const T2 = '2026-10-30T10:00:00.000Z';

const raw = (over = {}) => ({
  id: '596500959',
  title: '芙崽AI憨憨早教情感潮流毛绒陪伴机器人',
  price_text: '¥349',
  list_price_text: '¥499',
  mall: '京东自营',
  listed_at: '2小时前',
  url: 'https://s.manmanbuy.com/discuxiao_596500959.aspx',
  image_url: 'https://img14.360buyimg.com/x.jpg',
  ...over,
});

// ── 归一化 ──
ok('normalizeItem 抽出价格、划线价、折扣、商城', () => {
  const it = hw.normalizeItem(raw(), { platform: 'manmanbuy', keyword: '毛绒公仔', at: T0 });
  assert.strictEqual(it.price, 349);
  assert.strictEqual(it.listPrice, 499);
  assert.strictEqual(it.mall, '京东自营');
  assert.strictEqual(it.discount, Number((1 - 349 / 499).toFixed(2)));
  assert.strictEqual(it.key, 'manmanbuy|596500959');
});

ok('normalizeItem：没有 itemId 的条目直接丢', () => {
  assert.strictEqual(hw.normalizeItem({ title: '无 id' }, { platform: 'manmanbuy' }), null);
});

ok('normalizeItem：带条件的价（新人价）不算折扣', () => {
  const it = hw.normalizeItem(raw({ price_text: '新人价 ¥19.9', list_price_text: '¥99' }), { platform: 'manmanbuy', at: T0 });
  assert.strictEqual(it.discount, null);
});

ok('normalizeItem：划线价不高于现价时不算折扣', () => {
  const it = hw.normalizeItem(raw({ price_text: '¥99', list_price_text: '¥99' }), { platform: 'manmanbuy', at: T0 });
  assert.strictEqual(it.discount, null);
});

ok('评论数：从 text 里读「100万评论」，这是热度代理不是销量', () => {
  const it = hw.normalizeItem(raw({ text: '毛绒公仔 ¥8.48 自营 京喜自营官方店 100万评论' }), { platform: 'gwdang', at: T0, keyword: '毛绒公仔' });
  assert.strictEqual(it.reviewCount, 1000000);
  const it2 = hw.normalizeItem(raw({ text: '毛绒公仔 ¥20 3431评论' }), { platform: 'gwdang', at: T0, keyword: '毛绒公仔' });
  assert.strictEqual(it2.reviewCount, 3431);
  const it3 = hw.normalizeItem(raw({ text: '毛绒公仔 没有评论数' }), { platform: 'gwdang', at: T0, keyword: '毛绒公仔' });
  assert.strictEqual(it3.reviewCount, null);
});

ok('历史新低：比价站标的直接采信', () => {
  const it = hw.normalizeItem(raw({ price_signal: '历史新低' }), { platform: 'manmanbuy', at: T0, keyword: '毛绒公仔' });
  assert.strictEqual(it.historicalLow, true);
  assert.deepStrictEqual(it.signals, ['历史新低']);
});

ok('热度分：被多个种子词召回算需求面广', () => {
  let state = hw.applyRound(null, { at: T0, platform: 'gwdang', keyword: '毛绒公仔', items: [raw({ id: 'K', title: '毛绒公仔抱枕靠垫' })] }).state;
  state = hw.applyRound(state, { at: T1, platform: 'gwdang', keyword: '抱枕靠垫', items: [raw({ id: 'K', title: '毛绒公仔抱枕靠垫' })] }).state;
  const rep = hw.buildReport(state, { now: T1, days: 7 });
  const row = rep.hot.find((x) => x.itemId === 'K');
  assert.strictEqual(row.keywordHits, 2);
  assert.strictEqual(row.scoreParts.keywordHits, 2);
});

// ── 一轮并入状态 ──
ok('推荐位不算搜索结果：和查询词毫无共同的卡片被丢掉', () => {
  const r = hw.applyRound(null, {
    at: T0,
    platform: 'manmanbuy',
    keyword: '毛绒公仔',
    items: [
      raw({ id: 'OK1', title: '毛绒公仔抱枕' }),
      raw({ id: 'AD1', title: '依视路 钻晶高清不发黄膜岩1.6折射率非球面镜片' }),
      raw({ id: 'AD2', title: '迈乐 橡胶大底 男女款防滑耐磨透气越野登山跑鞋' }),
    ],
  });
  assert.deepStrictEqual(Object.keys(r.state.items), ['manmanbuy|OK1']);
  assert.strictEqual(r.newItems.length, 1);
});

ok('没有给查询词时不筛（历史数据/手动导入仍能进库）', () => {
  const r = hw.applyRound(null, { at: T0, platform: 'manmanbuy', items: [raw({ id: 'A', title: '随便什么商品' })] });
  assert.strictEqual(Object.keys(r.state.items).length, 1);
});

ok('第一轮：全部算新出现', () => {
  const r = hw.applyRound(null, { at: T0, platform: 'manmanbuy', keyword: '毛绒公仔', items: [raw(), raw({ id: 'X2', title: '毛绒公仔抱枕' })] });
  assert.strictEqual(Object.keys(r.state.items).length, 2);
  assert.strictEqual(r.newItems.length, 2);
  assert.strictEqual(r.priceDrops.length, 0);
  assert.strictEqual(r.state.rounds.length, 1);
  assert.strictEqual(r.state.rounds[0].newCount, 2);
});

ok('第二轮同一条：seenCount 累加，不重复算新出现', () => {
  const r1 = hw.applyRound(null, { at: T0, platform: 'manmanbuy', items: [raw()] });
  const r2 = hw.applyRound(r1.state, { at: T1, platform: 'manmanbuy', items: [raw()] });
  assert.strictEqual(r2.newItems.length, 0);
  const rec = r2.state.items['manmanbuy|596500959'];
  assert.strictEqual(rec.seenCount, 2);
  assert.strictEqual(rec.firstSeenAt, T0, '首见时间不能被刷新');
  assert.strictEqual(rec.lastSeenAt, T1);
});

ok('降价：记一次 drop，并更新最低价', () => {
  const r1 = hw.applyRound(null, { at: T0, platform: 'manmanbuy', items: [raw({ price_text: '¥349' })] });
  const r2 = hw.applyRound(r1.state, { at: T1, platform: 'manmanbuy', items: [raw({ price_text: '¥299' })] });
  assert.strictEqual(r2.priceDrops.length, 1);
  assert.strictEqual(r2.priceDrops[0].from, 349);
  assert.strictEqual(r2.priceDrops[0].to, 299);
  assert.strictEqual(r2.priceDrops[0].pct, Number((50 / 349).toFixed(2)));
  const rec = r2.state.items['manmanbuy|596500959'];
  assert.strictEqual(rec.priceLow, 299);
  assert.strictEqual(rec.priceHigh, 349);
});

ok('涨价不记 drop，但最高价跟上', () => {
  const r1 = hw.applyRound(null, { at: T0, platform: 'manmanbuy', items: [raw({ price_text: '¥299' })] });
  const r2 = hw.applyRound(r1.state, { at: T1, platform: 'manmanbuy', items: [raw({ price_text: '¥349' })] });
  assert.strictEqual(r2.priceDrops.length, 0);
  assert.strictEqual(r2.state.items['manmanbuy|596500959'].priceHigh, 349);
});

ok('价格历史累计，且被截断到 60 条', () => {
  let state = null;
  for (let i = 0; i < 70; i += 1) {
    const r = hw.applyRound(state, { at: T0, platform: 'manmanbuy', items: [raw({ price_text: '¥' + (300 + i) })] });
    state = r.state;
  }
  const rec = state.items['manmanbuy|596500959'];
  assert.strictEqual(rec.seenCount, 70);
  assert.strictEqual(rec.history.length, 60);
  assert.strictEqual(rec.history[59].price, 369);
});

ok('同一商品换关键词再出现：关键词被累计', () => {
  const t = raw({ title: '毛绒公仔抱枕靠垫' });
  const r1 = hw.applyRound(null, { at: T0, platform: 'manmanbuy', keyword: '毛绒公仔', items: [t] });
  const r2 = hw.applyRound(r1.state, { at: T1, platform: 'manmanbuy', keyword: '抱枕靠垫', items: [t] });
  assert.deepStrictEqual(r2.state.items['manmanbuy|596500959'].keywords, ['毛绒公仔', '抱枕靠垫']);
});

ok('不同平台同 id 不算同一条', () => {
  const r1 = hw.applyRound(null, { at: T0, platform: 'manmanbuy', items: [raw()] });
  const r2 = hw.applyRound(r1.state, { at: T1, platform: 'gwdang', items: [raw()] });
  assert.strictEqual(Object.keys(r2.state.items).length, 2);
  assert.strictEqual(r2.newItems.length, 1);
});

// ── 报告 ──
const seedState = () => {
  let state = null;
  // 老商品：3 天前首见，见 4 次，无折扣
  for (const at of ['2026-10-27T10:00:00.000Z', '2026-10-28T10:00:00.000Z', '2026-10-29T10:00:00.000Z', T2]) {
    state = hw.applyRound(state, {
      at, platform: 'manmanbuy', keyword: '电子秤',
      items: [raw({ id: 'OLD', title: '厨房电子秤', price_text: '¥59', list_price_text: '' })],
    }).state;
  }
  // 新商品：今天首见，五折
  state = hw.applyRound(state, {
    at: T2, platform: 'manmanbuy', keyword: '毛绒公仔',
    items: [raw({ id: 'NEW', title: '毛绒公仔抱枕', price_text: '¥50', list_price_text: '¥100' })],
  }).state;
  return state;
};

ok('report：窗口内的新商品被标 isNew', () => {
  // days=2：since 落在 10-28，老商品首见 10-27 就在窗口外，算「不是新的」
  const rep = hw.buildReport(seedState(), { now: T2, days: 2 });
  const newItem = rep.hot.find((x) => x.itemId === 'NEW');
  const oldItem = rep.hot.find((x) => x.itemId === 'OLD');
  assert.strictEqual(newItem.isNew, true);
  assert.strictEqual(oldItem.isNew, false);
});

ok('report：窗口外的商品不进榜', () => {
  const rep = hw.buildReport(seedState(), { now: '2026-11-30T10:00:00.000Z', days: 7 });
  assert.strictEqual(rep.hot.length, 0);
  assert.strictEqual(rep.totals.items, 2, '历史总量仍然保留');
});

ok('report：hotScore 按口径算（频次 + 新出现 + 折扣）', () => {
  const rep = hw.buildReport(seedState(), { now: T2, days: 2 });
  const oldItem = rep.hot.find((x) => x.itemId === 'OLD');
  const newItem = rep.hot.find((x) => x.itemId === 'NEW');
  assert.strictEqual(oldItem.hotScore, 4, '见 4 次、非新、无折扣');
  assert.strictEqual(newItem.hotScore, 1 + 3 + 5, '见 1 次 + 新出现 + 五折封顶 5');
  assert.strictEqual(rep.hot[0].itemId, 'NEW', '新品排在前');
});

ok('report：热词只从窗口内商品提炼，并带覆盖数', () => {
  const state = hw.applyRound(null, {
    at: T2, platform: 'manmanbuy',
    items: [
      raw({ id: 'A', title: '毛绒公仔抱枕' }),
      raw({ id: 'B', title: '卡通抱枕靠垫' }),
      raw({ id: 'C', title: '毛绒公仔玩偶' }),
    ],
  }).state;
  const rep = hw.buildReport(state, { now: T2, days: 7, minDocFreq: 2 });
  const terms = rep.terms.map((t) => t.term);
  assert.ok(terms.includes('公仔'), terms.join(','));
  assert.ok(terms.includes('抱枕'), terms.join(','));
  assert.ok(!terms.includes('玩偶'), '只出现一次的词不该上榜（minDocFreq=2）');
});

ok('report：属性标签一起给出', () => {
  const state = hw.applyRound(null, {
    at: T2, platform: 'manmanbuy',
    items: [raw({ id: 'A', title: '车载靠垫' }), raw({ id: 'B', title: '车载头枕' })],
  }).state;
  const rep = hw.buildReport(state, { now: T2, days: 7 });
  assert.strictEqual(rep.attributes[0].term, '车载');
});

// ── 词包 ──
ok('packFromReport 产出与 config/keyword-packs 同构的词包', () => {
  const rep = hw.buildReport(seedState(), { now: T2, days: 7, minDocFreq: 1 });
  const pack = hw.packFromReport(rep, { id: 'hot-test', theme: '测试' });
  assert.strictEqual(pack.id, 'hot-test');
  assert.ok(Array.isArray(pack.keywords));
  assert.ok(pack.keywords.length >= 1);
  assert.strictEqual(pack.source_platforms[0], '1688');
  assert.strictEqual(pack.gap_seconds_by_side.source, 45);
  assert.ok(pack.note.includes('hot_watch'));
});

ok('packFromReport：词表去重且不超过上限', () => {
  const rep = { generatedAt: T2, windowDays: 7, totals: { recent: 5 }, terms: [
    { term: '抱枕', kind: 'dict', docFreq: 3 },
    { term: '抱枕', kind: 'dict', docFreq: 3 },
    { term: '腰靠', kind: 'dict', docFreq: 3 },
    { term: '怪词', kind: 'suffix', docFreq: 1 },
  ] };
  const pack = hw.packFromReport(rep, { maxKeywords: 2, minDocFreq: 2 });
  assert.deepStrictEqual(pack.keywords, ['抱枕', '腰靠']);
});

console.log(`\n${pass} 项通过`);
