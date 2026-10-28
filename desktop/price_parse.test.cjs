/** 纯 Node 自检：node price_parse.test.cjs */
const assert = require('assert');
const p = require('./price_parse.cjs');

const cases = [
  // 1688 阶梯价（价格在前、数量区间在后）
  ['¥5.60\n2~119台\n¥5.50\n120~41999台\n¥5.40\n≥42000台', {}, (r) => {
    assert.strictEqual(r.price.kind, 'tiered');
    assert.strictEqual(r.price.value, 5.6);
    assert.strictEqual(r.tiers.length, 3);
    assert.deepStrictEqual(r.tiers.map(t => [t.minQty, t.maxQty, t.price]), [[2,119,5.6],[120,41999,5.5],[42000,null,5.4]]);
    assert.deepStrictEqual(r.moq, { minQty: 2, unit: '台' });
    assert.strictEqual(r.sales, null, '阶梯数量不能被当成销量');
  }],
  // 1688 普通价 + 运费 + 销量
  ['¥10.8\n运费3元\n全网7.4万+件', {}, (r) => {
    assert.strictEqual(r.price.kind, 'fixed');
    assert.strictEqual(r.price.value, 10.8);
    assert.deepStrictEqual(r.shipping, { value: 3, included: false });
    assert.strictEqual(r.sales.count, 74000);
  }],
  // 起批量
  ['¥15.00≥2个', {}, (r) => {
    assert.strictEqual(r.price.value, 15);
    assert.deepStrictEqual(r.moq, { minQty: 2, unit: '个' });
  }],
  // 购物党：现价 + 划线原价 + 标签
  ['¥46.80', { rawListPrice: '¥129.00', signals: ['30天低价'] }, (r) => {
    assert.strictEqual(r.price.value, 46.8);
    assert.strictEqual(r.price.list, 129);
    assert.deepStrictEqual(r.signals, ['30天低价']);
  }],
  // 带条件价
  ['56.46元+0.44元淘金币（需88VIP 95折）', {}, (r) => {
    assert.strictEqual(r.price.value, 56.46);
  }],
  // 慢慢买
  ['11元', { signals: ['30天低价'] }, (r) => {
    assert.strictEqual(r.price.value, 11);
  }],
  // 区间价
  ['¥19.90~29.90', {}, (r) => {
    assert.strictEqual(r.price.kind, 'ranged');
    assert.strictEqual(r.price.value, 19.9);
    assert.strictEqual(r.price.high, 29.9);
  }],
  // 包邮
  ['¥59.00 包邮', {}, (r) => {
    assert.deepStrictEqual(r.shipping, { value: 0, included: true });
  }],
  // 空值
  ['', {}, (r) => {
    assert.strictEqual(r.price.value, null);
    assert.strictEqual(r.price.kind, 'unknown');
  }],
];

let pass = 0;
for (const [text, extra, check] of cases) {
  const result = p.parseItemPrice(text, extra);
  try {
    check(result);
    pass += 1;
  } catch (err) {
    console.error('FAIL:', JSON.stringify(text));
    console.error('  result:', JSON.stringify(result));
    console.error('  ', err.message);
    process.exitCode = 1;
  }
}

// 中位数
assert.strictEqual(p.median([1, 3, 2]), 2);
assert.strictEqual(p.median([1, 2, 3, 4]), 2.5);
assert.strictEqual(p.median([]), null);

console.log(`${pass}/${cases.length} 用例通过`);

// 智能归一化：拆散的小数要粘回，价格与数量之间的分行要保留
const flat = p.flatten('¥\n10\n.8\n运费3元\n全网7.4万+件');
assert.strictEqual(flat, '¥ 10.8 运费3元 全网7.4万+件');
const r2 = p.parseItemPrice('¥\n10\n.8\n运费3元\n全网7.4万+件');
assert.strictEqual(r2.price.value, 10.8, '拆散的小数必须还原');
assert.deepStrictEqual(r2.shipping, { value: 3, included: false });

const r3 = p.parseItemPrice('¥5.60\n2~119台\n¥5.50\n120~41999台\n¥5.40\n≥42000台');
assert.deepStrictEqual(
  r3.tiers.map((t) => [t.minQty, t.maxQty, t.price]),
  [[2, 119, 5.6], [120, 41999, 5.5], [42000, null, 5.4]],
  '阶梯数量不能与价格粘连'
);
console.log('归一化用例通过');

