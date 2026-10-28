/** 纯 Node 自检：node watchlist.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-watch-'));
const w = require('./watchlist.cjs');
const opts = { dataDir: tmp };

// 1) 初始为空
let l = w.list(opts);
assert.strictEqual(l.count, 0);
assert.strictEqual(l.overLimit, false);

// 2) 加关注
const a = w.add({ platform: '1688', itemId: '819482590031', title: '保温杯 500ml', keyword: '保温杯', url: 'https://x/1', image: 'https://img/1.jpg' }, opts);
assert.strictEqual(a.created, true);
assert.strictEqual(a.item.key, '1688:819482590031');
assert.ok(a.item.addedAt);
assert.strictEqual(a.item.groupId, null);

// 3) 重复加 = 更新，不产生第二条，且保留 addedAt
const firstAddedAt = a.item.addedAt;
const again = w.add({ platform: '1688', itemId: '819482590031', title: '保温杯 500ml（改名）' }, opts);
assert.strictEqual(again.created, false);
assert.strictEqual(again.count, 1);
assert.strictEqual(again.item.addedAt, firstAddedAt, 'addedAt 不能被覆盖');
assert.strictEqual(again.item.title, '保温杯 500ml（改名）');
assert.strictEqual(again.item.keyword, '保温杯', '没传的字段要保留原值');

// 4) has / findByKey
assert.strictEqual(w.has('1688', '819482590031', opts), true);
assert.strictEqual(w.has('1688', '999', opts), false);
assert.deepStrictEqual(w.parseKey('jd:100280425715'), { platform: 'jd', itemId: '100280425715' });

// 5) 按 (platform, keyword) 归并 —— 刷新请求次数的关键
w.add({ platform: '1688', itemId: 'A', title: 'A', keyword: '保温杯' }, opts);
w.add({ platform: '1688', itemId: 'B', title: 'B', keyword: '保温杯' }, opts);
w.add({ platform: '1688', itemId: 'C', title: 'C', keyword: '冲锋衣' }, opts);
w.add({ platform: 'jd', itemId: 'D', title: 'D', keyword: '保温杯' }, opts);
const groups = w.groupForRefresh(opts);
assert.strictEqual(groups.length, 3, '3 组：1688×保温杯、1688×冲锋衣、jd×保温杯');
const cup = groups.find((g) => g.platform === '1688' && g.keyword === '保温杯');
assert.deepStrictEqual(cup.itemIds.sort(), ['819482590031', 'A', 'B'].sort());

// 6) 缺 keyword 的关注项刷不了，要能报出来
w.add({ platform: 'taobao', itemId: 'E', title: 'E' }, opts);
const ready = w.refreshable(opts);
assert.strictEqual(ready.total, 6);
assert.strictEqual(ready.refreshable, 5);
assert.strictEqual(ready.missingKeyword, 1);

// 7) 更新 groupId / note
const upd = w.update('1688:A', { groupId: 'g-1', note: '主推' }, opts);
assert.strictEqual(upd.groupId, 'g-1');

// 8) 取消关注
const del = w.remove('1688:A', opts);
assert.strictEqual(del.removed, 1);
assert.strictEqual(w.has('1688', 'A', opts), false);

// 9) 文件是原子写出的合法 JSON
const raw = JSON.parse(fs.readFileSync(path.join(tmp, 'watchlist.json'), 'utf8'));
assert.strictEqual(raw.schemaVersion, 1);
assert.ok(Array.isArray(raw.items));

// 10) 超过 50 个给提醒（计划 §6）
for (let i = 0; i < 50; i++) w.add({ platform: '1688', itemId: 'bulk' + i, title: 'x', keyword: 'k' }, opts);
assert.strictEqual(w.list(opts).overLimit, true);
assert.strictEqual(w.list(opts).softLimit, 50);

// 11) 缺 platform / itemId 要报错
assert.throws(() => w.add({ platform: '', itemId: '1' }, opts));
assert.throws(() => w.add({ platform: '1688' }, opts));

fs.rmSync(tmp, { recursive: true, force: true });
console.log('关注清单用例通过（11 项）');
