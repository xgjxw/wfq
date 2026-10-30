/** 纯 Node 自检：node quota.test.cjs（临时数据目录，不碰真实配额记录） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-quota-'));
process.env.WFQ_DATA_DIR = tmp;

const quota = require('./quota.cjs');
const STORE = path.join(tmp, 'quota.json');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

/** 造一段历史：used 条记录，每条往前推 step 分钟 */
function seed(used, { stepMinutes = 1, offsetMinutes = 0, block = false } = {}) {
  const now = Date.now();
  const store = {
    '1688:search': Array.from({ length: used }, (_, i) => now - (offsetMinutes + i * stepMinutes) * 60000),
  };
  if (block) store['__block:1688'] = now;
  fs.writeFileSync(STORE, JSON.stringify(store), 'utf8');
}

ok('没记录时还剩全部', () => {
  seed(0);
  const s = quota.snapshot()['1688'].search;
  assert.strictEqual(s.used, 0);
  assert.strictEqual(s.remaining, s.limit);
  assert.strictEqual(s.degraded, false);
});

ok('正常情况：snapshot 与 check 的上限一致', () => {
  seed(3);
  const c = quota.check('1688', 'search');
  const s = quota.snapshot()['1688'].search;
  assert.strictEqual(c.limit, s.limit);
  assert.strictEqual(c.used, s.used);
  assert.strictEqual(s.remaining, s.limit - s.used);
  assert.strictEqual(c.allowed, true);
});

ok('挨过验证后的惩罚期：上限打 4 折，两边必须一致（这条以前是错的）', () => {
  seed(7, { block: true });
  const c = quota.check('1688', 'search');
  const s = quota.snapshot()['1688'].search;
  assert.strictEqual(c.degraded, true);
  assert.strictEqual(c.baseLimit, 15);
  assert.strictEqual(c.limit, 6, '15 × 0.4 取整');
  assert.strictEqual(s.limit, 6, 'snapshot 不能再用 15');
  assert.strictEqual(s.remaining, 0);
  assert.strictEqual(c.allowed, false);
  assert.ok(s.resetInSeconds > 0, '被卡住时必须给恢复时间，不能是 0');
  assert.strictEqual(s.resetInSeconds, c.resetInSeconds);
});

ok('惩罚期但还没到上限：界面显示的剩余要和实际可用一致', () => {
  seed(4, { block: true });
  const c = quota.check('1688', 'search');
  const s = quota.snapshot()['1688'].search;
  assert.strictEqual(c.limit, 6);
  assert.strictEqual(s.limit, 6);
  assert.strictEqual(s.remaining, 2);
  assert.strictEqual(c.allowed, true);
});

ok('惩罚到期后恢复真实上限', () => {
  const now = Date.now();
  fs.writeFileSync(
    STORE,
    JSON.stringify({ '1688:search': [now - 60000], '__block:1688': now - 31 * 60000 }),
    'utf8'
  );
  const c = quota.check('1688', 'search');
  const s = quota.snapshot()['1688'].search;
  assert.strictEqual(c.degraded, false);
  assert.strictEqual(c.limit, 15);
  assert.strictEqual(s.limit, 15);
  assert.strictEqual(s.remaining, 14);
});

ok('超过 1 小时的记录会被清掉', () => {
  seed(3, { stepMinutes: 1, offsetMinutes: 61 });
  const s = quota.snapshot()['1688'].search;
  assert.strictEqual(s.used, 0);
  assert.strictEqual(s.remaining, 15);
});

ok('consume 记一次，check 立刻反映', () => {
  seed(0);
  const before = quota.check('1688', 'search').used;
  const after = quota.consume('1688', 'search');
  assert.strictEqual(after.used, before + 1);
  assert.strictEqual(quota.snapshot()['1688'].search.used, before + 1);
});

ok('不同平台互不影响', () => {
  seed(15);
  assert.strictEqual(quota.check('1688', 'search').allowed, false);
  assert.strictEqual(quota.check('manmanbuy', 'search').allowed, true);
});

ok('搜索与详情分开计数', () => {
  seed(15);
  assert.strictEqual(quota.check('1688', 'search').allowed, false);
  const d = quota.check('1688', 'detail');
  assert.strictEqual(d.used, 0);
  assert.strictEqual(d.limit, 10);
});

ok('后台任务只能吃 40%：15 次的上限对后台是 6', () => {
  seed(0);
  const bg = quota.check('1688', 'search', { role: 'background' });
  const me = quota.check('1688', 'search', { role: 'interactive' });
  assert.strictEqual(bg.limit, 6, 'floor(15 × 0.4)');
  assert.strictEqual(me.limit, 15);
  assert.strictEqual(bg.role, 'background');
});

ok('后台吃掉 6 次后自己停下，但用户还能用剩下的 9 次', () => {
  seed(6);
  assert.strictEqual(quota.check('1688', 'search', { role: 'background' }).allowed, false, '后台额度用完');
  assert.strictEqual(quota.check('1688', 'search', { role: 'interactive' }).allowed, true, '用户还能发');
});

ok('后台份额与惩罚系数取更严的那个', () => {
  seed(0, { block: true });
  const bg = quota.check('1688', 'search', { role: 'background' });
  assert.strictEqual(bg.limit, 6);
  assert.strictEqual(bg.degraded, true);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} 项通过`);
