/** 纯 Node 自检：node matches.test.cjs（临时数据目录，不碰真实核对库） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-match-'));
process.env.WFQ_DATA_DIR = tmp;

const matches = require('./matches.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

const pair = (over = {}) => ({
  sourcePlatform: '1688',
  sourceItemId: 'S1',
  targetPlatform: 'gwdang',
  targetItemId: 'T1',
  status: 'confirmed',
  title: '货源标题',
  targetTitle: '零售标题',
  ...over,
});

ok('写入一条确认，按 source 能查到', () => {
  matches.setPairs([pair()]);
  const links = matches.linksForSource('1688', 'S1');
  assert.ok(links.confirmed.has('gwdang:T1'));
});

ok('按 target 反查：给零售商品能找出货源（找货源走这条）', () => {
  const links = matches.linksForTarget('gwdang', 'T1');
  assert.ok(links.confirmed.has('1688:S1'), JSON.stringify([...links.confirmed]));
});

ok('打回的记录进 rejected，不混进 confirmed', () => {
  matches.setPairs([pair({ status: 'rejected', sourceItemId: 'S2' })]);
  const links = matches.linksForTarget('gwdang', 'T1');
  assert.ok(links.rejected.has('1688:S2'));
  assert.ok(!links.confirmed.has('1688:S2'));
});

ok('平台不匹配就不返回（同 id 不同平台不算同一对）', () => {
  const links = matches.linksForTarget('manmanbuy', 'T1');
  assert.strictEqual(links.confirmed.size, 0);
  assert.strictEqual(links.rejected.size, 0);
});

ok('缺 itemId 的脏数据被跳过，不写坏库', () => {
  const r = matches.setPairs([{ sourcePlatform: '1688', sourceItemId: '', targetPlatform: 'gwdang', targetItemId: 'T9' }]);
  assert.strictEqual(r.saved, 0);
  assert.strictEqual(r.skipped, 1);
});

console.log(`\n${pass} 项通过`);
fs.rmSync(tmp, { recursive: true, force: true });
