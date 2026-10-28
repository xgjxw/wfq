/**
 * 快照条目归一化（V2 数据契约）
 *
 * 计划 docs/32 §3.1 / §3.4：
 *   1. 新快照写 v2 字段（shapeItem 负责）；
 *   2. **旧文件不改写**，读的时候统一过 normalizeSnapshotItem；
 *   3. 旧数据里存在两种形态，必须都认：
 *        - 原始提取器形态：price_text / list_price_text / price_signal / id / image_url
 *        - 加工后形态：    priceRaw / listPriceRaw / signals / itemId / image
 *      实测 93 份快照里 1142 条只有 price_text、278 条只有 priceRaw，没有一条同时有。
 *
 * 归一化只**推导**不落盘：价格口径一律由 price_parse 这一个实现算出来，
 * 不许在这里另写一套字符串解析。
 */
'use strict';

const fs = require('fs');
const priceParse = require('./price_parse.cjs');
const imageHash = require('./image_hash.cjs');

const SCHEMA_VERSION = 2;

let hashCache = null;
function loadHashCache() {
  if (hashCache) return hashCache;
  hashCache = new Map();
  try {
    const raw = JSON.parse(fs.readFileSync(imageHash.cachePath, 'utf8'));
    for (const [url, entry] of Object.entries(raw || {})) {
      if (entry && entry.dhash) hashCache.set(url, entry.dhash);
    }
  } catch (e) {
    // 缓存缺失/损坏都不阻塞读取
  }
  return hashCache;
}

/** 两种形态的价格文本取一个 */
function priceTextOf(item) {
  if (!item) return null;
  if (item.price_text !== undefined && item.price_text !== null) return item.price_text;
  if (item.priceRaw !== undefined && item.priceRaw !== null) return item.priceRaw;
  return null;
}

function listTextOf(item) {
  if (!item) return null;
  if (item.list_price_text !== undefined && item.list_price_text !== null) return item.list_price_text;
  if (item.listPriceRaw !== undefined && item.listPriceRaw !== null) return item.listPriceRaw;
  return null;
}

function signalsOf(item) {
  if (!item) return [];
  if (Array.isArray(item.signals)) return item.signals.filter(Boolean);
  if (item.price_signal) return [item.price_signal];
  return [];
}

function itemIdOf(item) {
  if (!item) return null;
  return item.itemId != null ? item.itemId : item.id != null ? item.id : null;
}

function imageOf(item) {
  if (!item) return null;
  return item.image || item.image_url || null;
}

/**
 * 归一化单个商品条目。已有字段全部保留（界面和 CLI 依赖），只补 v2 字段。
 *
 * @param {object} item 原始或已加工的条目
 * @param {{platform?:string, hashes?:Map<string,string>}} ctx
 * @returns {object} 带 v2 字段的条目
 */
function normalizeSnapshotItem(item, ctx = {}) {
  if (!item || typeof item !== 'object') return item;

  const priceText = priceTextOf(item);
  const listText = listTextOf(item);
  const signals = signalsOf(item);
  const image = imageOf(item);

  let parsed = null;
  if (priceText != null && String(priceText).trim() !== '') {
    parsed = priceParse.parseItemPrice(priceText, { rawListPrice: listText || undefined, signals });
  }

  // 已经加工过、没有原文的条目：沿用 price.value，只在区间价上做区分
  let priceBasis;
  let comparablePrice = null;
  let finalPrice = null;
  let conditions = [];
  if (parsed) {
    priceBasis = parsed.priceBasis;
    comparablePrice = parsed.comparablePrice;
    finalPrice = parsed.finalPrice;
    conditions = parsed.conditions;
  } else {
    const value = item.price && typeof item.price.value === 'number' ? item.price.value : null;
    const kind = (item.price && item.price.kind) || item.priceKind || null;
    if (value == null) priceBasis = 'unknown';
    else if (kind === 'ranged' || kind === 'range') priceBasis = 'range';
    else if (Array.isArray(item.conditions) && item.conditions.length) priceBasis = 'conditional';
    else priceBasis = 'plain';

    comparablePrice = priceBasis === 'plain' ? value : null;
    finalPrice = priceBasis === 'conditional' ? value : null;
    conditions = Array.isArray(item.conditions) ? item.conditions : [];
  }

  // 主图 hash：优先用调用方传进来的（保存时刚算好的），否则查本地缓存
  let hash = null;
  if (image) {
    if (ctx.hashes && ctx.hashes.has && ctx.hashes.has(image)) {
      const v = ctx.hashes.get(image);
      hash = (v && typeof v === 'object' ? v.dhash : v) || null;
    }
    if (!hash) hash = loadHashCache().get(image) || null;
  }

  return {
    ...item,
    itemId: itemIdOf(item),
    platform: ctx.platform || item.platform || null,
    price: item.price || (parsed ? { ...parsed.price, list: parsed.price.list } : null),
    priceBasis,
    comparablePrice,
    finalPrice,
    listPrice: parsed ? parsed.listPrice : item.listPrice != null ? item.listPrice : null,
    conditions,
    listPriceRaw: parsed ? parsed.listPriceRaw : listText || item.listPriceRaw || null,
    signalRaw: parsed ? parsed.signalRaw : signals.length ? signals.join(' ') : null,
    imageId: image ? imageHash.imageId(image) : null,
    imageHash: hash,
  };
}

/**
 * 归一化整份快照。v1 快照也能读，读出来带 schemaVersion: 2。
 *
 * @param {object} payload searches/<id>.json 的内容
 * @returns {object} 归一化后的快照
 */
function normalizeSnapshot(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const results = Array.isArray(payload.results)
    ? payload.results.map((r) => {
        // 新快照同时存了 items（原始）和 shaped（已加工），优先用 shaped：
        // 它是 shapeItem 的产物，口径已经算好，归一化是幂等的。
        const source = Array.isArray(r.shaped) && r.shaped.length ? r.shaped : r.items;
        return {
          ...r,
          items: Array.isArray(source)
            ? source.map((it) => normalizeSnapshotItem(it, { platform: r.platform }))
            : [],
        };
      })
    : [];

  return {
    ...payload,
    schemaVersion: SCHEMA_VERSION,
    source: payload.source || 'search',
    normalizedFrom: payload.schemaVersion || 1,
    results,
  };
}

/** 一个条目是否「有可比价」——统计与验收都用它，避免各处自行判断 */
function hasComparable(item) {
  return typeof item.comparablePrice === 'number' && Number.isFinite(item.comparablePrice);
}

module.exports = {
  SCHEMA_VERSION,
  normalizeSnapshotItem,
  normalizeSnapshot,
  hasComparable,
  priceTextOf,
  listTextOf,
  signalsOf,
};
