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

const SCHEMA_VERSION = 1;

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
  // 平台佣金率（含支付通道费口径）：**只保留能上架的渠道**
  feeRates: {
    taobao: 0.06,
    jd: 0.08,
    pdd: 0.01,
    douyin: 0.05,
  },
};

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
  try {
    const raw = JSON.parse(fs.readFileSync(file(dataDir), 'utf8'));
    return {
      ...base,
      ...raw,
      global: { ...base.global, ...(raw.global || {}) },
      byPlatform: raw.byPlatform || {},
      feeRates: { ...base.feeRates, ...(raw.feeRates || {}) },
      confirmed: Array.isArray(raw.confirmed) ? raw.confirmed : [],
    };
  } catch (e) {
    return base;
  }
}

function write(patch, dataDir) {
  const current = read(dataDir);
  const next = {
    ...current,
    global: { ...current.global, ...(patch.global || {}) },
    byPlatform: { ...current.byPlatform, ...(patch.byPlatform || {}) },
    feeRates: { ...current.feeRates, ...(patch.feeRates || {}) },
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
  out.feeRate = store.feeRates[platform] != null ? store.feeRates[platform] : null;
  source.feeRate = store.feeRates[platform] != null ? 'default' : 'unknown';
  return { values: out, source, sellable: SELLABLE_PLATFORMS.includes(platform), manualPrice: MANUAL_PRICE_PLATFORMS.includes(platform) };
}

module.exports = {
  SCHEMA_VERSION,
  DEFAULT_ASSUMPTIONS,
  SELLABLE_PLATFORMS,
  MANUAL_PRICE_PLATFORMS,
  FIELDS,
  file,
  read,
  write,
  effective,
  defaultsFor,
};
