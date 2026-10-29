/**
 * 一件代发测算 2.0（docs/32 §4 迭代 4）
 *
 * 两条硬约束（来自那一节的验收标准）：
 *   1. **未知项不出结论**：代发运费没填、成本拿不到 → 结论写「还不能定价」，绝不按 0 算。
 *   2. **每个数字都要标依据**：页面原文 / 你填写 / 默认值 / 计算得出。默认值没被确认过的要醒目。
 *
 * 术语（一个数字只允许一种含义）：
 *   goodsCost      进货价（页面原文的价格）
 *   dropshipShip   一件代发每单运费
 *   packaging      包装成本
 *   returnCost     退货计提 = 退货率 ×(进货价 + 运费 + 退货运费)
 *   adCost         单件获客成本（推广费摊到每单）
 *   landedCost     到手成本 = 进货价 + 运费 + 包装 + 退货计提
 *   totalCost      总成本 = 到手成本 + 获客成本
 *   breakeven      保本价 = 总成本 / (1 - 佣金率)
 *   targetPrice    目标价 = (总成本 + 目标贡献) / (1 - 佣金率)
 *   maxAd          最大可承受获客 = 售价×(1-佣金率) - 到手成本
 */
'use strict';

const { computeFreight } = require('./freight.cjs');

const money = (v) => (typeof v === 'number' && Number.isFinite(v) ? `¥${v.toFixed(2)}` : '—');

const round2 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null);

/**
 * 数字 + 依据
 * @param {number|null} value
 * @param {'page'|'user'|'default'|'calc'|'unknown'} source
 * @param {string} [formula]
 */
/**
 * @param {number|null} value
 * @param {'page'|'user'|'default'|'calc'|'unknown'|'na'} source
 * @param {string} [formula]
 * @param {{digits?: number}} [opts] `digits` 用来保住小数值的精度：
 *   费率 0.012 如果按两位小数存会变成 0.01，界面显示对了、算出来的数却对不上。
 */
function figure(value, source, formula, opts = {}) {
  const digits = typeof opts.digits === 'number' ? opts.digits : 2;
  return {
    value: value == null || !Number.isFinite(value) ? null : Number(value.toFixed(digits)),
    source, // page | user | default | calc | unknown | na（不适用）
    formula: formula || null,
    known: value != null && Number.isFinite(value),
  };
}

/** 代发模式下不归你承担的项：给 0 并标 na，界面显示「不适用」而不是一个假成本 */
function notApplicable(reason) {
  return figure(0, 'na', reason);
}

/**
 * 计算一个上架方案
 *
 * @param {{price:number|null, shipping?:number|null}} source 货源（页面抓到的）
 * @param {number|null} listPrice 该平台上架价（卖价）；未知就传 null
 * @param {string} platform 上架平台
 * @param {{values:object, source:object, manualPrice?:boolean}} assumptions effective() 的产物
 */
