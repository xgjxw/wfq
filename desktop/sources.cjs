'use strict';

/**
 * 货源标记库
 *
 * 「货源」不是平台角色，而是**人工指定**的：同一条商品可以是某个 1688 offer，
 * 也可以是别的平台的便宜货。1688 内部同样可能撞同款 —— 所以不能用
 * 「platform === '1688'」来判定谁是货源。
 *
 * 存 data/sources.json：{ "platform:itemId": { platform, itemId, title, note, markedAt } }
 */

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');

const STORE_PATH = path.join(PATHS.ROOT, 'data', 'sources.json');

function key(platform, itemId) {
  return `${platform}:${itemId}`;
}

function load() {
  try {
    const data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function save(store) {
  fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
  fs.writeFileSync(STORE_PATH, JSON.stringify(store, null, 2), 'utf8');
}

/** 标记为货源（幂等） */
function mark(item, note = '') {
  if (!item || !item.platform || !item.itemId) return { ok: false, reason: '缺少 platform/itemId' };
  const store = load();
  const k = key(item.platform, item.itemId);

  // 只给了 platform/itemId 时（CLI 常见），去候选快照里补齐标题/链接/图片，
  // 否则列表里只剩 id，没法核对
  if (!item.title || !item.url) {
    try {
      // 直接读快照文件，不 require core —— 那会形成循环依赖（core → sources），
      // 拿到的模块是半成品，异常还会被静默吞掉，导致标题一直是空
      const raw = fs.readFileSync(path.join(PATHS.ROOT, 'data', 'candidates-cache.json'), 'utf8');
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

module.exports = { STORE_PATH, key, load, save, mark, unmark, list, has, stats };
