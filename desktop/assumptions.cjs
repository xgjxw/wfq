/**
 * 测算假设值（docs/32 §4 迭代 4 第 2、6 条）
 *
 * 为什么单独一个文件：这些数字**不是**平台公布的，是用户自己的经营参数。
 * 所以要按平台记住、要说清来源（你填的 / 默认值 / 页面原文），
 * 不能让界面上出现一个"看起来像事实"的数字。
 *
 * 文件：PATHS.DATA/assumptions.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');

// v2：feeRates 从裸数字改成 { rate, verified, parts[] }（docs/37 G0-4）
const SCHEMA_VERSION = 2;

/**
 * 默认值：都能改。**标注 confirmed:false** 表示这是系统给的，不是用户确认过的，
 * 界面上要醒目提示（计划 §4 迭代4 第 4 条）。
 */
const DEFAULT_ASSUMPTIONS = {
  /**
   * 一件代发：每单运费
   *
   * 默认 0（供应商直发、运费通常已经含在货源价里）。
   * 这条以前是 6，但那是「怕把未知当 0」的防呆值，反而让代发用户看到凭空的 6 元。
   * 现在的防呆改成：默认值一律在界面上标「未确认」，结论里也会说明「按运费 0 计算」。
   * 如果你的代发要自己贴运费，点一下改成实际数字，会按平台记住。
   */
  dropshipShipping: 0,
  // 自备货发货运费（按件）
  stockShipping: 5,
  // 包装成本（按件）
  packaging: 1,
  // 退货率（按件计提）
  returnRate: 0.07,
  // 退货运费（买家退货时你承担的那部分，按次）
  returnShipping: 8,
  // 单件获客成本（推广费摊到每单）
  adCostPerUnit: 3,
  // 目标单件贡献（低于它就算"勉强"）
  targetContribution: 5,
  /**
   * 平台佣金率（含支付通道费口径）：**只保留能上架的渠道**
   *
   * 每条是 { rate, verified, parts[] }：
   *   rate     最终参与计算的总费率（null = 没有口径，不算）
   *   verified 有没有一手来源核实过；false 时测算结论旁边要出黄条提醒
   *   parts    费率明细（每项带来源链接和核实日期），点开能看「这 1.2% 是怎么来的」
   *
   * 为什么不是裸数字：以前淘宝写死 6%，算出来的贡献凭空少 4.8 个点，
   * 而且界面上没有任何依据可查 —— 用户无从判断这个数对不对。
   */
  feeRates: {
    taobao: {
      rate: 0.012,
      verified: true,
      parts: [
        {
          name: '基础软件服务费',
          rate: 0.006,
          source: 'https://www.sohu.com/a/838902406_121814835',
          verifiedAt: '2026-10-29',
          note: '年确收成交额 ≤12 万全额返还；单笔子订单封顶 60 元（政策至 2026-11-30）',
        },
        {
          name: '支付手续费',
          rate: 0.006,
          source: 'https://help.alipay.com',
          verifiedAt: '2026-10-29',
          note: '支付宝标准费率约 0.6%；花呗/信用卡分期更高，按自己的实际算',
        },
      ],
    },
    tmall: {
      rate: null,
      verified: false,
      parts: [
        { name: '基础软件服务费', rate: 0.006, source: 'https://www.sohu.com/a/838902406_121814835', verifiedAt: '2026-10-29', note: '同淘宝' },
        { name: '支付手续费', rate: 0.006, source: 'https://help.alipay.com', verifiedAt: '2026-10-29', note: '同淘宝' },
        { name: '类目软件服务费', rate: null, source: '', verifiedAt: '', note: '按类目不同（一般 2%~5%），你填实际数字' },
      ],
    },
    jd: { rate: 0.08, verified: false, parts: [] },
    pdd: { rate: 0.01, verified: false, parts: [] },
    douyin: { rate: 0.05, verified: false, parts: [] },
  },
};

/** 老文件里的淘宝默认值（v1 时代写死 6%，没有任何来源） */
const LEGACY_TAOBAO_RATE = 0.06;

/**
 * 把 feeRates 统一成 v2 形状。
 *
 * 老文件存的是裸数字（taobao: 0.06）。淘宝那个 0.06 是旧默认值，不是用户填的，
 * 所以要换成新的 1.2%；其它平台如果是裸数字，当成「用户自己填的」（verified）。
 */
function normalizeFeeRates(raw) {
  const out = {};
  const src = raw && typeof raw === 'object' ? raw : {};
  let changed = false;

  for (const [id, def] of Object.entries(DEFAULT_ASSUMPTIONS.feeRates)) {
    const v = src[id];
    if (typeof v === 'number') {
      changed = true;
      if (id === 'taobao' && Math.abs(v - LEGACY_TAOBAO_RATE) < 1e-9) {
        out[id] = { ...def, migratedFrom: v, migratedNote: '旧默认 6% 无来源，已换成 1.2%（0.6% 基础软件服务费 + 0.6% 支付手续费）' };
      } else {
        out[id] = { rate: v, verified: true, parts: [] };
      }
    } else if (v && typeof v === 'object') {
      out[id] = { ...def, ...v };
    } else {
      out[id] = { ...def };
    }
  }

  // 用户自己加的平台（理论上没有，但别丢）
  for (const [id, v] of Object.entries(src)) {
    if (id in out) continue;
    changed = true;
    out[id] = typeof v === 'number' ? { rate: v, verified: true, parts: [] } : v;
  }
  return { feeRates: out, changed };
}

