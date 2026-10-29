'use strict';

/** 运费估算（docs/37 G1-3）：算不出就说算不出，绝不猜一个确定值 */

const assert = require('assert');
const freight = require('./freight.cjs');

// 包邮：0 是真值
{
  const r = freight.computeFreight({ freePostage: true }, { province: '广东' });
  assert.strictEqual(r.status, 'free');
  assert.strictEqual(r.amount, 0);
  assert.ok(/包邮/.test(r.basis));
  console.log('ok - 包邮 → 0（依据写清是包邮）');
}

// 大件泡重：实重 3.2kg vs 体积重 45.9kg，必须按体积重算
{
  const r = freight.computeFreight(
    { freePostage: false, hasFreightTemplate: true, freightMode: 'TEMPLATED', unitWeightKg: 3.2, dims: { length: 90, width: 60, height: 68 } },
    { province: '广东' }
  );
  assert.strictEqual(r.status, 'estimate');
  assert.strictEqual(r.detail.volumetricKg, 45.9);
  assert.strictEqual(r.detail.chargeableKg, 45.9, '计费重取实重和体积重的较大值');
  assert.ok(r.estimate.high > r.estimate.low, '要给区间');
  assert.ok(r.estimate.high > 100, `大件运费应上百，实际 ${JSON.stringify(r.estimate)}`);
  assert.strictEqual(r.amount, null, '估算不是确定值，amount 必须是 null');
  console.log(`ok - 大件按体积重估算（¥${r.estimate.low}–${r.estimate.high}）`);
}

// 没重量尺寸：连估算都不给
{
  const r = freight.computeFreight({ freePostage: false, hasFreightTemplate: true, freightMode: 'TEMPLATED' }, { province: '广东' });
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.estimate, null);
  assert.ok(/算不出|做不了/.test(r.basis));
  console.log('ok - 没有重量尺寸 → 明确说算不出');
}

// 偏远地区估算更高
{
  const base = { freePostage: false, hasFreightTemplate: true, freightMode: 'TEMPLATED', unitWeightKg: 1 };
  const gd = freight.computeFreight(base, { province: '广东' });
  const xj = freight.computeFreight(base, { province: '新疆' });
  assert.ok(xj.estimate.low > gd.estimate.low, '新疆应该比广东贵');
  assert.ok(/偏远/.test(xj.basis));
  console.log('ok - 偏远地区估算加价');
}

// 没有详情：不能假装知道
{
  const r = freight.computeFreight(null, { province: '广东' });
  assert.strictEqual(r.status, 'unknown');
  assert.strictEqual(r.amount, null);
  console.log('ok - 没有代发详情 → 未知');
}

// 体积重公式
{
  assert.strictEqual(freight.volumetricWeight({ length: 90, width: 60, height: 68 }), 45.9);
  assert.strictEqual(freight.volumetricWeight({ length: 0, width: 60, height: 68 }), null);
  assert.strictEqual(freight.volumetricWeight(null), null);
  console.log('ok - 体积重公式 = L×W×H ÷ 8000');
}

console.log('\n运费估算用例通过（6 项）');