// 历史新低识别
const lows = [
  ['30天低价', true, 'dayLow', 30],
  ['60天低价', true, 'dayLow', 60],
  ['180天新低', true, 'newLow', 180],
  ['历史最低价', true, 'historyLow', null],
  ['再降价：伯希和 冲锋衣', true, 'priceCut', null],
  ['低于60天均价', true, 'belowAvg', 60],
  ['普通保温杯', false, null, null],
];
for (const [text, isLow, kind, days] of lows) {
  const r = p.extractHistoricalLow(text);
  assert.strictEqual(r.isLow, isLow, text + ' isLow');
  assert.strictEqual(r.kind, kind, text + ' kind');
  assert.strictEqual(r.days, days, text + ' days');
}

// 从价格标签一路传到解析结果
const withLow = p.parseItemPrice('¥46.80', { signals: ['30天低价'] });
assert.strictEqual(withLow.historicalLow.isLow, true);
assert.strictEqual(withLow.historicalLow.days, 30);
console.log('历史新低用例通过');

// ── V2 价格口径：可比价 / 到手价 / 区间价 / 未知（计划 2.3、3.1）──
const basisCases = [
  // [price_text, extra, 期望 priceBasis, 期望 comparablePrice, 期望 finalPrice, 期望 conditions]
  ['¥18.60', {}, 'plain', 18.6, null, []],
  ['¥10.8\n运费3元\n全网7.4万+件', {}, 'plain', 10.8, null, []],
  ['新人价 9.9元', {}, 'conditional', null, 9.9, ['新人价']],
  ['¥9.9 新人专享', {}, 'conditional', null, 9.9, ['新人专享']],
  ['¥56.46', { signals: ['限时价'] }, 'conditional', null, 56.46, ['限时价']],
  ['券后价 ¥8.90', {}, 'conditional', null, 8.9, ['券后价']],
  ['到手价 12.5元', {}, 'conditional', null, 12.5, ['到手价']],
  ['满减后 15.9', {}, 'conditional', null, 15.9, ['满减']],
  ['会员价 20.00', {}, 'conditional', null, 20, ['会员价']],
  ['预售定金 10 元', {}, 'conditional', null, 10, ['预售', '定金']],
  ['¥19.90~29.90', {}, 'range', null, null, []],
  ['面议', {}, 'unknown', null, null, []],
  ['￥', {}, 'unknown', null, null, []],
  // 1688 阶梯价：第一档是对外报价，算可比价
  ['¥5.60\n2~119台\n¥5.50\n120~41999台\n¥5.40\n≥42000台', {}, 'plain', 5.6, null, []],
];

for (const [text, extra, basis, comparable, final, conditions] of basisCases) {
  const r = p.parseItemPrice(text, extra);
  assert.strictEqual(r.priceBasis, basis, `${text} priceBasis`);
  assert.strictEqual(r.comparablePrice, comparable, `${text} comparablePrice`);
  assert.strictEqual(r.finalPrice, final, `${text} finalPrice`);
  assert.deepStrictEqual(r.conditions, conditions, `${text} conditions`);
  // 硬约束：可比价与到手价不可能同时有值
  assert.ok(!(r.comparablePrice != null && r.finalPrice != null), `${text} 两种价不能并存`);
}

// 条件词长词优先，不要重复计数
const longFirst = p.parseItemPrice('限时秒杀 ¥9.90');
assert.deepStrictEqual(longFirst.conditions, ['限时秒杀'], '长词优先');

// 划价原文要带出来（迭代 1 之前根本没存）
const withList = p.parseItemPrice('¥46.80', { rawListPrice: '¥129.00' });
assert.strictEqual(withList.listPrice, 129);
assert.strictEqual(withList.listPriceRaw, '¥129.00');
assert.strictEqual(withList.priceBasis, 'plain');

// 划价 + 条件：条件成立，可比价为空
const listAndCond = p.parseItemPrice('¥46.80', { rawListPrice: '¥129.00', signals: ['限时价'] });
assert.strictEqual(listAndCond.priceBasis, 'conditional');
assert.strictEqual(listAndCond.comparablePrice, null);
assert.strictEqual(listAndCond.listPrice, 129);

console.log('价格口径用例通过');
