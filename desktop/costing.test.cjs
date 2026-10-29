/** 纯 Node 自检：node costing.test.cjs（同时覆盖 assumptions.cjs） */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-cost-'));
const assumptions = require('./assumptions.cjs');
const costing = require('./costing.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

// ── assumptions ──
ok('代发运费默认 0，但标记为「默认值·未确认」', () => {
  const e = assumptions.effective('taobao', tmp);
  assert.strictEqual(e.values.dropshipShipping, 0, '一件代发默认 0 运费（供应商直发）');
  assert.strictEqual(e.source.dropshipShipping, 'default', '仍然是默认值，界面上要标未确认');
});

ok('用户填过的字段变成 user 来源并记住', () => {
  assumptions.write({ global: { dropshipShipping: 4.5 } }, tmp);
  const e = assumptions.effective('taobao', tmp);
  assert.strictEqual(e.values.dropshipShipping, 4.5);
  assert.strictEqual(e.source.dropshipShipping, 'user');
});

ok('按平台覆盖优先于全局', () => {
  assumptions.write({ byPlatform: { jd: { packaging: 2.5 } } }, tmp);
  assert.strictEqual(assumptions.effective('jd', tmp).values.packaging, 2.5);
  assert.strictEqual(assumptions.effective('taobao', tmp).values.packaging, 1, '其它平台仍是默认');
});

ok('拼多多/抖音标记为手动填价', () => {
  assert.strictEqual(assumptions.effective('pdd', tmp).manualPrice, true);
  assert.strictEqual(assumptions.effective('taobao', tmp).manualPrice, false);
});

// ── 费率口径（docs/37 G0-4/5/6）──
ok('淘宝费率是 1.2% 且带明细和来源', () => {
  const e = assumptions.effective('taobao', tmp);
  assert.strictEqual(Number((e.values.feeRate * 100).toFixed(2)), 1.2);
  assert.strictEqual(e.values.feeRateVerified, true);
  assert.ok(e.values.feeRateParts.length >= 2, '要能看到 0.6% + 0.6% 的明细');
  assert.ok(e.values.feeRateParts.every((p) => p.name), '每项都要有名字');
});

ok('没有一手来源的平台标未核实，结论里要提醒', () => {
  const e = assumptions.effective('jd', tmp);
  assert.strictEqual(e.values.feeRateVerified, false);
  const r = costing.compute({ price: 20, shipping: 6 }, 50, 'jd', e);
  assert.strictEqual(r.figures.feeRate.verified, false);
  assert.ok(r.notes.some((n) => n.includes('未核实')), '未核实必须写进备注');
});

ok('老文件里的 6%（旧默认值）迁移成 1.2%', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-fee-'));
  fs.writeFileSync(path.join(dir, 'assumptions.json'), JSON.stringify({ global: { dropshipShipping: 0 }, feeRates: { taobao: 0.06 } }), 'utf8');
  const store = assumptions.read(dir);
  assert.strictEqual(Number((store.feeRates.taobao.rate * 100).toFixed(2)), 1.2);
  assert.strictEqual(store.feeRates.taobao.migratedFrom, 0.06);
  fs.rmSync(dir, { recursive: true, force: true });
});

