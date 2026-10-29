/** 纯 Node 自检：node settings.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-settings-'));
const settings = require('./settings.cjs');

// 1) 缺文件时用默认值，且默认关闭（计划 §0：默认人工触发）
const d = settings.read(tmp);
assert.strictEqual(d.dailyRefresh.enabled, false);
assert.strictEqual(d.dailyRefresh.windowStart, '08:00');
assert.strictEqual(d.schemaVersion, 1);

// 2) 写读往返 + 局部合并（只改 enabled 不清掉其它字段）
settings.write({ dailyRefresh: { enabled: true } }, tmp);
const after = settings.read(tmp);
assert.strictEqual(after.dailyRefresh.enabled, true);
assert.strictEqual(after.dailyRefresh.windowEnd, '23:00', '未传的字段要保留默认');

// 3) 坏文件不炸
fs.writeFileSync(settings.file(tmp), '{not json', 'utf8');
assert.strictEqual(settings.read(tmp).dailyRefresh.enabled, false);

// 4) shouldRun 的四种拒绝理由
const on = { dailyRefresh: { enabled: true, windowStart: '08:00', windowEnd: '23:00', lastRunAt: null } };
const at = (h, m = 0) => new Date(2026, 9, 28, h, m, 0);

assert.deepStrictEqual(settings.shouldRun(at(10), on, { watchCount: 5 }).run, true);
assert.strictEqual(settings.shouldRun(at(10), { dailyRefresh: { ...on.dailyRefresh, enabled: false } }, { watchCount: 5 }).reason, 'disabled');
assert.strictEqual(settings.shouldRun(at(3), on, { watchCount: 5 }).reason, 'outside-window');
assert.strictEqual(settings.shouldRun(at(10), on, { watchCount: 0 }).reason, 'no-watch-items');
assert.strictEqual(settings.shouldRun(at(10), on, { watchCount: 5, busy: true }).reason, 'busy');

// 5) 今天刷过就不再刷；昨天刷过可以刷
const ranToday = { dailyRefresh: { ...on.dailyRefresh, lastRunAt: new Date(2026, 9, 28, 9, 0).toISOString() } };
assert.strictEqual(settings.shouldRun(at(15), ranToday, { watchCount: 5 }).reason, 'already-ran-today');
const ranYesterday = { dailyRefresh: { ...on.dailyRefresh, lastRunAt: new Date(2026, 9, 27, 9, 0).toISOString() } };
assert.strictEqual(settings.shouldRun(at(15), ranYesterday, { watchCount: 5 }).run, true);

// 6) 跨零点时间窗（22:00–02:00）
const overnight = { dailyRefresh: { enabled: true, windowStart: '22:00', windowEnd: '02:00', lastRunAt: null } };
assert.strictEqual(settings.shouldRun(at(23), overnight, { watchCount: 3 }).run, true);
assert.strictEqual(settings.shouldRun(at(1), overnight, { watchCount: 3 }).run, true);
assert.strictEqual(settings.shouldRun(at(12), overnight, { watchCount: 3 }).run, false);

// 7) hhmm 解析
assert.strictEqual(settings.hhmm('08:30', 0), 510);
assert.strictEqual(settings.hhmm('乱写', 999), 999);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('设置与每日刷新判定用例通过（7 项）');

// ── 定时刷新（任务形式）──
{
  const at = (h, m = 0) => new Date(2026, 9, 28, h, m, 0);
  const base = { watchSchedule: { enabled: true, times: ['09:00', '21:00'], lastRuns: {} } };

  // 没到点
  if (settings.shouldRunSchedule(at(8, 30), base, { watchCount: 3 }).run) throw new Error('8:30 不该跑');
  // 到点且没跑过
  const due = settings.shouldRunSchedule(at(9, 5), base, { watchCount: 3 });
  if (!due.run || due.slot !== '09:00') throw new Error('9:05 应该跑');
  // 跑过之后同一天不再跑
  const ran = { watchSchedule: { ...base.watchSchedule, lastRuns: { '2026-10-28|09:00': new Date().toISOString() } } };
  if (settings.shouldRunSchedule(at(9, 30), ran, { watchCount: 3 }).run) throw new Error('今天 09:00 已跑过');
  // 21 点还没跑 → 应该跑
  if (!settings.shouldRunSchedule(at(21, 1), ran, { watchCount: 3 }).run) throw new Error('21:01 应该跑');
  // 开关关 / 忙 / 无关注
  if (settings.shouldRunSchedule(at(9, 5), { watchSchedule: { ...base.watchSchedule, enabled: false } }, { watchCount: 3 }).run) throw new Error('关闭不该跑');
  if (settings.shouldRunSchedule(at(9, 5), base, { watchCount: 3, busy: true }).run) throw new Error('忙的时候不该跑');
  if (settings.shouldRunSchedule(at(9, 5), base, { watchCount: 0 }).reason !== 'no-watch-items') throw new Error('无关注应给出原因');
  // 下次时间点
  const nextAt = settings.nextScheduleAt(at(10, 0), base);
  if (!nextAt || new Date(nextAt).getHours() !== 21) throw new Error('10:00 时下次应是 21:00');
  console.log('ok - 定时刷新判定（到点/已跑/关闭/忙/无关注/下次时间）');
}

// ── 测算默认收货地（docs/37 G1-4）──
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-settings-cost-'));
  assert.strictEqual(settings.read(dir2).cost.defaultProvince, '广东', '默认广东');
  settings.write({ cost: { defaultProvince: '新疆' } }, dir2);
  assert.strictEqual(settings.read(dir2).cost.defaultProvince, '新疆', '改了要记住');
  fs.rmSync(dir2, { recursive: true, force: true });
  console.log('ok - 测算默认收货地可读可改（默认广东）');
}
