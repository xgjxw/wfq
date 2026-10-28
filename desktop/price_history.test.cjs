/** 纯 Node 自检：node price_history.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-hist-'));
const h = require('./price_history.cjs');
const opts = { dataDir: tmp };

// 1) 空历史
assert.deepStrictEqual(h.series('1688', 'A', opts), []);
const s0 = h.seriesStats('1688', 'A', opts);
assert.strictEqual(s0.days, 0);

// 2) 追加采样点，文件落在 price-history/<platform>/<itemId>.ndjson
const r1 = h.appendPoint({ platform: '1688', itemId: 'A', observedAt: '2026-10-26T10:00:00Z', source: 'search', snapshotId: 's1', priceBasis: 'plain', comparablePrice: 18.6, listPrice: 29.9, priceRaw: '¥18.60' }, opts);
assert.strictEqual(r1.written, true);
assert.ok(r1.file.endsWith(path.join('price-history', '1688', 'A.ndjson')));

// 3) 幂等：同一条快照重复导入不产生第二个点
const dup = h.appendPoint({ platform: '1688', itemId: 'A', observedAt: '2026-10-26T10:00:00Z', source: 'search', snapshotId: 's1', comparablePrice: 18.6 }, opts);
assert.strictEqual(dup.written, false);
assert.strictEqual(dup.skipped, 'duplicate');
assert.strictEqual(h.series('1688', 'A', opts).length, 1);

// 4) 不同来源/快照 = 新点
h.appendPoint({ platform: '1688', itemId: 'A', observedAt: '2026-10-27T10:00:00Z', source: 'watch-refresh', snapshotId: 's2', priceBasis: 'plain', comparablePrice: 17.9 }, opts);
assert.strictEqual(h.series('1688', 'A', opts).length, 2);

// 5) 条件价：comparablePrice 为空，finalPrice 有值
h.appendPoint({ platform: '1688', itemId: 'A', observedAt: '2026-10-27T18:00:00Z', source: 'watch-refresh', snapshotId: 's3', priceBasis: 'conditional', comparablePrice: 9.9, finalPrice: 9.9, conditions: ['新人价'] }, opts);
const s3 = h.series('1688', 'A', opts)[2];
assert.strictEqual(s3.finalPrice, 9.9);
assert.strictEqual(s3.comparablePrice, null, '条件价的 comparablePrice 必须清空（调用方传错也要拦）');
assert.deepStrictEqual(s3.conditions, ['新人价']);

// 6) 本次没出现在结果里：价格全空，绝不沿用上次
h.appendPoint({ platform: '1688', itemId: 'A', observedAt: '2026-10-28T10:00:00Z', source: 'watch-refresh', snapshotId: 's4', inResults: false, comparablePrice: 17.9, finalPrice: 9.9, priceRaw: '¥17.90' }, opts);
const s4 = h.series('1688', 'A', opts)[3];
assert.strictEqual(s4.inResults, false);
assert.strictEqual(s4.comparablePrice, null);
assert.strictEqual(s4.finalPrice, null);
assert.strictEqual(s4.listPrice, null);

// 7) 统计只算可比价，天数按自然日去重
const st = h.seriesStats('1688', 'A', opts);
assert.strictEqual(st.points, 4);
assert.strictEqual(st.days, 3);
assert.strictEqual(st.comparablePoints, 2);
assert.strictEqual(st.min, 17.9);
assert.strictEqual(st.max, 18.6);

// 8) 序列按时间升序
const times = h.series('1688', 'A', opts).map((p) => p.observedAt);
assert.deepStrictEqual(times, [...times].sort());

// 9) 坏行不影响读取
fs.appendFileSync(h.fileFor('1688', 'A', tmp), 'not-json\n', 'utf8');
assert.strictEqual(h.series('1688', 'A', opts).length, 4);

// 10) listKeys 能列出已有的历史文件
const keys = h.listKeys(opts);
assert.strictEqual(keys.length, 1);
assert.deepStrictEqual(keys[0], { platform: '1688', itemId: 'A' });

// 11) 商品 id 里有特殊字符也不越界
const odd = h.appendPoint({ platform: 'taobao', itemId: 'a/b:c?d', observedAt: '2026-10-28T10:00:00Z', snapshotId: 'x', comparablePrice: 1 }, opts);
assert.ok(odd.file.includes('price-history'));
assert.ok(!odd.file.includes('b:c'), '文件名里的非法字符要被替换');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('价格历史用例通过（11 项）');
