/** 纯 Node 自检：node watch_refresh.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-refresh-'));
const watchlist = require('./watchlist.cjs');
const history = require('./price_history.cjs');
const refreshMod = require('./watch_refresh.cjs');

function mkItem(id, extra = {}) {
  return Object.assign(
    {
      itemId: id,
      platform: '1688',
      title: '商品' + id,
      url: 'https://x/' + id,
      price: { value: 18.6, kind: 'fixed' },
      priceRaw: '¥18.60',
      priceBasis: 'plain',
      comparablePrice: 18.6,
      finalPrice: null,
      listPrice: null,
      conditions: [],
    },
    extra
  );
}

// 关注 5 个商品，只跨 2 个关键词、1 个平台 → 只应发 2 次请求
watchlist.add({ platform: '1688', itemId: 'A', title: 'A', keyword: '保温杯' }, { dataDir: tmp });
watchlist.add({ platform: '1688', itemId: 'B', title: 'B', keyword: '保温杯' }, { dataDir: tmp });
watchlist.add({ platform: '1688', itemId: 'C', title: 'C', keyword: '保温杯' }, { dataDir: tmp });
watchlist.add({ platform: '1688', itemId: 'D', title: 'D', keyword: '冲锋衣' }, { dataDir: tmp });
watchlist.add({ platform: '1688', itemId: 'E', title: 'E', keyword: '冲锋衣' }, { dataDir: tmp });

// 1) 估算：请求次数 = 组数，不是商品数
const est = refreshMod.estimate({ dataDir: tmp, perRequestMs: 6000 });
assert.strictEqual(est.items, 5);
assert.strictEqual(est.requests, 2, '5 个商品归并成 2 组');
assert.strictEqual(est.groups, 2);
assert.strictEqual(est.estMs, 12000);

// 2) 刷新：A/B 在结果里，C 不在；D/E 第二次搜索命中 E
const calls = [];
const fakeCore = {
  async fetchMany(platforms, keyword, limit, opts) {
    calls.push({ platforms, keyword, record: opts && opts.record });
    const items = keyword === '保温杯' ? [mkItem('A'), mkItem('B')] : [mkItem('E', { comparablePrice: 99, price: { value: 99, kind: 'fixed' }, priceRaw: '¥99.00' })];
    return {
      keyword,
      observedAt: '2026-10-28T10:00:00.000Z',
      results: [{ platform: platforms[0], ok: true, shaped: items, items }],
    };
  },
};

(async () => {
  const r = await refreshMod.refresh({ core: fakeCore, dataDir: tmp });
  assert.strictEqual(calls.length, 2, '两次搜索，不是五次');
  assert.ok(calls.every((c) => c.record === false), '刷新必须 record:false，不写真 searches/');
  assert.strictEqual(r.requests, 2);
  assert.strictEqual(r.items, 5);
  assert.strictEqual(r.updated, 3, 'A/B/E 命中');
  assert.strictEqual(r.missing, 2, 'C/D 本次未出现');

  // 3) 命中的写进价格历史，来源是 watch-refresh
  const a = history.series('1688', 'A', { dataDir: tmp });
  assert.strictEqual(a.length, 1);
  assert.strictEqual(a[0].source, 'watch-refresh');
  assert.strictEqual(a[0].comparablePrice, 18.6);
  assert.strictEqual(a[0].inResults, true);

  // 4) 未出现的写一行 inResults:false，价格全空
  const c = history.series('1688', 'C', { dataDir: tmp });
  assert.strictEqual(c.length, 1);
  assert.strictEqual(c[0].inResults, false);
  assert.strictEqual(c[0].comparablePrice, null);
  assert.strictEqual(c[0].finalPrice, null);

  // 5) 刷新批次写到 refreshes/，不写 searches/
  assert.ok(fs.existsSync(path.join(tmp, 'refreshes')), 'refreshes 目录要存在');
  const files = fs.readdirSync(path.join(tmp, 'refreshes'));
  assert.strictEqual(files.length, 1);
  assert.strictEqual(fs.existsSync(path.join(tmp, 'searches')), false, '刷新不能写 searches/');

  // 6) 验证页：立刻停，不重试，并说清停在哪个平台
  const blockedCore = {
    async fetchMany() {
      return { observedAt: '2026-10-28T11:00:00.000Z', results: [{ platform: '1688', ok: false, guard: 'verification', message: '触发人机验证' }] };
    },
  };
  const blocked = await refreshMod.refresh({ core: blockedCore, dataDir: tmp });
  assert.strictEqual(blocked.updated, 0);
  assert.strictEqual(blocked.stoppedPlatforms['1688'].reason, 'verify', '引擎返回 verification，必须归类为 verify 并停止');
  assert.ok(/验证/.test(blocked.stoppedPlatforms['1688'].text));
  assert.strictEqual(blocked.results.filter((x) => x.skipped === 'platform-stopped').length, 1, '同一平台的后续组要跳过，不再发请求');

  // 7) classifyFailure 用引擎真实返回的 guard 名（V3.1-1 回归）
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'verification' }).reason, 'verify');
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'verification-in-script' }).reason, 'verify');
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'needs-login' }).reason, 'login');
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'blank-page' }).reason, 'blank');
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'quota' }).reason, 'quota');
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'throttled' }).reason, 'quota');
  assert.strictEqual(refreshMod.classifyFailure({ guard: 'cooldown' }).reason, 'cooldown');
  // 读 message（引擎只写 message）
  assert.ok(refreshMod.classifyFailure({ guard: 'exception', message: '提取过程出错：X' }).detail.includes('X'));
  assert.strictEqual(refreshMod.classifyFailure({ message: '普通网络错误' }).stop, false);

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('关注刷新用例通过（7 项）');
})();

// ── V3.1-2：整段刷新只占一个任务槽 ──
(async () => {
  const tmp2 = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-refresh-slot-'));
  watchlist.add({ platform: '1688', itemId: 'X', title: 'X', keyword: '保温杯' }, { dataDir: tmp2 });
  watchlist.add({ platform: '1688', itemId: 'Y', title: 'Y', keyword: '冲锋衣' }, { dataDir: tmp2 });

  let slotAcquired = 0;
  let slotReleased = 0;
  const internalFlags = [];
  const coreWithSlot = {
    async withJobSlot(_kind, _label, fn) {
      slotAcquired += 1;
      try {
        return await fn();
      } finally {
        slotReleased += 1;
      }
    },
    async fetchMany(platforms, keyword, limit, opts) {
      internalFlags.push(Boolean(opts && opts.internal));
      return { keyword, observedAt: '2026-10-29T10:00:00.000Z', results: [{ platform: platforms[0], ok: true, shaped: [], items: [] }] };
    },
  };

  const r = await refreshMod.refresh({ core: coreWithSlot, dataDir: tmp2 });
  if (slotAcquired !== 1 || slotReleased !== 1) throw new Error(`整段刷新应只占一次槽，实际 ${slotAcquired}/${slotReleased}`);
  if (r.requests !== 2) throw new Error('两组应该各发一次请求');
  if (!internalFlags.every(Boolean)) throw new Error('子调用必须带 internal:true，否则会二次占槽');
  console.log('ok - 整段刷新只占一个任务槽（V3.1-2）');

  // 兼容：没有 withJobSlot 的旧 core 仍能跑
  const legacyCore = { async fetchMany() { return { observedAt: '2026-10-29T10:00:00.000Z', results: [{ platform: '1688', ok: true, shaped: [], items: [] }] }; } };
  const r2 = await refreshMod.refresh({ core: legacyCore, dataDir: tmp2 });
  if (r2.requests !== 2) throw new Error('旧 core 兜底路径应仍可用');
  console.log('ok - 旧 core（无 withJobSlot）仍可用');

  fs.rmSync(tmp2, { recursive: true, force: true });
})();
