'use strict';

/**
 * 运费估算（一件代发口径）
 *
 * 现实约束（2026-10-29 用 3 个真实商品探测确认，见 docs/36 附录）：
 *   1688 详情页给的是 `deliveryFee.name = "TEMPLATED"` + 模板 ID + 发货地 + 重量尺寸，
 *   **但具体金额要选收货地才算得出**，页面自己也是这么写的（「选择配送地址为您计算运费及送达时间」）。
 *   所以这里绝不给一个假的确定值：
 *
 *   - 明确包邮（且收货地不在不包邮区域）→ 0，依据「1688 包邮」
 *   - 有模板但没有费率            → null + 说清「要在 1688 下单页按收货地算」
 *   - 有重量/尺寸                 → 给一个**标着「估算」的区间**，仅供参考，不进成本
 *
 * 计算口径：计费重量 = max(实重, 体积重)，体积重 = 长×宽×高(cm) ÷ 泡比。
 * 泡比默认 8000（浙江部分线路实测可低至 8000，见 1688 官方「泡货特惠」说明）。
 */

/** 常见快递首重价（元），按区域粗分。**估算用，不是报价** */
const FIRST_WEIGHT = {
  default: { base: 6, max: 10 },
  remote: { base: 12, max: 20 },
};

/** 偏远地区（估算要加价的地方） */
const REMOTE_PROVINCES = ['新疆', '西藏', '青海', '内蒙古', '宁夏', '海南'];

/** 泡比：体积重 = L×W×H(cm) / 泡比 */
const VOLUME_DIVISOR = 8000;

/** 首重（kg）与续重单价（元/kg，估算） */
const FIRST_KG = 1;
const CONTINUED_PER_KG = 4;

function volumetricWeight(dims) {
  if (!dims) return null;
  const l = Number(dims.length);
  const w = Number(dims.width);
  const h = Number(dims.height);
  if (![l, w, h].every((n) => Number.isFinite(n) && n > 0)) return null;
  return Number(((l * w * h) / VOLUME_DIVISOR).toFixed(2));
}

/**
 * 算一件寄到某个省份的运费。
 *
 * @param {object|null} dropship `detailPlatform('1688', id).dropship`
 * @param {{province?: string}} opts
 * @returns {{status:'free'|'estimate'|'unknown', amount:number|null, estimate:{low:number,high:number}|null, basis:string, detail:object}}
 */
function computeFreight(dropship, opts = {}) {
  const province = String(opts.province || '').trim();
  const d = dropship || null;

  if (!d) {
    return { status: 'unknown', amount: null, estimate: null, basis: '还没抓到 1688 详情', detail: {} };
  }

  // 1) 明确包邮
  if (d.freePostage === true) {
    return { status: 'free', amount: 0, estimate: null, basis: '1688 详情显示包邮（运费已含在代发价里）', detail: {} };
  }

  const realWeight = Number(d.unitWeightKg) > 0 ? Number(d.unitWeightKg) : null;
  const volume = volumetricWeight(d.dims);
  const chargeable = realWeight != null || volume != null ? Math.max(realWeight || 0, volume || 0) : null;

  const detail = {
    realWeightKg: realWeight,
    volumetricKg: volume,
    chargeableKg: chargeable == null ? null : Number(chargeable.toFixed(2)),
    shipFrom: d.shipFrom || '',
    freightMode: d.freightMode || '',
    freightTemplateId: d.freightTemplateId || null,
  };

  // 2) 有模板但拿不到费率：老实说算不出
  if (d.hasFreightTemplate !== false || d.freightMode === 'TEMPLATED') {
    // 能估就给个区间（标清楚是估算），但不能当成本用
    if (chargeable != null && chargeable > 0) {
      const remote = REMOTE_PROVINCES.some((p) => (province ? province.includes(p) : false));
      const band = remote ? FIRST_WEIGHT.remote : FIRST_WEIGHT.default;
      const extra = Math.max(0, chargeable - FIRST_KG) * CONTINUED_PER_KG;
      const low = Number((band.base + extra * 0.8).toFixed(0));
      const high = Number((band.max + extra * 1.2).toFixed(0));
      return {
        status: 'estimate',
        amount: null,
        estimate: { low, high },
        basis: `运费要按 1688 运费模板 + 收货地（${province || '未设'}）才算得出；按计费重 ${detail.chargeableKg}kg 粗估 ¥${low}–${high}${remote ? '（偏远地区）' : ''}`,
        detail,
      };
    }
    return {
      status: 'unknown',
      amount: null,
      estimate: null,
      basis: '运费要按 1688 运费模板 + 收货地才算得出，页面没给重量/尺寸，连估算都做不了',
      detail,
    };
  }

  // 3) 没有模板也没有包邮标记
  return {
    status: 'unknown',
    amount: null,
    estimate: null,
    basis: '1688 详情没给包邮标记，也没运费模板，运费要自己确认',
    detail,
  };
}

module.exports = { computeFreight, volumetricWeight, REMOTE_PROVINCES, VOLUME_DIVISOR, FIRST_KG, CONTINUED_PER_KG };
