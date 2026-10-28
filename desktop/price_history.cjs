/**
 * 价格历史（docs/32 §3.3）
 *
 * 文件：PATHS.DATA/price-history/<platform>/<itemId>.ndjson
 * 一行一个采样点，**只追加不改写**。
 *
 * 两条硬规则：
 *   1. 刷新时商品没出现在结果里 → 写一行 inResults: false，价格字段全为 null，
 *      **不能沿用上一次的价格**（否则曲线会平出一段假的稳定期）。
 *   2. 回灌必须幂等：同一条快照重复导入不产生重复采样点。
 *      幂等键 = observedAt + source + snapshotId。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');

const PRICE_FIELDS = ['comparablePrice', 'finalPrice', 'listPrice'];

// 每个文件的已写入 key 集合（惰性读一次）。回灌要幂等，只比最后一行不够——
// 重复导入同一批快照时，顺序可能和当初写盘顺序不同。
const fileKeys = new Map();

function keysOf(file) {
  if (fileKeys.has(file)) return fileKeys.get(file);
  const set = new Set();
  try {
    for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const p = JSON.parse(line);
        set.add(sampleKey(p));
      } catch (e) {
        // 坏行忽略
      }
    }
  } catch (e) {
    // 文件不存在
  }
  fileKeys.set(file, set);
  return set;
}

function rootDir(dataDir) {
  return path.join(dataDir || PATHS.DATA, 'price-history');
}

function safePart(s) {
  return String(s == null ? '' : s).replace(/[^\w.一-龥-]/g, '_').slice(0, 80);
}

function fileFor(platform, itemId, dataDir) {
  return path.join(rootDir(dataDir), safePart(platform), safePart(itemId) + '.ndjson');
}

function sampleKey(point) {
  return [point.observedAt || '', point.source || '', point.snapshotId || ''].join('|');
}

/**
 * 追加一个采样点。
 * @param {{platform:string, itemId:string|number, observedAt:string, source?:string,
 *          snapshotId?:string, inResults?:boolean, priceBasis?:string,
 *          comparablePrice?:number|null, finalPrice?:number|null, listPrice?:number|null,
 *          conditions?:string[], priceRaw?:string|null, url?:string|null, title?:string}} point
 * @returns {{written:boolean, skipped?:string, file:string}}
 */
function appendPoint(point, opts = {}) {
  if (!point || !point.platform || point.itemId == null) throw new Error('采样点需要 platform 和 itemId');
  const file = fileFor(point.platform, point.itemId, opts.dataDir);

  const inResults = point.inResults !== false;
  const clean = {
    observedAt: point.observedAt || new Date().toISOString(),
    source: point.source || 'search',
    snapshotId: point.snapshotId || null,
    inResults,
    priceBasis: inResults ? point.priceBasis || 'unknown' : 'unknown',
    comparablePrice: inResults ? numOrNull(point.comparablePrice) : null,
    finalPrice: inResults ? numOrNull(point.finalPrice) : null,
    listPrice: inResults ? numOrNull(point.listPrice) : null,
    conditions: Array.isArray(point.conditions) ? point.conditions : [],
    priceRaw: point.priceRaw != null ? String(point.priceRaw) : null,
    url: point.url != null ? String(point.url) : null,
    title: point.title != null ? String(point.title) : null,
  };

  // 口径互斥：条件价不得写可比价，可比价不得写到手价（调用方传错也拦住）
  clean.comparablePrice = clean.priceBasis === 'plain' ? numOrNull(clean.comparablePrice) : null;
  clean.finalPrice = clean.priceBasis === 'conditional' ? numOrNull(clean.finalPrice) : null;
  clean.listPrice = numOrNull(clean.listPrice);

  // 没出现在结果里：价格必须全空，不能沿用上一次
  if (!inResults) {
    for (const f of PRICE_FIELDS) clean[f] = null;
  }

  const key = sampleKey(clean);
  // seen 必须带上文件：同一份快照里不同商品是不同采样点
  const seenKey = file + '|' + key;
  if (keysOf(file).has(key)) return { written: false, skipped: 'duplicate', file };
  if (opts.seen && opts.seen.has(seenKey)) return { written: false, skipped: 'duplicate', file };

  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify(clean) + '\n', 'utf8');
  keysOf(file).add(key);
  if (opts.seen) opts.seen.add(seenKey);
  return { written: true, file };
}

function numOrNull(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/** 读某个商品的历史序列（按时间升序） */
function series(platform, itemId, opts = {}) {
  const file = fileFor(platform, itemId, opts.dataDir);
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean);
  } catch (e) {
    return [];
  }
  const points = [];
  for (const line of lines) {
    try {
      points.push(JSON.parse(line));
    } catch (e) {
      // 坏行跳过，不阻塞曲线
    }
  }
  return points.sort((a, b) => String(a.observedAt).localeCompare(String(b.observedAt)));
}

/** 采样天数（按自然日去重）与是否有可比价序列 */
function seriesStats(platform, itemId, opts = {}) {
  const points = series(platform, itemId, opts);
  const days = new Set(points.map((p) => String(p.observedAt).slice(0, 10)));
  const comparable = points.filter((p) => typeof p.comparablePrice === 'number');
  return {
    points: points.length,
    days: days.size,
    comparablePoints: comparable.length,
    firstAt: points.length ? points[0].observedAt : null,
    lastAt: points.length ? points[points.length - 1].observedAt : null,
    min: comparable.length ? Math.min(...comparable.map((p) => p.comparablePrice)) : null,
    max: comparable.length ? Math.max(...comparable.map((p) => p.comparablePrice)) : null,
  };
}

/** 已有哪些商品的历史文件（迁移与自检用） */
function listKeys(opts = {}) {
  const root = rootDir(opts.dataDir);
  const out = [];
  let platforms = [];
  try {
    platforms = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch (e) {
    return out;
  }
  for (const platform of platforms) {
    const dir = path.join(root, platform);
    for (const f of fs.readdirSync(dir)) {
      if (!f.endsWith('.ndjson')) continue;
      out.push({ platform, itemId: f.replace(/\.ndjson$/, '') });
    }
  }
  return out;
}

module.exports = {
  PRICE_FIELDS,
  fileFor,
  rootDir,
  appendPoint,
  series,
  seriesStats,
  listKeys,
};
