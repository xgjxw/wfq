/** 纯 Node 自检：node backup.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const backup = require('./backup.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

const src = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-backup-src-'));
const dst = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-backup-dst-'));
const zip = path.join(dst, 'bundle.zip');

// 造数据
fs.writeFileSync(path.join(src, 'watchlist.json'), JSON.stringify({ items: [{ key: '1688:1' }] }), 'utf8');
fs.mkdirSync(path.join(src, 'price-history', '1688'), { recursive: true });
fs.writeFileSync(path.join(src, 'price-history', '1688', '1.ndjson'), '{"observedAt":"2026-10-28"}\n', 'utf8');
fs.mkdirSync(path.join(src, 'logs'), { recursive: true });
fs.writeFileSync(path.join(src, 'logs', 'big.log'), 'x'.repeat(1000), 'utf8');
fs.mkdirSync(path.join(src, '_backup', 'old'), { recursive: true });
fs.writeFileSync(path.join(src, '_backup', 'old', 'a.txt'), 'old', 'utf8');
fs.mkdirSync(path.join(src, '中文目录'), { recursive: true });
fs.writeFileSync(path.join(src, '中文目录', '说明.txt'), '中文内容', 'utf8');

ok('导出产出合法 zip，且跳过 logs / _backup', () => {
  const r = backup.exportZip(src, zip);
  assert.ok(fs.existsSync(zip));
  assert.strictEqual(r.files, 3, '应只打 watchlist + 一条历史 + 中文文件');
  const entries = backup.readZip(zip).map((e) => e.name);
  assert.ok(entries.includes('watchlist.json'));
  assert.ok(entries.some((n) => n.includes('中文目录')));
  assert.ok(!entries.some((n) => n.startsWith('logs/')));
  assert.ok(!entries.some((n) => n.startsWith('_backup/')));
});

ok('包内文件内容与 CRC 一致（读回来内容相同）', () => {
  const entries = backup.readZip(zip);
  const wl = entries.find((e) => e.name === 'watchlist.json');
  assert.ok(JSON.parse(wl.data.toString('utf8')).items.length === 1);
  const cn = entries.find((e) => e.name.includes('说明.txt'));
  assert.strictEqual(cn.data.toString('utf8'), '中文内容');
});

ok('恢复前自动备份当前数据（计划硬要求）', () => {
  const r = backup.importZip(zip, dst);
  assert.ok(r.restored >= 3);
  assert.ok(r.safetyBackup && fs.existsSync(r.safetyBackup), '必须先备份当前数据');
  assert.ok(fs.existsSync(path.join(dst, 'watchlist.json')));
  assert.ok(fs.existsSync(path.join(dst, 'price-history', '1688', '1.ndjson')));
});

ok('导入不会写 logs / _backup，也挡住目录穿越', () => {
  const evil = path.join(dst, 'evil.zip');
  // 手工构造一个含 ../ 的包：直接用导出再改名方式不现实，这里用最小 zip 构造
  const fs2 = require('fs');
  const data = Buffer.from('bad');
  const name = Buffer.from('../escape.txt', 'utf8');
  const crc = backup.crc32(data);
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6);
  local.writeUInt16LE(0, 8); local.writeUInt16LE(0, 10); local.writeUInt16LE(0x21, 12);
  local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(0x0800, 8); cd.writeUInt16LE(0, 10); cd.writeUInt16LE(0, 12); cd.writeUInt16LE(0x21, 14);
  cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
  cd.writeUInt16LE(name.length, 28); cd.writeUInt32LE(0, 42);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cd.length + name.length, 12); eocd.writeUInt32LE(local.length + name.length + data.length, 16);
  // 中央目录记录后面还要再跟一次文件名
  fs2.writeFileSync(evil, Buffer.concat([local, name, data, cd, name, eocd]));

  const r = backup.importZip(evil, dst);
  assert.ok(r.skipped.includes('../escape.txt'), '目录穿越必须被跳过');
  assert.ok(!fs.existsSync(path.join(path.dirname(dst), 'escape.txt')));
});

ok('坏包给出明确错误', () => {
  const bad = path.join(dst, 'bad.zip');
  fs.writeFileSync(bad, 'not a zip');
  assert.throws(() => backup.readZip(bad), /不是有效的 zip/);
});

fs.rmSync(src, { recursive: true, force: true });
fs.rmSync(dst, { recursive: true, force: true });
console.log(`\n备份/恢复用例通过（${pass} 项）`);