/** 写进来的一条费率：数字当成「用户填的（已确认）」，对象原样保留 */
function normalizeFeeRateInput(v) {
  if (typeof v === 'number') return { rate: v, verified: true, parts: [] };
  if (v && typeof v === 'object') return { ...v, verified: v.verified !== false };
  return v;
}

/** 取费率数字，兼容裸数字与对象两种形状 */
function rateOf(feeRates, platform) {
  const v = feeRates ? feeRates[platform] : null;
  if (typeof v === 'number') return v;
  if (v && typeof v === 'object' && typeof v.rate === 'number') return v.rate;
  return null;
}

/** 能上架的渠道（拼多多/抖音默认"手动填价"，不算佣金自动推） */
const SELLABLE_PLATFORMS = ['taobao', 'jd', 'pdd', 'douyin'];
const MANUAL_PRICE_PLATFORMS = ['pdd', 'douyin'];

const FIELDS = ['dropshipShipping', 'stockShipping', 'packaging', 'returnRate', 'returnShipping', 'adCostPerUnit', 'targetContribution'];

function file(dataDir) {
  return path.join(dataDir || PATHS.DATA, 'assumptions.json');
}

function defaultsFor() {
  return {
    schemaVersion: SCHEMA_VERSION,
    global: Object.fromEntries(FIELDS.map((f) => [f, DEFAULT_ASSUMPTIONS[f]])),
    // 用户确认过的字段（键名同上）；不在这个集合里的就是"默认值"
    confirmed: [],
    byPlatform: {},
    feeRates: { ...DEFAULT_ASSUMPTIONS.feeRates },
    updatedAt: null,
  };
}

function read(dataDir) {
  const base = defaultsFor();
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file(dataDir), 'utf8'));
  } catch {
    return base;
  }
  const normalized = normalizeFeeRates(raw.feeRates);
  const store = {
    ...base,
    ...raw,
    schemaVersion: SCHEMA_VERSION,
    global: { ...base.global, ...(raw.global || {}) },
    byPlatform: raw.byPlatform || {},
    feeRates: normalized.feeRates,
    confirmed: Array.isArray(raw.confirmed) ? raw.confirmed : [],
  };
  // 老文件里的裸数字只迁移一次，避免每次读都重算、也避免用户看不出改过
  if (normalized.changed || raw.schemaVersion !== SCHEMA_VERSION) {
    try {
      fs.writeFileSync(file(dataDir), JSON.stringify(store, null, 2), 'utf8');
    } catch {
      /* 写不进去也照常返回迁移后的内存值 */
    }
  }
  return store;
}

function write(patch, dataDir) {
  const current = read(dataDir);
  const next = {
    ...current,
    global: { ...current.global, ...(patch.global || {}) },
    byPlatform: { ...current.byPlatform, ...(patch.byPlatform || {}) },
    feeRates: {
      ...current.feeRates,
      ...Object.fromEntries(
        Object.entries(patch.feeRates || {}).map(([id, v]) => [id, normalizeFeeRateInput(v)])
      ),
    },
    confirmed: Array.isArray(patch.confirmed) ? patch.confirmed : current.confirmed,
    updatedAt: new Date().toISOString(),
  };
  // 用户填过的字段自动进 confirmed，不用界面另外标记
  const touched = Object.keys(patch.global || {});
  if (touched.length) next.confirmed = [...new Set([...current.confirmed, ...touched])];

  const target = file(dataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/**
 * 取某个平台生效的参数（平台覆盖 > 全局 > 默认），
 * 并给每个值标上来源：user（用户填的）/ default（系统默认，需醒目）
 */
function effective(platform, dataDir) {
  const store = read(dataDir);
  const override = (store.byPlatform && store.byPlatform[platform]) || {};
  const out = {};
  const source = {};

  for (const f of FIELDS) {
    if (override[f] != null) {
      out[f] = override[f];
      source[f] = 'user';
    } else if (store.global[f] != null) {
      out[f] = store.global[f];
      source[f] = store.confirmed.includes(f) ? 'user' : 'default';
    } else {
      out[f] = DEFAULT_ASSUMPTIONS[f];
      source[f] = 'default';
    }
  }

  out.mode = platform && store.byPlatform && store.byPlatform[platform] && store.byPlatform[platform].mode ? store.byPlatform[platform].mode : 'dropship';
  const fee = store.feeRates[platform];
  out.feeRate = rateOf(store.feeRates, platform);
  out.feeRateVerified = Boolean(fee && typeof fee === 'object' && fee.verified);
  out.feeRateParts = (fee && typeof fee === 'object' && Array.isArray(fee.parts)) ? fee.parts : [];
  source.feeRate = out.feeRate == null ? 'unknown' : out.feeRateVerified ? 'verified' : 'unverified';
  return { values: out, source, sellable: SELLABLE_PLATFORMS.includes(platform), manualPrice: MANUAL_PRICE_PLATFORMS.includes(platform) };
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_ASSUMPTIONS,
  normalizeFeeRates,
  normalizeFeeRateInput,
  rateOf,
  SELLABLE_PLATFORMS,
  MANUAL_PRICE_PLATFORMS,
  FIELDS,
  file,
  read,
  write,
  effective,
  defaultsFor,
};
