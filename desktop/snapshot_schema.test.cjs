/** 纯 Node 自检：node snapshot_schema.test.cjs */
const assert = require('assert');
const s = require('./snapshot_schema.cjs');

let pass = 0;
function ok(name, fn) {
  fn();
  pass += 1;
  console.log('ok - ' + name);
}

// 1) 原始提取器形态（price_text），这是 93 份快照里 78 份的样子
ok('原始形态：条件价 → 可比价为空、到手价有值', () => {
  const item = {
    id: '819482590031',
    title: '保温杯 500ml',
    price_text: '新人价 9.9元',
    image_url: 'https://cbu01.alicdn.com/img/ibank/O1CN01abcdef.jpg',
  };
  const r = s.normalizeSnapshotItem(item, { platform: '1688' });
  assert.strictEqual(r.itemId, '819482590031');
  assert.strictEqual(r.platform, '1688');
  assert.strictEqual(r.priceBasis, 'conditional');
  assert.strictEqual(r.comparablePrice, null, '条件价不能有可比价');
  assert.strictEqual(r.finalPrice, 9.9);
  assert.deepStrictEqual(r.conditions, ['新人价']);
  assert.strictEqual(r.imageId, 'o1cn01abcdef', 'imageId 统一小写（阿里图床同图大小写不一致）');
  assert.strictEqual(r.price_text, '新人价 9.9元', '原字段必须保留');
});

// 2) 加工后形态（priceRaw），这是另外 15 份的样子
ok('加工形态：无附加条件 → 可比价=价格', () => {
  const item = {
    itemId: '826842758449',
    platform: '1688',
    price: { value: 18.6, high: null, kind: 'fixed', list: 29.9 },
    priceRaw: '¥18.60',
    listPriceRaw: '¥29.90',
    image: 'https://cbu01.alicdn.com/img/ibank/O1CN01xyz.jpg',
  };
  const r = s.normalizeSnapshotItem(item);
  assert.strictEqual(r.priceBasis, 'plain');
  assert.strictEqual(r.comparablePrice, 18.6);
  assert.strictEqual(r.finalPrice, null);
  assert.strictEqual(r.listPrice, 29.9);
  assert.strictEqual(r.listPriceRaw, '¥29.90');
});

// 3) 区间价：两类都不算（迭代 3 验收要求区间价永远不做最低价）
ok('区间价 → priceBasis=range，可比价为空', () => {
  const r = s.normalizeSnapshotItem({ id: '1', price_text: '¥19.90~29.90' });
  assert.strictEqual(r.priceBasis, 'range');
  assert.strictEqual(r.comparablePrice, null);
  assert.strictEqual(r.finalPrice, null);
});

// 4) 拿不到数字价
ok('面议 → unknown，不能填 0', () => {
  const r = s.normalizeSnapshotItem({ id: '2', price_text: '面议' });
  assert.strictEqual(r.priceBasis, 'unknown');
  assert.strictEqual(r.comparablePrice, null);
  assert.notStrictEqual(r.comparablePrice, 0);
});

// 5) 只有加工价、没有原文的条目也要能定性
ok('只有 price.value（无原文）→ 按 kind 推断', () => {
  const plain = s.normalizeSnapshotItem({ itemId: '3', price: { value: 12, kind: 'fixed' } });
  assert.strictEqual(plain.priceBasis, 'plain');
  assert.strictEqual(plain.comparablePrice, 12);

  const ranged = s.normalizeSnapshotItem({ itemId: '4', price: { value: 12, kind: 'ranged' } });
  assert.strictEqual(ranged.priceBasis, 'range');
  assert.strictEqual(ranged.comparablePrice, null);
});

// 6) 条件只看标签也能识别（price_signal 里写「限时价」）
ok('条件来自 price_signal', () => {
  const r = s.normalizeSnapshotItem({ id: '5', price_text: '¥56.46', price_signal: '限时价' });
  assert.strictEqual(r.priceBasis, 'conditional');
  assert.strictEqual(r.comparablePrice, null);
  assert.strictEqual(r.signalRaw, '限时价');
});

// 7) 整份快照：v1 → schemaVersion 2，且不丢其它字段
ok('整份快照归一化', () => {
  const payload = {
    id: '20261028-101530-保温杯',
    keyword: '保温杯',
    results: [
      { platform: '1688', ok: true, items: [{ id: 'a', price_text: '¥18.60' }, { id: 'b', price_text: '新人价 9.9' }] },
      { platform: 'jd', ok: false, items: [] },
    ],
  };
  const r = s.normalizeSnapshot(payload);
  assert.strictEqual(r.schemaVersion, 2);
  assert.strictEqual(r.source, 'search');
  assert.strictEqual(r.keyword, '保温杯');
  assert.strictEqual(r.results[0].items.length, 2);
  assert.strictEqual(r.results[0].items[0].platform, '1688', 'platform 要下沉到条目');
  assert.strictEqual(s.hasComparable(r.results[0].items[0]), true);
  assert.strictEqual(s.hasComparable(r.results[0].items[1]), false);
});

// 8) 空值/脏数据不抛错
ok('脏数据不抛错', () => {
  assert.strictEqual(s.normalizeSnapshotItem(null), null);
  assert.strictEqual(s.normalizeSnapshotItem({}).priceBasis, 'unknown');
  assert.deepStrictEqual(s.normalizeSnapshot({}).results, []);
});

console.log(`\n快照归一化用例通过（${pass} 项）`);