ok('用户自己填的费率不会被迁移覆盖', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-fee2-'));
  fs.writeFileSync(path.join(dir, 'assumptions.json'), JSON.stringify({ global: {}, feeRates: { taobao: 0.055 } }), 'utf8');
  const store = assumptions.read(dir);
  assert.strictEqual(store.feeRates.taobao.rate, 0.055, '用户填的 5.5% 要保住');
  assert.strictEqual(store.feeRates.taobao.verified, true);
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── costing：正常情况 ──
const eff = assumptions.effective('taobao', tmp);

ok('完整参数能算出保本价 / 目标价 / 最大获客', () => {
  const r = costing.compute({ price: 18.6, shipping: 0 }, 39.9, 'taobao', eff);
  assert.strictEqual(r.verdict === 'unknown', false, '参数齐全不该是 unknown');
  assert.ok(r.figures.breakeven.value > 0);
  assert.ok(r.figures.targetPrice.value > r.figures.breakeven.value);
  assert.ok(r.figures.maxAd.value != null);
  // 每个数字都有来源
  for (const [k, f] of Object.entries(r.figures)) {
    assert.ok(['page', 'user', 'default', 'calc', 'unknown', 'na'].includes(f.source), k + ' 缺来源');
  }
});

ok('到手成本 = 进货价 + 运费 + 包装 + 退货计提', () => {
  const r = costing.compute({ price: 20, shipping: 6 }, 50, 'taobao', eff);
  const f = r.figures;
  const expect = 20 + 6 + f.packaging.value + f.returnCost.value;
  assert.strictEqual(f.landedCost.value, Number(expect.toFixed(2)));
});

ok('最大可承受获客 = 售价 - 佣金 - 到手成本', () => {
  const r = costing.compute({ price: 20, shipping: 6 }, 50, 'taobao', eff);
  const f = r.figures;
  const expect = 50 - 50 * f.feeRate.value - f.landedCost.value;
  assert.strictEqual(f.maxAd.value, Number(expect.toFixed(2)));
});

// ── 全网最低零售价（docs/37 G0-3c）──
ok('全网最低零售价低于保本价 → 结论直接说没有空间', () => {
  const e = assumptions.effective('taobao', tmp);
  const r = costing.compute({ price: 20, shipping: 0 }, 60, 'taobao', e, { price: 22, platform: 'jd' });
  assert.strictEqual(r.verdict, 'bad');
  assert.ok(/没有空间/.test(r.verdictText), '结论要写没有空间');
  const be = r.figures.breakeven.value.toFixed(2);
  assert.ok(r.verdictText.includes('22.00') && r.verdictText.includes(be), `要把两个数字都写出来：${r.verdictText}`);
});

ok('全网最低零售价高于保本价 → 不误判成没有空间', () => {
  const e = assumptions.effective('taobao', tmp);
  const r = costing.compute({ price: 20, shipping: 0 }, 60, 'taobao', e, { price: 45, platform: 'jd' });
  assert.strictEqual(r.verdict === 'ok' || r.verdict === 'tight', true);
  assert.strictEqual(r.notes.some((n) => n.includes('没有空间')), false);
});

ok('贡献达标 → ok；低于目标但为正 → tight；为负 → bad', () => {
  const big = costing.compute({ price: 10, shipping: 5 }, 100, 'taobao', eff);
  assert.strictEqual(big.verdict, 'ok');
  const mid = costing.compute({ price: 30, shipping: 5 }, 45, 'taobao', eff);
  assert.ok(['tight', 'ok'].includes(mid.verdict));
  const bad = costing.compute({ price: 60, shipping: 5 }, 30, 'taobao', eff);
  assert.strictEqual(bad.verdict, 'bad');
  assert.ok(/低于保本价/.test(bad.verdictText));
});

ok('一件代发：退货不归你承担；打包只在包邮时才「已含在代发价里」', () => {
  const e = assumptions.effective('taobao', tmp);
  // ① 包邮代发价：打包 0 且依据写「已含在代发价里」
  const freeShip = costing.compute(
    { price: 100, dropship: { dropship: { supportsDropship: true, freePostage: true, hasFreightTemplate: false } } },
    150,
    'taobao',
    e
  );
  assert.strictEqual(freeShip.mode, 'dropship');
  assert.strictEqual(freeShip.figures.packaging.value, 0);
  assert.ok(/已含在.*代发价里/.test(freeShip.figures.packaging.formula), '包邮时要写明已含在代发价里');
  assert.strictEqual(freeShip.figures.shipping.value, 0);
  assert.strictEqual(freeShip.figures.landedCost.value, 100);
  for (const k of ['returnCost', 'returnRate', 'returnShipping']) {
    assert.strictEqual(freeShip.figures[k].source, 'na', k + ' 代发不承担');
  }

  // ② 不包邮：打包按假设值算，运费未知（不静默 0），结论不能定价
  // 用干净的目录：上面几个用例已经「确认过」运费 0，这里要测没确认时的行为
  const cleanDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-freight-'));
  const eClean = assumptions.effective('taobao', cleanDir);
  const noFree = costing.compute(
    { price: 100, dropship: { dropship: { supportsDropship: true, freePostage: false, hasFreightTemplate: true, freightMode: 'TEMPLATED', unitWeightKg: 0.5 } } },
    150,
    'taobao',
    eClean
  );
  fs.rmSync(cleanDir, { recursive: true, force: true });
  assert.strictEqual(noFree.figures.packaging.value, 1, '不包邮时打包按你填的算');
  assert.strictEqual(noFree.figures.shipping.known, false, '运费未知不能当 0');
  assert.strictEqual(noFree.verdict, 'unknown');
});

ok('自备货模式：包装 / 退货 / 退货运费照算', () => {
  const e = assumptions.effective('taobao', tmp);
  const stock = { values: { ...e.values, mode: 'stock' }, source: e.source };
  const r = costing.compute({ price: 100, shipping: 0 }, 150, 'taobao', stock);
  assert.strictEqual(r.mode, 'stock');
  assert.notStrictEqual(r.figures.returnCost.source, 'na');
  assert.ok(r.figures.returnCost.value > 0, '自备货要计提退货');
  assert.ok(r.figures.landedCost.value > 100);
});

// ── costing：未知项 ──
ok('进货价未知 → 不能定价，不按 0 算', () => {
  const r = costing.compute({ price: null }, 50, 'taobao', eff);
  assert.strictEqual(r.verdict, 'unknown');
  assert.ok(/进货价/.test(r.verdictText));
  assert.strictEqual(r.figures.landedCost.value, null, '成本链断了就不能给数字');
});

ok('售价未知 → 不能定价', () => {
  const r = costing.compute({ price: 20, shipping: 6 }, null, 'taobao', eff);
  assert.strictEqual(r.verdict, 'unknown');
  assert.ok(/售价/.test(r.verdictText));
});

ok('平台没有佣金口径 → 不能定价（只让手动填价）', () => {
  const noFee = { values: { ...eff.values, feeRate: null }, source: { ...eff.source, feeRate: 'unknown' } };
  const r = costing.compute({ price: 20, shipping: 6 }, 50, 'weidian', noFee);
  assert.strictEqual(r.verdict, 'unknown');
  assert.ok(/佣金率/.test(r.verdictText));
});

ok('运费 0（默认）不阻塞结论，但结论里说明「按运费 0 计算」', () => {
  const zero = { values: { ...eff.values, dropshipShipping: 0 }, source: { ...eff.source, dropshipShipping: 'default' } };
  const r = costing.compute({ price: 20 }, 50, 'taobao', zero);
  assert.notStrictEqual(r.verdict, 'unknown', '代发运费 0 是正常业务，不该判成不能定价');
  assert.strictEqual(r.shippingAssumedZero, true);
  assert.ok(/按运费 0 计算/.test(r.verdictText), '结论要说明这个前提');
});

ok('用户明确填过 0 运费 → 视为已确认', () => {
  assumptions.write({ global: { dropshipShipping: 0 } }, tmp);
  const e3 = assumptions.effective('taobao', tmp);
  assert.strictEqual(e3.values.dropshipShipping, 0);
  assert.strictEqual(e3.source.dropshipShipping, 'user');
  const r = costing.compute({ price: 20 }, 50, 'taobao', e3);
  assert.strictEqual(r.shippingAssumedZero, false, '用户确认过的 0 不再提示"按 0 计算"');
});

ok('默认值字段会被列进 unconfirmed（界面要上色）', () => {
  const e2 = assumptions.effective('taobao', tmp);
  const r = costing.compute({ price: 20, shipping: 6 }, 50, 'taobao', e2);
  assert.ok(r.unconfirmed.length > 0, '还有默认值没确认时应该列出来');
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n测算 2.0 用例通过（${pass} 项）`);
