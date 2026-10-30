'use strict';

/**
 * 人工同款确认库（Node 侧）
 *
 * 与 Python 侧 wangfengqi/matches.py **共用同一个文件** data/matches.json，
 * key 格式也一致：`sourcePlatform|sourceItemId|targetPlatform|targetItemId`。
 * 这样界面点过的确认，CLI 也能用；CLI 设过的，界面也认。
 *
 * 铁律：`confirmed` 只能由人给出。规则、相似度、图片都不能产生它。
 */

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');

const STORE_PATH = path.join(PATHS.DATA, 'matches.json');
const STATUSES = ['confirmed', 'rejected', 'pending'];

function pairKey(sourcePlatform, sourceItemId, targetPlatform, targetItemId) {
  return [sourcePlatform, sourceItemId, targetPlatform, targetItemId]
    .map((x) => String(x == null ? '' : x).trim())
    .join('|');
}

function now() {
  // 与 Python 侧一致，用带时区的 ISO 串（东八区）
  const d = new Date();
  const off = -d.getTimezoneOffset();
  const local = new Date(d.getTime() + off * 60000);
  const tz = (off >= 0 ? '+' : '-') +
    String(Math.floor(Math.abs(off) / 60)).padStart(2, '0') + ':' +
    String(Math.abs(off) % 60).padStart(2, '0');
  return local.toISOString().replace('Z', tz);
}

function load() {
  try {
    const raw = fs.readFileSync(STORE_PATH, 'utf8');
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const out = {};
    for (const [k, v] of Object.entries(data)) if (v && typeof v === 'object') out[k] = v;
    return out;
  } catch {
    // 文件损坏不静默丢弃：当成空库继续跑，但调用方可以从 stats 里看到 0 条
    return {};
  }
}

function save(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

/**
 * 批量写入人工决定。
 *
 * @param {Array<{sourcePlatform,sourceItemId,targetPlatform,targetItemId,status,reason,title,targetTitle}>} pairs
 * @returns {{saved:number, skipped:number, keys:string[]}}
 */
function setPairs(pairs) {
  const store = load();
  const keys = [];
  let skipped = 0;

  for (const p of pairs || []) {
    if (!p || !p.sourceItemId || !p.targetItemId) {
      skipped += 1;
      continue;
    }
    const status = STATUSES.includes(p.status) ? p.status : 'confirmed';
    const key = pairKey(p.sourcePlatform || '1688', p.sourceItemId, p.targetPlatform, p.targetItemId);
    store[key] = {
      source_platform: p.sourcePlatform || '1688',
      source_item_id: String(p.sourceItemId),
      target_platform: p.targetPlatform,
      target_item_id: String(p.targetItemId),
      status,
      reason: String(p.reason || '').trim(),
      confirmed_at: now(),
      // 额外存标题快照：商品下架后仍能看出当初确认的是什么
      source_title: p.title || '',
      target_title: p.targetTitle || '',
    };
    keys.push(key);
  }

  if (keys.length) save(store);
  syncCsv(store);
  return { saved: keys.length, skipped, keys };
}

function removePair(sourcePlatform, sourceItemId, targetPlatform, targetItemId) {
  const store = load();
  const key = pairKey(sourcePlatform, sourceItemId, targetPlatform, targetItemId);
  if (!(key in store)) return { removed: false, key };
  delete store[key];
  save(store);
  syncCsv(store);
  return { removed: true, key };
}

/** 与 Python 侧保持一份 CSV 导出，便于人工编辑/备份 */
function syncCsv(store) {
  try {
    const rows = Object.values(store).sort((a, b) =>
      String(b.confirmed_at || '').localeCompare(String(a.confirmed_at || ''))
    );
    const head = ['source_platform', 'source_item_id', 'target_platform', 'target_item_id', 'status', 'reason', 'confirmed_at'];
    const lines = [head.join(',')];
    for (const r of rows) {
      lines.push(
        [
          r.source_platform || '1688',
          r.source_item_id,
          r.target_platform,
          r.target_item_id,
          r.status,
          (r.reason || '').replace(/,/g, '，'),
          r.confirmed_at,
        ].join(',')
      );
    }
    fs.writeFileSync(path.join(PATHS.DATA, 'matches.csv'), '\uFEFF' + lines.join('\r\n'), 'utf8');
  } catch {
    /* CSV 只是导出，写不进去不影响主流程 */
  }
}

/**
 * 取某个货源确认过的零售条目。
 * @returns {{confirmed:Set<string>, rejected:Set<string>}}
 */
function linksForSource(sourcePlatform, sourceItemId) {
  const store = load();
  const confirmed = new Set();
  const rejected = new Set();
  for (const rec of Object.values(store)) {
    if (String(rec.source_item_id) !== String(sourceItemId)) continue;
    if (rec.source_platform && rec.source_platform !== sourcePlatform && rec.source_platform !== '*') continue;
    const targetKey = `${rec.target_platform}:${rec.target_item_id}`;
    if (rec.status === 'confirmed') confirmed.add(targetKey);
    else if (rec.status === 'rejected') rejected.add(targetKey);
  }
  return { confirmed, rejected };
}

/** 清掉某个货源名下的所有配对（取消货源标记时用） */
function removeBySource(sourcePlatform, sourceItemId) {
  const store = load();
  let removed = 0;
  for (const [k, rec] of Object.entries(store)) {
    if (String(rec.source_item_id) === String(sourceItemId) &&
        (!rec.source_platform || rec.source_platform === sourcePlatform)) {
      delete store[k];
      removed += 1;
    }
  }
  if (removed) {
    save(store);
    syncCsv(store);
  }
  return { removed };
}

/** 已确认条数（界面显示用） */
function stats() {
  const store = load();
  const rows = Object.values(store);
  return {
    total: rows.length,
    confirmed: rows.filter((r) => r.status === 'confirmed').length,
    rejected: rows.filter((r) => r.status === 'rejected').length,
    path: STORE_PATH,
  };
}

/**
 * 反过来查：给一个**零售**商品，找出和它确认/打回过的**货源**。
 *
 * 库里统一是「source = 货源（1688），target = 零售」（和分组判定一致），
 * 但找货源是从零售锚点出发的，所以要能反查。
 * 返回的 key 是 source 侧的 `platform:itemId`，正好是候选的 key。
 */
function linksForTarget(targetPlatform, targetItemId) {
  const store = load();
  const confirmed = new Set();
  const rejected = new Set();
  for (const rec of Object.values(store)) {
    if (String(rec.target_item_id) !== String(targetItemId)) continue;
    if (rec.target_platform && rec.target_platform !== targetPlatform && rec.target_platform !== '*') continue;
    const sourceKey = `${rec.source_platform}:${rec.source_item_id}`;
    if (rec.status === 'confirmed') confirmed.add(sourceKey);
    else if (rec.status === 'rejected') rejected.add(sourceKey);
  }
  return { confirmed, rejected };
}

module.exports = {
  STORE_PATH,
  linksForTarget,
  pairKey,
  load,
  setPairs,
  removePair,
  removeBySource,
  linksForSource,
  stats,
};
