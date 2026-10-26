/** 纯 Node 自检：node cli_render.test.cjs */
const assert = require('assert');
const r = require('./cli_render.cjs');

// 中文宽度
assert.strictEqual(r.textWidth('保温杯'), 6);
assert.strictEqual(r.textWidth('abc'), 3);
assert.strictEqual(r.textWidth('保温杯abc'), 9);
assert.strictEqual(r.textWidth(''), 0);

// 补齐（按显示宽度，不是字符数）
assert.strictEqual(r.pad('保温杯', 10), '保温杯    ');
assert.strictEqual(r.pad('abc', 10), 'abc       ');
assert.strictEqual(r.pad('保温杯', 8, 'right'), '  保温杯'); // 6 宽 + 2 空格
assert.strictEqual(r.textWidth(r.pad('保温杯', 10)), 10);

// 截断不超宽
const cut = r.truncate('保温杯男士高档泡茶杯不锈钢便携商务水杯茶水分离车载大容量', 12);
assert.ok(r.textWidth(cut) <= 12, '截断后宽度 ' + r.textWidth(cut));

// 价格单元格
const item = (over) => Object.assign({
  price: { value: 46.8, high: null, list: null, kind: 'fixed' },
  priceKind: 'fixed', moq: null, shipping: null, sales: null, signals: [], tiers: [],
}, over);

assert.strictEqual(r.priceCell(item({})), '¥46.8');
assert.strictEqual(r.priceCell(item({ price: { value: 19.9, high: 29.9, kind: 'ranged' } })), '¥19.9~29.9');
assert.strictEqual(r.priceCell(item({ price: { value: null, kind: 'unknown' } })), '价格未知');
assert.strictEqual(r.moqCell(item({ moq: { minQty: 2, unit: '台' } })), '2台起');
assert.strictEqual(r.shippingCell(item({ shipping: { value: 3, included: false } })), '¥3');
assert.strictEqual(r.shippingCell(item({ shipping: { value: 0, included: true } })), '包邮');
assert.strictEqual(r.salesCell(item({ sales: { count: 74000 } })), '7.4万+');
assert.strictEqual(r.salesCell(item({ sales: { count: 2500 } })), '2500+');

// 阶梯价行
assert.strictEqual(
  r.tierLine(item({ tiers: [
    { minQty: 2, maxQty: 119, unit: '台', price: 5.6 },
    { minQty: 120, maxQty: 41999, unit: '台', price: 5.5 },
    { minQty: 42000, maxQty: null, unit: '台', price: 5.4 },
  ] })),
  '2~119台 ¥5.6  ·  120~41999台 ¥5.5  ·  ≥42000台 ¥5.4'
);

// 表格列对齐：每行显示宽度一致
const columns = [
  { key: 'a', title: '名称', maxWidth: 10 },
  { key: 'b', title: '价格', align: 'right', maxWidth: 8 },
];
const table = r.renderTable(columns, [
  { a: '保温杯', b: '¥10' },
  { a: 'abc', b: '¥5' },
], r.makePainter(false));
const lines = table.split('\n').slice(2);
const widths = lines.map((l) => r.textWidth(l));
assert.strictEqual(new Set(widths).size, 1, '表格每行宽度应一致：' + JSON.stringify(widths));

// 无颜色时不输出 ANSI
assert.ok(!table.includes('\u001b['), '无颜色模式不应含 ANSI');

// 三种格式都能产出
const payload = {
  keyword: '保温杯',
  platforms: ['1688'],
  durationMs: 9000,
  observedAt: new Date().toISOString(),
  results: [{
    platform: '1688', name: '1688 批发', ok: true, guard: 'passed',
    items: [{ id: '1' }],
    shaped: [item({ title: '测试商品', mall: '1688工厂', url: 'https://x/1' })],
  }],
  summary: {
    perPlatform: { '1688': { count: 1, priced: 1, min: 46.8, max: 46.8, median: 46.8, ok: true, name: '1688 批发' } },
    sourceMedian: 46.8, retailMedian: null, multiple: null,
    pricedCount: 1, totalCount: 1,
  },
};
for (const format of ['text', 'table', 'md', 'json']) {
  const out = r.render(payload, { format, color: false });
  assert.ok(out && out.length > 0, format + ' 应有输出');
}
assert.ok(r.render(payload, { format: 'json' }).includes('"keyword": "保温杯"'));
assert.ok(r.render(payload, { format: 'md', color: false }).includes('| # | 价格 |'));

console.log('cli_render 自检全部通过');