function compute(source, listPrice, platform, assumptions, marketLow = null) {
  const a = (assumptions && assumptions.values) || {};
  const from = (assumptions && assumptions.source) || {};
  const notes = [];

  // 一件代发口径（docs/37 G1-5）：进货 = 1688 代发价；物流/打包优先用页面事实，拿不到就「未知」
  const rec = source && source.dropship ? source.dropship : null;
  const ds = (rec && rec.dropship) || null;
  const province = a.defaultProvince || '广东';
  const freight = ds ? computeFreight(ds, { province }) : null;

  const goodsPrice = source && typeof source.price === 'number' ? source.price : null;
  const priceFig = goodsPrice != null
    ? figure(goodsPrice, 'page', ds ? '1688 代发价' : '页面抓取价')
    : figure(null, 'unknown');
  if (goodsPrice == null) notes.push('进货价未知（页面没抓到数字价）');
  if (rec && ds && ds.supportsDropship === false) {
    notes.push('这个 1688 商品没标「支持代发」，代发价可能不适用 —— 先确认供应商能不能单件发');
  }

  const dropship = a.mode === 'dropship';
  let shipValue;
  let shipSource;
  let shipFormula;
  if (source && source.shipping != null) {
    shipValue = Number(source.shipping);
    shipSource = 'page';
    shipFormula = '页面运费';
  } else if (dropship && freight && freight.status === 'free') {
    // 明确包邮：0 是真值，不是「未知当 0」
    shipValue = 0;
    shipSource = 'page';
    shipFormula = '1688 包邮（运费已含在代发价里）';
  } else if (dropship && freight && freight.status !== 'free' && from.dropshipShipping !== 'user') {
    // 1688 运费要按模板 + 收货地算，页面给不出 → 未知，不能静默用默认 0
    shipValue = null;
    shipSource = 'unknown';
    shipFormula = '1688 运费模板需按收货地计算';
  } else {
    shipValue = dropship ? a.dropshipShipping : a.stockShipping;
    shipSource = from[dropship ? 'dropshipShipping' : 'stockShipping'] || 'default';
    shipFormula = dropship ? `一件代发每单运费（按 ${province} 估算）` : '自备货发货运费';
  }
  const shipFig = shipValue != null ? figure(shipValue, shipSource, shipFormula) : figure(null, 'unknown');
  if (shipValue == null) {
    notes.push(
      freight && freight.estimate
        ? `运费未知：${freight.basis}`
        : '运费未知（1688 详情没给可用运费，要在下单页按收货地确认）'
    );
  }

  // 一件代发：包装由供应商做、退货由供应商处理 —— 这两块**不归你承担**，
  // 不能算进成本，否则代发的账永远算不平（用户明确反馈过）。
  const dropshipMode = a.mode !== 'stock';
  const packFig = dropshipMode
    ? ds && ds.freePostage === true
      ? figure(0, 'page', '已含在包邮代发价里')
      : a.packaging != null
        ? figure(a.packaging, from.packaging || 'default', '打包费（你填：1688 结算页才有）')
        : figure(null, 'unknown')
    : a.packaging != null
      ? figure(a.packaging, from.packaging || 'default', '包装成本')
      : figure(null, 'unknown');
  const returnRateFig = dropshipMode
    ? notApplicable('代发不承担：退货由供应商 / 平台规则处理')
    : a.returnRate != null
      ? figure(a.returnRate, from.returnRate || 'default', '退货率')
      : figure(null, 'unknown');
  const returnShipFig = dropshipMode
    ? notApplicable('代发不承担：退货运费不由你出')
    : a.returnShipping != null
      ? figure(a.returnShipping, from.returnShipping || 'default', '退货运费（你承担）')
      : figure(null, 'unknown');
  const adFig = a.adCostPerUnit != null ? figure(a.adCostPerUnit, from.adCostPerUnit || 'default', '单件获客成本') : figure(null, 'unknown');
  const targetFig = a.targetContribution != null ? figure(a.targetContribution, from.targetContribution || 'default', '目标单件贡献') : figure(null, 'unknown');

  // 退货计提：需要三个数都在
  let returnCost = null;
  if (dropshipMode) {
    returnCost = 0;
  } else if (goodsPrice != null && shipValue != null && returnRateFig.known && returnShipFig.known) {
    returnCost = (goodsPrice + shipValue + returnShipFig.value) * returnRateFig.value;
  }
  if (ds && ds.hasReturnFreightCover) {
    notes.push('这个商品有「退货包运费」标签：退货首重可能补贴，补贴多少看你的买家等级，这里没自动扣减');
  }
  const returnFig = dropshipMode
    ? notApplicable('代发不承担：退货计提为 0')
    : returnCost != null
      ? figure(returnCost, 'calc', `退货率 ${returnRateFig.value} ×(进货价 + 运费 + 退货运费)`)
      : figure(null, 'unknown');
  if (!dropshipMode && returnCost == null) notes.push('退货计提算不出来（缺进货价 / 运费 / 退货率）');

  const landedCost = priceFig.known && shipFig.known && packFig.known && returnFig.known
    ? goodsPrice + shipValue + packFig.value + returnCost
    : null;
  const landedFig = landedCost != null ? figure(landedCost, 'calc', '进货价 + 运费 + 包装 + 退货计提') : figure(null, 'unknown');

  const totalCost = landedCost != null && adFig.known ? landedCost + adFig.value : null;
  const totalFig = totalCost != null ? figure(totalCost, 'calc', '到手成本 + 单件获客') : figure(null, 'unknown');

  const feeRate = typeof a.feeRate === 'number' ? a.feeRate : null;
  // source 仍用 figure 的既有枚举（page/user/default/calc/unknown），
  // 另加 verified 标记：false 表示这个费率没有一手来源，界面上要出黄条提醒
  const feeVerified = from.feeRate === 'verified' || from.feeRate === 'user';
  const feeFig = feeRate != null
    ? figure(feeRate, feeVerified ? 'user' : 'default', '平台佣金率（含支付通道费）', { digits: 4 })
    : figure(null, 'unknown');
  if (feeRate != null) {
    feeFig.verified = feeVerified;
    feeFig.parts = Array.isArray(a.feeRateParts) ? a.feeRateParts : [];
  }
  if (feeRate == null) notes.push('这个平台没有佣金口径，只能手动填售价');
  else if (!feeVerified) notes.push(`费率 ${(feeRate * 100).toFixed(1)}% 未核实来源，结论可能偏差 —— 填你实际被扣的比例更准`);

  const price = typeof listPrice === 'number' && Number.isFinite(listPrice) ? listPrice : null;
  const sellFig = price != null ? figure(price, 'page', assumptions && assumptions.manualPrice ? '手动填写的售价' : '同款零售价（中位数）') : figure(null, 'unknown');
  if (price == null) notes.push('售价未知');

  const fee = price != null && feeRate != null ? price * feeRate : null;
  const feeAmountFig = fee != null ? figure(fee, 'calc', '售价 × 佣金率') : figure(null, 'unknown');

  const contribution = price != null && fee != null && totalCost != null ? price - fee - totalCost : null;
  const contributionFig = contribution != null ? figure(contribution, 'calc', '售价 - 佣金 - 总成本') : figure(null, 'unknown');

  const breakeven = totalCost != null && feeRate != null && feeRate < 1 ? totalCost / (1 - feeRate) : null;
  const breakevenFig = breakeven != null ? figure(breakeven, 'calc', '总成本 / (1 - 佣金率)') : figure(null, 'unknown');

  const targetPrice = totalCost != null && feeRate != null && feeRate < 1 && targetFig.known
    ? (totalCost + targetFig.value) / (1 - feeRate)
    : null;
  const targetPriceFig = targetPrice != null ? figure(targetPrice, 'calc', '(总成本 + 目标贡献) / (1 - 佣金率)') : figure(null, 'unknown');

  // 最大可承受获客：卖价先扣佣金，再扣到手成本（不含获客），剩下的全砸广告也不亏
  const maxAd = price != null && fee != null && landedCost != null ? price - fee - landedCost : null;
  const maxAdFig = maxAd != null ? figure(maxAd, 'calc', '售价 - 佣金 - 到手成本') : figure(null, 'unknown');

  // ── 结论：未知项不出结论 ──
  const required = [priceFig, sellFig, feeFig, totalFig];
  const unknownFields = [];
  if (!sellFig.known) unknownFields.push('售价');
  if (!feeFig.known) unknownFields.push('佣金率');
  if (!totalFig.known) {
    if (!priceFig.known) unknownFields.push('进货价');
    if (!shipFig.known) unknownFields.push('运费');
    if (!dropshipMode && !packFig.known) unknownFields.push('包装');
    if (!dropshipMode && !returnFig.known) unknownFields.push('退货计提');
    if (!adFig.known) unknownFields.push('获客成本');
  }
  // 运费用默认 0：不阻塞结论（代发确实是 0），但要在文案里说清"按 0 计算"，
  // 并在 unconfirmed 里提醒——以前的 6 元防呆值会让代发用户看到凭空的运费。
  const shippingAssumedZero = shipFig.known && shipFig.value === 0 && shipSource === 'default';

  // 全网最低零售价（竞品）：低于你的保本价 → 直接说没有空间，别让用户自己比
  const marketPrice =
    marketLow && typeof marketLow.price === 'number' && Number.isFinite(marketLow.price) ? marketLow.price : null;
  const marketFig = marketPrice != null ? figure(marketPrice, 'page', '全网最低零售价（竞品）') : figure(null, 'unknown');
  const noRoom = marketPrice != null && breakeven != null && marketPrice <= breakeven;
  if (noRoom) {
    notes.push(
      `没有空间：全网最低 ${money(marketPrice)}${marketLow.platform ? `（${marketLow.platform}）` : ''}，低于你的保本价 ${money(breakeven)}`
    );
  }

  let verdict;
  let verdictText;
  if (unknownFields.length || required.some((f) => !f.known)) {
    verdict = 'unknown';
    verdictText = '还不能定价：' + [...new Set(unknownFields)].slice(0, 3).join('、') + '还没确认';
  } else if (noRoom) {
    verdict = 'bad';
    verdictText = `没有空间：全网最低 ${money(marketPrice)}${marketLow && marketLow.platform ? `（${marketLow.platform}）` : ''}，低于你的保本价 ${money(breakeven)}`;
  } else if (contribution >= targetFig.value) {
    verdict = 'ok';
    verdictText = `贡献达标（¥${contribution.toFixed(2)} ≥ 目标 ¥${targetFig.value}）${shippingAssumedZero ? '，按运费 0 计算' : ''}`;
  } else if (contribution > 0) {
    verdict = 'tight';
    verdictText = `勉强（贡献 ¥${contribution.toFixed(2)}，低于目标 ¥${targetFig.value}）${shippingAssumedZero ? '，按运费 0 计算' : ''}`;
  } else {
    verdict = 'bad';
    verdictText = `不达标（贡献 ¥${contribution.toFixed(2)}，售价低于保本价 ¥${breakeven.toFixed(2)}）${shippingAssumedZero ? '，按运费 0 计算' : ''}`;
  }

  // 默认值没确认过的字段要醒目（界面据此上色）
  const NOT_APPLICABLE_IN_DROPSHIP = ['packaging', 'returnRate', 'returnShipping'];
  const unconfirmed = Object.entries(from)
    .filter(([, src]) => src === 'default')
    .map(([k]) => k)
    .filter((k) => !(dropshipMode && NOT_APPLICABLE_IN_DROPSHIP.includes(k)));

  return {
    platform,
    mode: dropshipMode ? 'dropship' : 'stock',
    figures: {
      goodsPrice: priceFig,
      shipping: shipFig,
      packaging: packFig,
      returnRate: returnRateFig,
      returnShipping: returnShipFig,
      returnCost: returnFig,
      adCost: adFig,
      landedCost: landedFig,
      totalCost: totalFig,
      feeRate: feeFig,
      marketLow: marketFig,
      feeAmount: feeAmountFig,
      listPrice: sellFig,
      contribution: contributionFig,
      breakeven: breakevenFig,
      targetPrice: targetPriceFig,
      maxAd: maxAdFig,
      targetContribution: targetFig,
    },
    verdict,
    verdictText,
    unknownFields: [...new Set(unknownFields)],
    unconfirmed,
    shippingAssumedZero,
    notes,
  };
}

module.exports = { compute, figure, round2 };
