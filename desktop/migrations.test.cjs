/** 纯 Node 自检：node migrations.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-mig-'));
const m = require('./migrations.cjs');
const history = require('./price_history.cjs');
const opts = { dataDir: tmp };

// 造两份 v1 快照（原始形态，只有 price_text）
fs.mkdirSync(path.join(tmp, 'searches'), { recursive: true });
const snaps = [
  {
    id: '20261026-100000-保温杯',
    keyword: '保温杯',
    observedAt: '2026-10-26T10:00:00.000Z',
    results: [
      { platform: '1688', ok: true, items: [{ id: 'A', title: '杯A', price_text: '¥18.60' }, { id: 'B', title: '杯B', price_text: '新人价 9.9' }] },
      { platform: 'gwdang', ok: true, items: [{ id: 'C', title: '杯C', price_text: '¥26.90', list_price_text: '¥39.00' }] },
    ],
  },
  {
    id: '20261027-100000-保温杯',
    keyword: '保温杯',
    observedAt: '2026-10-27T10:00:00.000Z',
    results: [{ platform: '1688', ok: true, items: [{ id: 'A', title: '杯A', price_text: '¥17.90' }] }],
  },
];
for (const s of snaps) fs.writeFileSync(path.join(tmp, 'searches', s.id + '.json'), JSON.stringify(s, null, 2), 'utf8');

// 1) 旧数据目录 = 版本 1，需要迁移
assert.strictEqual(m.currentVersion(tmp), 1);
assert.strictEqual(m.needsMigration(tmp), true);

// 2) dryRun 只出计划，不写任何东西
const dry = m.migrate({ dataDir: tmp, dryRun: true });
assert.strictEqual(dry.migrated, false);
assert.strictEqual(dry.plan.to, 2);
assert.strictEqual(fs.existsSync(path.join(tmp, 'schema.json')), false, 'dryRun 不能写 schema.json');
assert.strictEqual(fs.existsSync(path.join(tmp, 'price-history')), false, 'dryRun 不能回灌');

// 3) 真迁移：先备份，再回灌，再写版本号
const r = m.migrate({ dataDir: tmp });
assert.strictEqual(r.migrated, true);
assert.strictEqual(r.from, 1);
assert.strictEqual(r.to, 2);
assert.ok(r.backup && fs.existsSync(r.backup.dest), '必须留下备份');
assert.ok(fs.existsSync(path.join(r.backup.dest, 'searches')), '备份里要包含 searches');
assert.strictEqual(r.points, 4, '4 个商品各一个采样点');

const ver = JSON.parse(fs.readFileSync(path.join(tmp, 'schema.json'), 'utf8'));
assert.strictEqual(ver.version, 2);
assert.strictEqual(ver.from, 1);
assert.ok(ver.migratedAt);

// 4) 回灌出的口径正确：B 是新人价 → 可比价为空
const a = history.series('1688', 'A', opts);
const b = history.series('1688', 'B', opts);
assert.strictEqual(a.length, 2);
assert.strictEqual(a[0].comparablePrice, 18.6);
assert.strictEqual(a[1].comparablePrice, 17.9);
assert.strictEqual(b[0].comparablePrice, null, '新人价不能进可比价');
assert.strictEqual(b[0].finalPrice, 9.9);
const c = history.series('gwdang', 'C', opts);
assert.strictEqual(c[0].listPrice, 39, '划线价要一起存下来');

// 5) 已迁移过的目录不再迁移
assert.strictEqual(m.needsMigration(tmp), false);
const again = m.migrate({ dataDir: tmp });
assert.strictEqual(again.migrated, false);
assert.strictEqual(again.reason, 'already-current');

// 6) 幂等：删掉 schema.json 再迁移，不产生重复采样点
fs.unlinkSync(path.join(tmp, 'schema.json'));
assert.strictEqual(m.currentVersion(tmp), 1);
const twice = m.migrate({ dataDir: tmp });
assert.strictEqual(twice.migrated, true);
assert.strictEqual(twice.points, 0, '第二次回灌不应写入新点');
assert.strictEqual(twice.duplicates, 4);
assert.strictEqual(history.series('1688', 'A', opts).length, 2, 'A 仍然是 2 个点');

// 7) 全新空目录不触发迁移
const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-mig-empty-'));
assert.strictEqual(m.currentVersion(empty), 2);
assert.strictEqual(m.needsMigration(empty), false);
fs.rmSync(empty, { recursive: true, force: true });

// 8) 坏快照不阻塞：跳过坏文件，继续回灌
fs.writeFileSync(path.join(tmp, 'searches', 'broken.json'), '{not json', 'utf8');
fs.unlinkSync(path.join(tmp, 'schema.json'));
const withBroken = m.migrate({ dataDir: tmp });
assert.strictEqual(withBroken.migrated, true);
assert.ok(withBroken.skippedFiles >= 1, '坏文件要被计数并跳过');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('迁移与回灌用例通过（8 项）');
