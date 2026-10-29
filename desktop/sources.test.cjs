'use strict';

/**
 * 货源红线（docs/36 §2、docs/37 G0-3）
 *
 * 货源只能来自 1688。淘宝/京东/拼多多是零售渠道，把它们标成货源
 * 等于拿零售价当进价 —— 会算出假利润，这是产品最不能犯的错。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-sources-'));
process.env.WFQ_DATA_DIR = tmp;

const sources = require('./sources.cjs');

// 非 1688 一律拒绝，并给出人话原因
for (const platform of ['taobao', 'jd', 'pdd', 'douyin', 'gwdang', 'manmanbuy']) {
  const r = sources.mark({ platform, itemId: '1', title: 'x' });
  assert.strictEqual(r.ok, false, `${platform} 不应该能标成货源`);
  assert.strictEqual(r.code, 'platform-not-source');
  assert.ok(/1688/.test(r.reason), '原因里要写清楚货源只能来自 1688');
}
console.log('ok - 非 1688 平台全部拒绝');

// 1688 正常标记，并且能读回来
const ok = sources.mark({ platform: '1688', itemId: '6600001', title: '折叠桌', url: 'https://detail.1688.com/offer/6600001.html' });
assert.strictEqual(ok.ok, true);
assert.strictEqual(sources.has('1688', '6600001'), true);
assert.strictEqual(sources.list().length, 1);
console.log('ok - 1688 可以标货源');

// 老数据里遗留的非 1688 条目：读取时跳过，并落盘清理
const storePath = path.join(tmp, 'sources.json');
fs.writeFileSync(storePath, JSON.stringify({
  '1688:6600001': { platform: '1688', itemId: '6600001', title: '折叠桌' },
  'taobao:1086': { platform: 'taobao', itemId: '1086', title: '零售价' },
}), 'utf8');
const rows = sources.list();
assert.strictEqual(rows.length, 1, '非 1688 的历史条目应被过滤');
assert.strictEqual(rows[0].platform, '1688');
const after = JSON.parse(fs.readFileSync(storePath, 'utf8'));
assert.strictEqual(Object.keys(after).length, 1, '文件里也要清掉，避免每次读都刷警告');
console.log('ok - 历史非 1688 货源被过滤并清理');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('\n货源红线用例通过（3 项）');
