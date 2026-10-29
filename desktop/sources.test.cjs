'use strict';

/**
 * 货源渠道红线（docs/37 G0-3）
 *
 * 一件代发：货源只能是供货渠道（1688 / 天猫供销 / 抖音供销 / 直供）
 * 自备货：可以拿零售平台当进货来源，但必须走 mode: stock
 *
 * 核心防的是：拿零售价当一件代发的进货价 → 算出假利润。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-sources-'));
process.env.WFQ_DATA_DIR = tmp;

const sources = require('./sources.cjs');

// ── 一件代发：零售平台必须被拒绝（不写 mode 也拒绝，逼调用方说清） ──
for (const platform of ['taobao', 'jd', 'pdd', 'douyin', 'gwdang', 'manmanbuy']) {
  const r = sources.mark({ platform, itemId: '1', title: 'x' });
  assert.strictEqual(r.ok, false, `${platform} 不应该能当一件代发货源`);
  assert.strictEqual(r.code, 'need-explicit-mode');
  assert.ok(/自备货/.test(r.reason), '原因里要指出零售平台只能用于自备货');
}
console.log('ok - 零售平台不写 mode 时全部拒绝');

// 就算写了 mode，dropship + retail 也是红线
const wrong = sources.mark({ platform: 'jd', itemId: '77' }, '', { mode: 'dropship' });
assert.strictEqual(wrong.ok, false);
assert.strictEqual(wrong.code, 'retail-cannot-dropship');
assert.ok(/自备货/.test(wrong.reason));
console.log('ok - 零售 + 一件代发直接拒绝（红线）');

// ── 自备货：零售平台可以标，但记成 retail + stock ──
const stock = sources.mark({ platform: 'taobao', itemId: '1086', title: '零售款' }, '', { mode: 'stock' });
assert.strictEqual(stock.ok, true);
assert.strictEqual(stock.store['taobao:1086'].channel, 'retail');
assert.strictEqual(stock.store['taobao:1086'].mode, 'stock');
console.log('ok - 自备货可以把零售商品当进货来源');

// ── 1688 / 供销 / 直供可以走一件代发 ──
assert.strictEqual(sources.mark({ platform: '1688', itemId: '6600001', title: '折叠桌' }).ok, true);
assert.strictEqual(sources.mark({ platform: 'tmall', itemId: 'gx1', title: '天猫供销' }, '', { channel: 'tmall-gongxiao' }).ok, true);
assert.strictEqual(sources.mark({ platform: 'custom', itemId: 'd1', title: '厂家直供' }, '', { channel: 'direct' }).ok, true);
console.log('ok - 供货渠道都能标一件代发货源');

// ── 按经营方式筛：一件代发里看不到那条零售货源，但要给出原因 ──
const forDropship = sources.listForMode('dropship');
assert.strictEqual(forDropship.usable.length, 3, '1688 / 天猫供销 / 直供 三3条可用');
assert.strictEqual(forDropship.excluded.length, 1, '那条零售货源要被排除');
assert.ok(/零售/.test(forDropship.excluded[0].reason), '排除原因要说清是零售平台');
const forStock = sources.listForMode('stock');
assert.strictEqual(forStock.usable.length, 4, '自备货四条都能用');
console.log('ok - 一件代发自动排除零售货源并说明原因');

// ── 老数据（没有 channel/mode）：1688 → 代发；其它 → 零售 + 自备货，且不删 ──
const storePath = path.join(tmp, 'sources.json');
fs.writeFileSync(storePath, JSON.stringify({
  '1688:6600001': { platform: '1688', itemId: '6600001', title: '老 1688 货源' },
  'taobao:999': { platform: 'taobao', itemId: '999', title: '老零售货源' },
}), 'utf8');
const legacy = sources.list();
assert.strictEqual(legacy.length, 2, '老条目要保留，不能删');
const byKey = Object.fromEntries(legacy.map((r) => [`${r.platform}:${r.itemId}`, r]));
assert.strictEqual(byKey['1688:6600001'].channel, '1688');
assert.strictEqual(byKey['1688:6600001'].mode, 'dropship');
assert.strictEqual(byKey['taobao:999'].channel, 'retail');
assert.strictEqual(byKey['taobao:999'].mode, 'stock');
const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8'));
assert.strictEqual(persisted['taobao:999'].mode, 'stock', '归一结果要落盘，别每次重算');
console.log('ok - 老货源自动补 channel/mode（1688→代发，其它→零售+自备货）');

// ── 未知渠道拒绝 ──
const bad = sources.mark({ platform: '1688', itemId: '2' }, '', { channel: 'pdd-mall' });
assert.strictEqual(bad.ok, false);
assert.strictEqual(bad.code, 'bad-channel');
console.log('ok - 未知渠道拒绝');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n货源渠道用例通过（6 项）');
