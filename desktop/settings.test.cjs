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
