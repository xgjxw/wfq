'use strict';

/**
 * 真实平台映射库
 *
 * 购物党 / 慢慢买返回的是**它们自己的包装链接**（gwdang.com/crc64/…），
 * 卡片上也不一定有可读的平台文字。所以不在抓取阶段硬猜，改成惰性解析：
 *
 *   用户双击缩略图打开商品 → 内置视窗跟随跳转 → 落地域名就是真实平台
 *   → 把 (来源平台:itemId) → (真实平台:真实id) 记下来
 *
 * 好处：
 *  - 零额外请求：只解析你真正看过的商品，不为此多开页面、不撞风控
 *  - 一旦解析过就持久化，以后同一批结果自动并入真实平台
 */

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');

const STORE_PATH = path.join(PATHS.ROOT, 'data', 'url-map.json');

const RULES = [
  [/item\.jd\.com|item\.m\.jd\.com|u\.jd\.com|3\.cn/i, 'jd', /(\d{6,})\.html/, /sku[=/](\d{6,})/i],
  [/item\.taobao\.com|detail\.tmall\.com|detail\.tmall\.hk|chaoshi\.detail\.tmall/i, 'taobao', /[?&]id=(\d{6,})/, /item\.htm\?id=(\d{6,})/i],
  [/mobile\.yangkeduo\.com|pinduoduo\.com/i, 'pdd', /goods_id=(\d{6,})/, /[?&]goods_id=(\d{6,})/i],
  [/haohuo\.jinritemai\.com|douyin\.com/i, 'douyin', /[?&]id=(\d{6,})/, /product\/(\d{6,})/],
  [/detail\.1688\.com/i, '1688', /offer\/(\d{6,})\.html/, /offerId=(\d{6,})/],
];

/**
 * 从一条最终落地 URL 推断真实平台与商品 id。
 * @returns {{platform:string, itemId:string}|null}
 */
function parseRealUrl(url) {
  const u = String(url || '');
  if (!/^https?:\/\//i.test(u)) return null;
  for (const [hostRe, platform, ...idRes] of RULES) {
    if (!hostRe.test(u)) continue;
    for (const re of idRes) {
      const m = u.match(re);
      if (m && m[1]) return { platform, itemId: m[1] };
    }
    // 域名对上了但拿不到 id，也算认出平台（id 沿用来源 id）
    return { platform, itemId: '' };
  }
  return null;
}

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

/**
 * 记录一次解析结果。
 * @param {string} sourcePlatform 来源平台（gwdang / manmanbuy）
 * @param {string} sourceItemId
 * @param {string} finalUrl 内置视窗落地地址
 */
function record(sourcePlatform, sourceItemId, finalUrl) {
  const parsed = parseRealUrl(finalUrl);
  if (!parsed) return { recorded: false, reason: 'not-recognized', finalUrl };
  // 落地页还是聚合站自己（没跳转），不记
  if (parsed.platform === sourcePlatform) return { recorded: false, reason: 'still-aggregator', finalUrl };

  const store = load();
  store[key(sourcePlatform, sourceItemId)] = {
    source_platform: sourcePlatform,
    source_item_id: String(sourceItemId),
    real_platform: parsed.platform,
    real_item_id: parsed.itemId || '',
    final_url: finalUrl,
    resolved_at: new Date().toISOString(),
  };
  save(store);
  return { recorded: true, platform: parsed.platform, itemId: parsed.itemId, finalUrl };
}

/** 查某个来源条目解析出的真实平台 */
function lookup(sourcePlatform, sourceItemId) {
  return load()[key(sourcePlatform, sourceItemId)] || null;
}

function stats() {
  const rows = Object.values(load());
  return { total: rows.length, path: STORE_PATH };
}

module.exports = { STORE_PATH, parseRealUrl, record, lookup, load, stats, key };
