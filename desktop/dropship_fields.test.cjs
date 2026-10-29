'use strict';

/**
 * 1688 代发字段夹具回归（docs/36 附录 · A1 探测结果）
 *
 * 夹具来自 2026-10-29 三次真实探测（已去掉个人信息）。
 * 这条测试锁住**字段路径**：1688 改版时这里先红，别等到测算算错才发现。
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const DIR = path.join(__dirname, 'fixtures', 'dropship');
const load = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));

// 从"扁平化命中列表"里按字段名取第一个值（和 extractor 的读法一致）
function pick(hits, suffix) {
  const hit = hits.find((h) => h.path.endsWith(suffix));
  return hit ? hit.preview : undefined;
}

// ── 大件：包装尺寸与重量必须读得到，否则泡重算不出来 ──
{
  const nodes = load('keynodes-893224605042.json');
  const pack = nodes.samples.packScale[0];
  assert.strictEqual(pack.length, 90);
  assert.strictEqual(pack.width, 60);
  assert.strictEqual(pack.height, 68);
  assert.strictEqual(pack.weight, 3200);
  // 体积重（÷8000）：实重 3.2kg vs 体积重 45.9kg，差距 14 倍
  const volumetric = (pack.length * pack.width * pack.height) / 8000;
  assert.ok(volumetric > 40, `体积重应约 45.9kg，实际 ${volumetric}`);
  assert.ok(volumetric > pack.weight / 1000 * 10, '大件的体积重应该远大于实重');
  console.log('ok - 大件尺寸/重量可读（体积重 45.9kg vs 实重 3.2kg）');
}

// ── 运费模板与包邮标记 ──
{
  const nodes = load('keynodes-777832794020.json');
  const f = nodes.samples.freightInfo;
  assert.strictEqual(f.deliveryFee.name, 'TEMPLATED', '运费走模板计费');
  assert.strictEqual(typeof f.freeDeliverFee, 'boolean');
  assert.strictEqual(typeof f.marketingFreePostage, 'boolean');
  assert.ok(f.location, '发货地要有');
  console.log('ok - 运费模板 / 包邮标记 / 发货地 可读');
}

// ── 是否支持代发：靠 offerSign 的布尔值，不靠标题猜 ──
{
  const nodes = load('keynodes-777832794020.json');
  const sign = nodes.signals.find(([k]) => /offerSign\.isConsignMarketOffer$/.test(k));
  assert.ok(sign, 'offerSign.isConsignMarketOffer 必须存在（判断是否支持代发）');
  assert.strictEqual(sign[1], true, '这个样本支持代发');
  console.log('ok - 是否支持代发可读（offerSign 布尔值）');
}

// ── 代发结算价在 mainPrice 的 SKU 价里 ──
{
  const nodes = load('keynodes-777832794020.json');
  const skus = nodes.signals.filter(([k]) => /skuMapOriginal\.\d+\.price$/.test(k));
  assert.ok(skus.length >= 2, 'skuMapOriginal[].price 必须存在（代发结算价取这里）');
  assert.ok(skus.every(([, v]) => Number(v) > 0), 'SKU 价要是正数');
  // 同一 SKU 的 discountPrice 与 price 一致（本例没有额外折扣）
  const pair = nodes.signals.find(([k]) => /skuMapOriginal\.0\.discountPrice$/.test(k));
  assert.strictEqual(Number(pair[1]), Number(skus[0][1]));
  console.log(`ok - 代发结算价来自 skuMapOriginal[].price（${skus.length} 个 SKU）`);
}

// ── 有运费模板标记才谈「运费未知」，没有模板标记的直接手填 ──
{
  const nodes = load('keynodes-777832794020.json');
  const tpl = nodes.signals.find(([k]) => /offerModelSign\.hasFreightTemplate$/.test(k));
  assert.ok(tpl, 'hasFreightTemplate 必须存在');
  assert.strictEqual(tpl[1], true, '这个样本有运费模板');
  console.log('ok - hasFreightTemplate 可读（有无模板一眼看出）');
}

// ── 按 SKU 分尺寸的样本：多档尺寸都要能读 ──
{
  const nodes = load('keynodes-788355195087.json');
  const list = nodes.samples.packScale;
  assert.ok(list.length >= 3, '这个样本是按 SKU 分尺寸的');
  assert.ok(list.every((x) => x.length > 0 && x.width > 0), '每档都要有长宽');
  console.log(`ok - 按 SKU 分尺寸可读（${list.length} 档）`);
}

console.log('\n1688 代发字段夹具回归通过（5 项）');
