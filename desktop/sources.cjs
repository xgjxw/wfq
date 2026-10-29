'use strict';

/**
 * 货源标记库
 *
 * 红线（docs/36 §2、docs/37 G0-3）：**货源只能来自 1688**。
 * 淘宝、京东、拼多多这些是零售渠道，它们的价格是「售价参考」，不是进货成本。
 * 以前允许把任意平台标成货源，等于允许把零售价当进价算利润 —— 会算出假利润。
 *
 * 存 data/sources.json：{ "platform:itemId": { platform, itemId, title, note, markedAt } }
 */

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');

const STORE_PATH = path.join(PATHS.DATA, 'sources.json');

/** 唯一允许作为货源的平台（红线，见 docs/36 §2） */
const SOURCE_PLATFORMS = ['1688'];

function key(platform, itemId) {
  return `${platform}:${itemId}`;
}

function load() {
  let data = {};
  try {
    data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
  } catch {
    return {};
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) return {};

  // 老数据里可能有非 1688 的货源（当时允许任意平台）。读的时候跳过，
  // 不静默当成进货价用；清掉一次就不再重复告警。
  const kept = {};
  const dropped = [];
  for (const [k, v] of Object.entries(data)) {
    if (v && SOURCE_PLATFORMS.includes(v.platform)) kept[k] = v;
    else dropped.push(k);
  }
  if (dropped.length) {
    try {
      console.warn(`[sources] 跳过 ${dropped.length} 条非 1688 货源（货源只能来自 1688）：${dropped.slice(0, 5).join(', ')}`);
      save(kept);
    } catch {
      /* 写不进去也照常返回过滤后的结果 */
    }
  }
  return kept;
}

function save(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

/** 标记为货源（幂等） */
function mark(item, note = '') {
  if (!item || !item.platform || !item.itemId) return { ok: false, reason: '缺少 platform/itemId' };
  if (!SOURCE_PLATFORMS.includes(item.platform)) {
    return {
      ok: false,
      reason: `货源只能来自 1688；${item.platform} 是零售渠道，只能当售价参考`,
      code: 'platform-not-source',
    };
  }
  const store = load();
  const k = key(item.platform, item.itemId);

  // 只给了 platform/itemId 时（CLI 常见），去候选快照里补齐标题/链接/图片，
  // 否则列表里只剩 id，没法核对
  if (!item.title || !item.url) {
    try {
      // 直接读快照文件，不 require core —— 那会形成循环依赖（core → sources），
      // 拿到的模块是半成品，异常还会被静默吞掉，导致标题一直是空
      const raw = fs.readFileSync(path.join(PATHS.DATA, 'candidates-cache.json'), 'utf8');
      const snap = JSON.parse(raw);
      const hit = snap && (snap.candidates.sources || []).find(
        (c) => c.platform === item.platform && String(c.itemId) === String(item.itemId)
      );
      if (hit) {
        item = { ...hit, ...item, title: item.title || hit.title, url: item.url || hit.url, image: item.image || hit.image };
      }
    } catch {
      /* 快照不可用就保持原样 */
    }
  }
  store[k] = {
    platform: item.platform,
    itemId: String(item.itemId),
    title: item.title || store[k]?.title || '',
    url: item.url || store[k]?.url || '',
    image: item.image || store[k]?.image || '',
    note: String(note || '').trim(),
    markedAt: new Date().toISOString(),
  };
  save(store);
  return { ok: true, key: k, store };
}

/** 取消货源标记。名下的确认配对由调用方用 matches.removeBySource 清理 */
function unmark(platform, itemId) {
  const store = load();
  const k = key(platform, itemId);
  const had = k in store;
  delete store[k];
  save(store);
  return { removed: had, key: k };
}

function list() {
  return Object.values(load());
}

function has(platform, itemId) {
  return key(platform, itemId) in load();
}

function stats() {
  const rows = list();
  return { total: rows.length, path: STORE_PATH };
}

module.exports = { STORE_PATH, SOURCE_PLATFORMS, key, load, save, mark, unmark, list, has, stats };
