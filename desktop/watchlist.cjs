/**
 * 关注清单（docs/32 §3.2）
 *
 * 文件：PATHS.DATA/watchlist.json
 * 一个商品一条，key = `platform:itemId`，唯一。
 * keyword 是「加关注时所在的搜索词」——刷新时按 (platform, keyword) 归并成一次搜索，
 * 不会按商品逐个搜（1688 配额按请求次数算）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');

const SCHEMA_VERSION = 1;
const SOFT_LIMIT = 50; // 计划 §6：关注清单控制在 30–50 个

function filePath(dataDir) {
  return path.join(dataDir || PATHS.DATA, 'watchlist.json');
}

function keyOf(platform, itemId) {
  return `${platform}:${itemId}`;
}

function parseKey(key) {
  const s = String(key || '');
  const i = s.indexOf(':');
  if (i <= 0) return { platform: null, itemId: null };
  return { platform: s.slice(0, i), itemId: s.slice(i + 1) };
}

function read(dataDir) {
  const file = filePath(dataDir);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const items = Array.isArray(raw.items) ? raw.items : [];
    return { schemaVersion: raw.schemaVersion || SCHEMA_VERSION, items };
  } catch (e) {
    return { schemaVersion: SCHEMA_VERSION, items: [] };
  }
}

function write(payload, dataDir) {
  const file = filePath(dataDir);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify(payload, null, 2);
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, body, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    // Windows 上 rename 覆盖已存在的文件偶发 EPERM：退化为直接写
    try { fs.unlinkSync(tmp); } catch (e2) { /* ignore */ }
    fs.writeFileSync(file, body, 'utf8');
  }
  return payload;
}

/**
 * 加关注。同一个 key 重复加是「更新」（保留原 addedAt 与 groupId）。
 *
 * @param {{platform:string, itemId:string|number, title?:string, url?:string, image?:string,
 *          imageHash?:string, keyword?:string, note?:string}} input
 */
function add(input, opts = {}) {
  const platform = String(input.platform || '').trim();
  const itemId = input.itemId != null ? String(input.itemId) : '';
  if (!platform || !itemId) throw new Error('加关注需要 platform 和 itemId');

  const store = read(opts.dataDir);
  const key = keyOf(platform, itemId);
  const now = new Date().toISOString();
  const idx = store.items.findIndex((it) => it.key === key);
  const base = idx >= 0 ? store.items[idx] : { key, addedAt: now, groupId: null, note: '' };

  const next = {
    ...base,
    key,
    platform,
    itemId,
    title: input.title != null ? String(input.title) : base.title || '',
    url: input.url != null ? String(input.url) : base.url || '',
    image: input.image != null ? String(input.image) : base.image || '',
    imageHash: input.imageHash != null ? String(input.imageHash) : base.imageHash || null,
    keyword: input.keyword != null ? String(input.keyword).trim() : base.keyword || '',
    updatedAt: now,
  };
  if (input.note != null) next.note = String(input.note);

  if (idx >= 0) store.items[idx] = next;
  else store.items.push(next);

  write({ schemaVersion: SCHEMA_VERSION, items: store.items }, opts.dataDir);
  return { item: next, created: idx < 0, count: store.items.length, overLimit: store.items.length > SOFT_LIMIT };
}

/** 取消关注，返回是否真的删掉了 */
function remove(key, opts = {}) {
  const store = read(opts.dataDir);
  const before = store.items.length;
  store.items = store.items.filter((it) => it.key !== key);
  if (store.items.length !== before) write({ schemaVersion: SCHEMA_VERSION, items: store.items }, opts.dataDir);
  return { removed: before - store.items.length, count: store.items.length };
}

function findByKey(key, opts = {}) {
  return read(opts.dataDir).items.find((it) => it.key === key) || null;
}

function has(platform, itemId, opts = {}) {
  return Boolean(findByKey(keyOf(platform, itemId), opts));
}

/** 列表（最新加的在前） */
function list(opts = {}) {
  const store = read(opts.dataDir);
  const items = store.items.slice().sort((a, b) => String(b.addedAt || '').localeCompare(String(a.addedAt || '')));
  return { count: items.length, overLimit: items.length > SOFT_LIMIT, softLimit: SOFT_LIMIT, items };
}

/** 局部更新（groupId / note / keyword 等） */
function update(key, patch = {}, opts = {}) {
  const store = read(opts.dataDir);
  const idx = store.items.findIndex((it) => it.key === key);
  if (idx < 0) return null;
  store.items[idx] = { ...store.items[idx], ...patch, key, updatedAt: new Date().toISOString() };
  write({ schemaVersion: SCHEMA_VERSION, items: store.items }, opts.dataDir);
  return store.items[idx];
}

/**
 * 按 (platform, keyword) 归并 —— 刷新用。
 * 同一组只搜一次，再按 itemId 在结果里找。
 *
 * @returns {Array<{platform:string, keyword:string, keys:string[], itemIds:string[]}>}
 */
function groupForRefresh(opts = {}) {
  const groups = new Map();
  for (const it of read(opts.dataDir).items) {
    const platform = it.platform;
    const keyword = String(it.keyword || '').trim();
    if (!platform || !keyword) continue;
    const gk = `${platform}|${keyword}`;
    if (!groups.has(gk)) groups.set(gk, { platform, keyword, keys: [], itemIds: [] });
    const g = groups.get(gk);
    g.keys.push(it.key);
    g.itemIds.push(String(it.itemId));
  }
  const list_ = [...groups.values()];
  return list_.sort((a, b) => a.platform.localeCompare(b.platform) || a.keyword.localeCompare(b.keyword));
}

/** 这条关注项能不能刷新（缺 keyword 就刷不了） */
function refreshable(opts = {}) {
  const store = read(opts.dataDir);
  const ok = store.items.filter((it) => it.keyword && String(it.keyword).trim());
  return { total: store.items.length, refreshable: ok.length, missingKeyword: store.items.length - ok.length };
}

module.exports = {
  SCHEMA_VERSION,
  SOFT_LIMIT,
  keyOf,
  parseKey,
  add,
  remove,
  update,
  list,
  has,
  findByKey,
  groupForRefresh,
  refreshable,
  filePath,
};
