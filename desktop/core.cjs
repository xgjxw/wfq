/**
 * 望风起核心层（唯一实现处）
 *
 * 规则（重要）：
 *   1. 所有业务能力都放在这里。**界面（IPC）和 CLI 都只调这一层**，
 *      不允许任何一方自己再写一份抓取/登录态/审计逻辑。
 *   2. 这一层不依赖 Electron 的 app 生命周期，只依赖已初始化的 app。
 *      谁初始化（main.cjs 或 cli.cjs）由入口决定。
 *   3. 每个能力都返回纯数据结构，方便 CLI 序列化成 JSON、界面直接渲染。
 *
 * 入口：
 *   - desktop/main.cjs   → 桌面界面，通过 IPC 暴露给渲染进程
 *   - desktop/cli.cjs    → 命令行，直接调用并打印
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');
const logger = require('./logger.cjs');
const stealth = require('./stealth.cjs');
const humanizeMod = require('./humanize.cjs');

const {
  PLATFORMS,
  LOGIN_SIGNALS,
  getSession,
  getPlatformStatus,
  getAllPlatformStatuses,
} = require('./session_manager.cjs');

const {
  ensureWindow,
  getWindow,
  navigateTo,
  releaseFocus,
  showToUser,
  diagnoseWindows,
  windows,
} = require('./platform_windows.cjs');

const {
  searchPlatform,
  searchMany,
  detailPlatform,
  stateOf: searchStateOf,
  extractors,
} = require('./crawler_engine.cjs');

const { sandboxProbe } = require('./audit.cjs');
const priceParse = require('./price_parse.cjs');
const compareLib = require('./compare.cjs');
const matchStore = require('./matches.cjs');
const sourceStore = require('./sources.cjs');
const quota = require('./quota.cjs');
const urlResolve = require('./url_resolve.cjs');
const imageHash = require('./image_hash.cjs');
const { BrowserWindow } = require('electron');

// ───────────────────────── 平台与会话 ─────────────────────────

/** 平台清单：哪些已接入提取器、是否公开源 */
function listPlatforms() {
  return Object.values(PLATFORMS).map((p) => ({
    id: p.id,
    name: p.name,
    role: p.role,
    homeUrl: p.homeUrl,
    needLogin: p.needLogin,
    hasExtractor: Boolean(extractors[p.id]),
    loginSignals: LOGIN_SIGNALS[p.id] ? LOGIN_SIGNALS[p.id].any : [],
  }));
}

/** 登录态简表 */
async function loginState() {
  const list = await getAllPlatformStatuses();
  return list.map((p) => ({
    id: p.id,
    name: p.name,
    cookieCount: p.cookieCount,
    loggedIn: p.loggedIn,
    loginHits: p.loginHits || [],
    loginLabel: p.loginLabel || '',
  }));
}

/** 打开（或聚焦）平台内置视窗，供用户登录 / 过验证 */
async function openPlatformWindow(platformId, parentWindow = null) {
  if (!PLATFORMS[platformId]) throw new Error(`未知平台：${platformId}`);
  await ensureWindow(platformId, parentWindow, { silent: false, focus: true });

  // 正在被验证拦着就直接开到验证页：用户点这个按钮的目的就是去过验证，
  // 开个首页让他自己再搜一次是多余的
  const searchState = fetchState(platformId);
  let landedOn = null;
  if (searchState && searchState.needsVerification && searchState.verifyUrl) {
    try {
      await navigateTo(platformId, searchState.verifyUrl, parentWindow);
      landedOn = searchState.verifyUrl;
      logger.info('session', 'open-verify', `直接打开验证页：${platformId}`, { platform: platformId });
    } catch {
      /* 打不开验证页就停在首页 */
    }
  }

  const st = await getPlatformStatus(platformId);
  return {
    ok: true,
    platform: platformId,
    name: PLATFORMS[platformId].name,
    cookieCount: st.cookieCount,
    loggedIn: st.loggedIn,
    message: landedOn
      ? `已打开 ${PLATFORMS[platformId].name} 验证页，滑过验证后回到比价页点「重新拉取」`
      : `已打开 ${PLATFORMS[platformId].name} 内置视窗（Cookie ${st.cookieCount} 项）`,
    landedOn,
  };
}

/**
 * 在内置视窗里打开一个商品链接。
 *
 * 为什么不直接用系统浏览器：系统浏览器没有内置会话的登录态，
 * 打开淘宝/京东商品页往往要求重新登录。内置视窗用的是 persist:<platform> 分区，
 * 已经有登录 Cookie，点开就能看。
 */
async function openInApp(platformId, url, parentWindow = null) {
  if (!url || !/^https?:\/\//.test(String(url))) {
    return { ok: false, message: '链接无效，无法打开' };
  }
  try {
    const { win } = await ensureWindow(platformId, parentWindow, { silent: false, focus: true });
    await win.loadURL(String(url));
    win.focus();

    // 聚合站（购物党/慢慢买）的链接会跳转到真实平台 —— 顺手把落地平台记下来，
    // 下次同一批结果就能自动并入京东/淘宝，不用再猜。
    let resolved = null;
    try {
      const finalUrl = win.webContents.getURL();
      if (finalUrl && finalUrl !== String(url)) {
        const itemIdMatch = String(url).match(/dp[:_/](\w+)/) || String(url).match(/crc64\/([a-zA-Z0-9]+)/);
        const sourceItemId = itemIdMatch ? itemIdMatch[1] : String(url).slice(-24);
        const r = urlResolve.record(platformId, sourceItemId, finalUrl);
        if (r.recorded) {
          resolved = r;
          logger.info('compare', 'url-resolved', `解析到真实平台：${r.platform}`, {
            platform: platformId,
            detail: { finalUrl, realPlatform: r.platform, realItemId: r.itemId },
          });
        }
      }
    } catch {
      /* 解析失败不影响打开 */
    }

    logger.info('session', 'open-in-app', `在内置视窗打开商品页：${platformId}`, { platform: platformId, detail: { url } });
    return {
      ok: true,
      message: '已在内置视窗打开（沿用当前登录态）',
      platform: platformId,
      url,
      resolved,
    };
  } catch (err) {
    logger.warn('session', 'open-in-app-fail', `内置视窗打开失败：${err.message}`, { platform: platformId });
    return { ok: false, message: `打开失败：${err.message}` };
  }
}

/** 把内置视窗导航到指定地址（用于「去验证」） */
async function navigatePlatform(platformId, url, parentWindow = null) {
  if (!PLATFORMS[platformId]) throw new Error(`未知平台：${platformId}`);
  return navigateTo(platformId, url, parentWindow);
}

/** 尝试自动拖动简单滑块（用户主动触发，效果不保证） */
async function solveSlider(platformId) {
  const win = getWindow(platformId);
  if (!win) return { ok: false, message: '该平台的内置视窗尚未打开，请先打开内置视窗' };
  const res = await humanizeMod.dragSlider(win);
  logger.info('session', res.ok ? 'slider-done' : 'slider-fail', res.message, {
    platform: platformId,
    detail: { sel: res.sel, after: (res.after || '').slice(0, 200) },
  });
  return res;
}

// ───────────────────────── 拉取 ─────────────────────────

/** 单平台拉取 */
async function fetchPlatform(platformId, keyword, limit = 15) {
  const res = await searchPlatform(platformId, keyword, limit);
  const shaped = (res.items || []).map((it) => shapeItem(platformId, it));
  return {
    ...res,
    shaped,
    summary: summarizePlatform(shaped),
  };
}

/**
 * 多平台并发拉取。
 * @param {string[]} platforms
 * @param {string} keyword
 * @param {number} limit
 * @param {{serial?: boolean}} opts serial=true 时退化为串行（调试用）
 */
async function fetchMany(platforms, keyword, limit = 15, opts = {}) {
  const list = (platforms && platforms.length ? platforms : Object.keys(extractors)).filter(Boolean);
  if (!keyword || !String(keyword).trim()) throw new Error('缺少关键词');

  // 内部调用（fetchLowest）不重复占位
  const internal = opts.internal === true;
  if (!internal) beginJob('fetch', String(keyword), list);
  try {
    return await fetchManyInner(list, keyword, limit, opts);
  } finally {
    if (!internal) endJob();
  }
}

async function fetchManyInner(list, keyword, limit, opts) {
  if (opts.serial) {
    const results = [];
    for (const p of list) results.push(await searchPlatform(p, keyword, limit, undefined, { role: opts.role }));
    const summary = summarizeBatch(results);
    return { keyword, platforms: list, durationMs: null, observedAt: new Date().toISOString(), results, summary };
  }
  // role: 'background' = 后台定时任务（关注刷新等），只能吃 40% 配额，
  // 剩下的留给用户主动发起的搜索（见 quota.cjs BACKGROUND_SHARE）
  const res = await searchMany({ platforms: list, keyword, limit, opts: { role: opts.role } });
  const summary = summarizeBatch(res.results || []);
  let payload = {
    ...res,
    platforms: list,
    keyword,
    observedAt: new Date().toISOString(),
    summary,
  };

  // 排序/截断在记录之前做，历史里存的就是「当时看到的那一份」
  if (opts.sort || opts.top) {
    payload = viewBatch(payload, { sort: opts.sort, top: opts.top });
  }

  // 保存前补主图指纹（限量、可失败）：迭代 3 的同款分组要用它
  if (opts.record !== false) {
    const allShaped = (payload.results || []).flatMap((r) => r.shaped || []);
    if (allShaped.length) {
      const hashRes = await attachImageHashes(allShaped, 60);
      payload.imageHash = hashRes;
    }
  }

  // 每次拉取都记入历史（只读回看 + 一键重搜）
  if (opts.record !== false) payload.historyId = (recordSearch(payload) || {}).id || null;
  return payload;
}

/**
 * 拉取单个商品的确切价（详情页）。
 * 列表页的价格是「¥0.55 起」这种新人价/约价，核算成本必须用这里的 SKU 价。
 */
async function fetchDetail(platformId, itemId) {
  return detailPlatform(platformId, itemId);
}

// ─────────────────── 图搜结果只读抓取（docs/37 G2 ②，诊断用）───────────────────
//
// 网页图搜不允许程序带登录态上传图片（docs/37 §4「禁止」）。
// 所以流程是：**人手动在 1688 窗口里上传主图**，然后调用这里只读当前结果页。
// 这里不导航、不点击、不上传，只跑一次列表提取脚本。

async function captureImageSearch(platformId = '1688') {
  const win = getWindow(platformId);
  if (!win || win.isDestroyed()) {
    return { ok: false, message: '1688 窗口没打开。先在内置窗口里打开 1688，手动上传图片搜一次。' };
  }
  const url = win.webContents.getURL();
  if (!/imageSearch|image_search|s\.1688\.com/i.test(url)) {
    return { ok: false, message: `当前页面不是 1688 搜索结果页：${url}`, url };
  }
  const extractor = require('./extractors/1688.cjs');
  try {
    const raw = await win.webContents.executeJavaScript(extractor.extractScript);
    const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const items = (parsed && parsed.items) || [];
    return {
      ok: true,
      url,
      title: win.webContents.getTitle(),
      capturedAt: new Date().toISOString(),
      count: items.length,
      items: items.slice(0, 40),
    };
  } catch (err) {
    return { ok: false, message: `读取图搜结果失败：${err.message}`, url };
  }
}

// ───────────────────── 一件代发口径缓存（docs/37 G1-2）─────────────────────
//
// 代发价、包邮、运费模板、重量尺寸都来自同一个详情页，
// 所以**一次详情请求拿全**，缓存 7 天：
//   - 点「去测算」「核对代发成本」才会触发
//   - 关注清单的定时刷新**不批量抓**（一次详情请求要占配额，而且 1688 90 秒 3 次就拦）

const DROPSHIP_TTL_MS = 7 * 24 * 60 * 60 * 1000;

function dropshipCacheFile() {
  return path.join(PATHS.DATA, 'dropship-cache.json');
}

function readDropshipCache() {
  try {
    const raw = JSON.parse(fs.readFileSync(dropshipCacheFile(), 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeDropshipCache(map) {
  try {
    fs.mkdirSync(PATHS.DATA, { recursive: true });
    fs.writeFileSync(dropshipCacheFile(), JSON.stringify(map, null, 2), 'utf8');
  } catch {
    /* 缓存写不进去不影响本次结果 */
  }
}

/** 读缓存（不联网）。返回 {ok, record, ageDays, stale} */
function getDropship(offerId) {
  const key = String(offerId || '');
  if (!key) return { ok: false, message: '缺少 offerId' };
  const hit = readDropshipCache()[key];
  if (!hit) return { ok: false, message: '还没抓过这个商品的代发口径' };
  const age = Date.now() - new Date(hit.fetchedAt).getTime();
  return { ok: true, record: hit, ageDays: Number((age / 86400000).toFixed(1)), stale: age > DROPSHIP_TTL_MS };
}

/**
 * 抓一件代发口径（有 7 天缓存）。
 *
 * @param {string} offerId
 * @param {{force?: boolean}} opts force=true 时忽略缓存（「核对代发成本」用）
 */
async function fetchDropship(offerId, opts = {}) {
  const key = String(offerId || '');
  if (!key) return { ok: false, message: '缺少 offerId' };

  const cache = readDropshipCache();
  const hit = cache[key];
  if (!opts.force && hit && Date.now() - new Date(hit.fetchedAt).getTime() < DROPSHIP_TTL_MS) {
    return { ok: true, cached: true, record: hit };
  }

  const detail = await fetchDetail('1688', key);
  if (!detail || detail.ok === false) {
    return {
      ok: false,
      guard: detail && detail.guard,
      message: (detail && detail.message) || '代发口径抓取失败',
      retryAfterSeconds: detail && detail.retryAfterSeconds,
    };
  }

  const record = {
    offerId: key,
    fetchedAt: new Date().toISOString(),
    source: 'json',
    // 给人核对用的链接（这个视图页面文字里有「代发参谋 / 运费 : 选择收货地」）
    offerUrl: `https://detail.1688.com/offer/${key}.html?sk=consign`,
    title: detail.title || '',
    shop: detail.shop || '',
    priceLow: detail.priceLow == null ? null : detail.priceLow,
    priceHigh: detail.priceHigh == null ? null : detail.priceHigh,
    moq: detail.moq == null ? null : detail.moq,
    skus: Array.isArray(detail.skus) ? detail.skus.slice(0, 60) : [],
    dropship: detail.dropship || null,
  };
  cache[key] = record;
  writeDropshipCache(cache);
  logger.info('core', 'dropship-fetch', `抓取代发口径：1688 ${key}`, {
    detail: {
      supportsDropship: record.dropship ? record.dropship.supportsDropship : null,
      freePostage: record.dropship ? record.dropship.freePostage : null,
      skuCount: record.skus.length,
    },
  });
  return { ok: true, cached: false, record };
}

/** 某平台的拉取状态（是否卡在验证、冷却剩余） */
function fetchState(platformId) {
  const st = searchStateOf(platformId);
  return {
    ...st,
    quota: quota.check(platformId, 'search'),
    elapsedSeconds: st.lastAt ? Math.round((Date.now() - st.lastAt) / 1000) : null,
    cooldownRemaining: st.cooldownUntil ? Math.max(0, Math.round((st.cooldownUntil - Date.now()) / 1000)) : 0,
    // 正在排队等待的剩余秒数（>0 表示这个平台马上就要自动开始）
    queuedRemaining: st.queuedUntil ? Math.max(0, Math.round((st.queuedUntil - Date.now()) / 1000)) : 0,
  };
}

// ───────────────────────── 任务队列 ─────────────────────────

/**
 * 一次只允许一个批次在跑。
 *
 * 为什么：被限流的平台会自动排队等待（engine 里最多等 45 秒），
 * 如果这期间又提交一次，本来要等的间隔会被打乱，还容易叠出密集请求。
 * 所以这里做硬闸：有任务在跑/排队时，新提交直接拒绝并说明还要等多久。
 */
let activeJob = null;

function queueState() {
  if (!activeJob) return { active: false };
  return {
    active: true,
    kind: activeJob.kind,
    keyword: activeJob.keyword,
    platforms: activeJob.platforms,
    startedAt: new Date(activeJob.startedAt).toISOString(),
    elapsedSeconds: Math.round((Date.now() - activeJob.startedAt) / 1000),
  };
}

function beginJob(kind, keyword, platforms) {
  if (activeJob) {
    const seconds = Math.round((Date.now() - activeJob.startedAt) / 1000);
    const err = new Error(
      `已有任务在执行或排队中（${activeJob.keyword}，已 ${seconds} 秒）。请等它完成，不要重复提交。`
    );
    err.code = 'WFQ_BUSY';
    err.queue = queueState();
    throw err;
  }
  activeJob = { kind, keyword, platforms, startedAt: Date.now() };
}

function endJob() {
  activeJob = null;
}

/**
 * 把一整段操作占住任务槽（V3.1-2）
 *
 * 关注刷新是「多次 fetchMany」，如果每调一次就释放一次槽，
 * 手动刷新 / 定时刷新 / 新搜索会在组与组之间插进来，打乱限频间隔。
 * 所以整段刷新要占一个槽。
 */
async function withJobSlot(kind, label, fn) {
  beginJob(kind, String(label || ''), []);
  try {
    return await fn();
  } finally {
    endJob();
  }
}

// ───────────────────────── 结果结构化与汇总 ─────────────────────────

/** 货源 / 零售 的角色划分：用于「粗算价差」 */
const SOURCE_PLATFORMS = new Set(['1688']);

/**
 * 把一个平台返回的原始 item 转成展示用结构。
 * 界面与 CLI 都渲染这个结构，不再自己拆价格字符串。
 */
/** 快照结构版本（docs/32 §3.4）：旧文件不改写，读的时候归一化 */
const SNAPSHOT_SCHEMA_VERSION = 2;

function shapeItem(platform, item) {
  const parsed = priceParse.parseItemPrice(item.price_text, {
    rawListPrice: item.list_price_text,
    signals: item.price_signal ? [item.price_signal] : [],
  });

  return {
    platform,
    itemId: item.id,
    title: item.title,
    url: item.url,
    image: item.image_url || null,
    mall: item.mall || null,
    // 结构化价格（唯一来源）
    price: parsed.price,
    priceKind: parsed.price.kind,
    tiers: parsed.tiers,
    moq: parsed.moq,
    shipping: parsed.shipping,
    sales: parsed.sales,
    signals: parsed.signals,
    // 历史新低信号（界面/CLI 的「只看新低」筛选依据）
    historicalLow: parsed.historicalLow,
    // 聚合站（购物党/慢慢买）给的是自己的包装链接，卡片上会标真实平台，
    // 提取器读出来放这里，比价时据此把商品归到真实平台
    realPlatform: item.real_platform || null,
    realUrl: item.real_url || null,
    // 原始串保留，便于核对
    priceRaw: parsed.raw,
    // 排序用的可比较值
    sortPrice: parsed.price.value,

    // ── V2 价格口径（docs/32 §3.1）──
    // 可比价：没有附加条件的成交价，只有它参与最低价 / 中位价 / 先涨后降
    priceBasis: parsed.priceBasis, // plain | conditional | range | unknown
    comparablePrice: parsed.comparablePrice,
    finalPrice: parsed.finalPrice,
    listPrice: parsed.listPrice,
    conditions: parsed.conditions,
    listPriceRaw: parsed.listPriceRaw,
    signalRaw: parsed.signalRaw,
    // 主图指纹：这里只算 id（纯字符串操作）；dhash 由 attachImageHashes 保存前补
    imageId: item.image_url || item.image ? imageHash.imageId(item.image_url || item.image) : null,
    imageHash: null,
  };
}

/**
 * 保存快照前补主图 dhash（限量、可失败）
 *
 * 复用 compare 流程里那个隐藏窗口解码器（imageHash.__hasher），避免多开一个窗口。
 * 任何失败都只是少一个 hash，不阻塞保存 —— 拿不到 hash 时迭代 3 靠标题 + 规格分组。
 */
async function attachImageHashes(items, limit = 60) {
  const list = (items || []).filter((it) => it && it.image);
  if (!list.length) return { hashed: 0, total: 0 };
  try {
    if (!imageHash.__hasher) {
      imageHash.__hasher = imageHash.createCanvasHasher(BrowserWindow);
    }
    const hashes = await imageHash.ensureHashes(list, { hasher: imageHash.__hasher, limit });
    let hashed = 0;
    for (const it of list) {
      const h = hashes.get(it.image || '');
      if (h && h.dhash) {
        it.imageHash = h.dhash;
        if (!it.imageId) it.imageId = h.imageId || imageHash.imageId(it.image);
        hashed += 1;
      }
    }
    return { hashed, total: list.length };
  } catch (err) {
    logger.warn('app', 'image-hash-fail', `快照图片指纹计算失败：${err.message}`);
    return { hashed: 0, total: list.length, error: err.message };
  }
}

/** 单个平台的统计 */
function summarizePlatform(items) {
  const prices = items.map((it) => it.sortPrice).filter((v) => typeof v === 'number');
  return {
    count: items.length,
    priced: prices.length,
    min: prices.length ? priceParse.money(Math.min(...prices)) : null,
    max: prices.length ? priceParse.money(Math.max(...prices)) : null,
    median: priceParse.median(prices),
  };
}

/**
 * 整个批次的结构：每个平台一份统计，再给一个「货源 vs 零售」的价差。
 * 只叫「粗算价差」，不叫利润；未核同款必须由界面显式提示。
 */
function summarizeBatch(results) {
  const perPlatform = {};
  let sourceMedian = null;
  let retailMedian = null;

  for (const row of results) {
    const items = (row.items || []).map((it) => shapeItem(row.platform, it));
    row.shaped = items;
    perPlatform[row.platform] = {
      name: row.name || row.platform,
      ok: Boolean(row.ok),
      guard: row.guard || null,
      ...summarizePlatform(items),
    };
  }

  const sourceStats = Object.entries(perPlatform).filter(([id]) => SOURCE_PLATFORMS.has(id));
  const retailStats = Object.entries(perPlatform).filter(([id]) => !SOURCE_PLATFORMS.has(id));

  const medianOf = (entries) => {
    const vals = entries.map(([, s]) => s.median).filter((v) => typeof v === 'number');
    return vals.length ? priceParse.median(vals) : null;
  };

  sourceMedian = medianOf(sourceStats);
  retailMedian = medianOf(retailStats);

  const multiple =
    typeof sourceMedian === 'number' && typeof retailMedian === 'number' && sourceMedian > 0
      ? Number((retailMedian / sourceMedian).toFixed(1))
      : null;

  const lowCount = results.reduce(
    (n, row) => n + ((row.shaped || []).filter((it) => it.historicalLow && it.historicalLow.isLow).length),
    0
  );

  return {
    perPlatform,
    sourceMedian,
    retailMedian,
    multiple,
    pricedCount: Object.values(perPlatform).reduce((n, s) => n + s.priced, 0),
    totalCount: Object.values(perPlatform).reduce((n, s) => n + s.count, 0),
    lowCount,
  };
}

/**
 * 「历史新低」视图。
 *
 * 不另开榜单页（两家的新低榜是异步加载 / 接口有签名，不稳定），
 * 而是复用已有的搜索结果：两家的列表卡片本身就带 30天/60天/180天低价、再降价 这类标签。
 * 这里只做过滤与排序，解析仍在 price_parse。
 */
async function fetchLowest(platforms, keyword, limit = 15, opts = {}) {
  const list = (platforms && platforms.length ? platforms : Object.keys(extractors)).filter(Boolean);
  beginJob('lowest', String(keyword || ''), list);
  try {
    return await fetchLowestInner(list, keyword, limit, opts);
  } finally {
    endJob();
  }
}

async function fetchLowestInner(list, keyword, limit, opts) {
  // fetchMany 内部会记录一次，这里先关掉，避免同一批写两条历史
  const batch = await fetchMany(list, keyword, limit, { record: false, internal: true });

  const kept = [];
  const droppedCount = {};
  for (const row of batch.results) {
    const lows = (row.shaped || []).filter((it) => it.historicalLow && it.historicalLow.isLow);
    droppedCount[row.platform] = (row.shaped || []).length - lows.length;
    // 新低天数越大越"稀有"，排在前面；没有天数的次之
    lows.sort((a, b) => {
      const da = a.historicalLow.days || 0;
      const db = b.historicalLow.days || 0;
      if (db !== da) return db - da;
      return (a.sortPrice || Infinity) - (b.sortPrice || Infinity);
    });
    kept.push({ ...row, shaped: lows, items: lows, filteredOut: droppedCount[row.platform] });
    // 统计也要跟着变成过滤后的口径，否则界面/CLI 会显示"10 条"却只列 1 行
    if (batch.summary && batch.summary.perPlatform[row.platform]) {
      const stat = batch.summary.perPlatform[row.platform];
      const prices = lows.map((it) => it.sortPrice).filter((v) => typeof v === 'number');
      batch.summary.perPlatform[row.platform] = {
        ...stat,
        count: lows.length,
        priced: prices.length,
        min: prices.length ? Math.min(...prices) : null,
        max: prices.length ? Math.max(...prices) : null,
        median: priceParse.median(prices),
      };
    }
  }

  const payload = {
    ...batch,
    mode: 'lowest',
    results: kept,
    summary: {
      ...batch.summary,
      totalCount: kept.reduce((n, r) => n + r.shaped.length, 0),
      lowCount: kept.reduce((n, r) => n + r.shaped.length, 0),
      droppedCount,
    },
  };
}

/**
 * 视图变换：按平台分别排序 + 只取前 N 条。
 *
 * 为什么要有这个：全平台混排 TOP10 会被最低价的那家垄断
 * （抽水器那次 10 条里 8 条都是 1688 的手动压水器），
 * 看不到其它平台在什么价位。所以默认按平台各自取 TOP N。
 */
function viewBatch(batch, opts = {}) {
  const sort = opts.sort || 'default';
  const top = Number(opts.top) > 0 ? Number(opts.top) : 0;

  const cmp = (a, b) => {
    if (sort === 'price-asc') return (a.sortPrice ?? Infinity) - (b.sortPrice ?? Infinity);
    if (sort === 'price-desc') {
      const av = a.sortPrice ?? -Infinity;
      const bv = b.sortPrice ?? -Infinity;
      return bv - av;
    }
    if (sort === 'sales') return (b.sales?.count || 0) - (a.sales?.count || 0);
    return 0;
  };

  const results = (batch.results || []).map((row) => {
    let list = (row.shaped || []).slice();
    if (sort !== 'default') {
      // 无价格的始终排在最后
      const priced = list.filter((it) => typeof it.sortPrice === 'number');
      const unpriced = list.filter((it) => typeof it.sortPrice !== 'number');
      priced.sort(cmp);
      list = sort === 'price-desc' ? [...priced, ...unpriced] : [...priced, ...unpriced];
    }
    const totalBefore = list.length;
    if (top > 0) list = list.slice(0, top);
    return {
      ...row,
      shaped: list,
      items: list,
      shownCount: list.length,
      totalBefore,
    };
  });

  // 统计跟着视图走
  const perPlatform = {};
  for (const row of results) {
    const prices = row.shaped.map((it) => it.sortPrice).filter((v) => typeof v === 'number');
    perPlatform[row.platform] = {
      ...(batch.summary?.perPlatform?.[row.platform] || {}),
      name: row.name || row.platform,
      ok: Boolean(row.ok),
      count: row.shaped.length,
      priced: prices.length,
      min: prices.length ? Number(Math.min(...prices).toFixed(2)) : null,
      max: prices.length ? Number(Math.max(...prices).toFixed(2)) : null,
      median: priceParse.median(prices),
    };
  }

  const shownCount = results.reduce((n, r) => n + r.shaped.length, 0);
  const fetchedCount = results.reduce((n, r) => n + (r.totalBefore || 0), 0);

  return {
    ...batch,
    view: { sort, top },
    results,
    summary: {
      ...(batch.summary || {}),
      perPlatform,
      // 视图内实际展示的条数；原始抓取条数单独放在 fetchedCount
      totalCount: shownCount,
      fetchedCount,
    },
  };
}

// ───────────────────────── 搜索历史 ─────────────────────────

const SEARCH_DIR = path.join(PATHS.DATA, 'searches');
const SEARCH_INDEX = path.join(SEARCH_DIR, 'index.json');
const SEARCH_KEEP = 200; // 索引最多保留多少条

function ensureSearchDir() {
  fs.mkdirSync(SEARCH_DIR, { recursive: true });
}

function readSearchIndex() {
  try {
    const data = JSON.parse(fs.readFileSync(SEARCH_INDEX, 'utf8'));
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

function writeSearchIndex(rows) {
  ensureSearchDir();
  fs.writeFileSync(SEARCH_INDEX, JSON.stringify(rows.slice(0, SEARCH_KEEP), null, 2), 'utf8');
}

/** 从关键词生成一个可读的文件 id */
function searchId(observedAt, keyword) {
  const stamp = String(observedAt || new Date().toISOString()).replace(/[:.]/g, '-').slice(0, 19);
  const kw = String(keyword || '').replace(/[^\w一-龥-]+/g, '_').slice(0, 24) || 'search';
  return `${stamp}_${kw}`;
}

/**
 * 记录一次搜索。完整结果落盘，索引只存轻量元信息，
 * 这样界面能「回看」历史，也能一键重搜。
 */
function recordSearch(payload, opts = {}) {
  try {
    const id = searchId(payload.observedAt, payload.keyword);
    const source = opts.source || payload.source || 'search';
    // V2：快照带版本号与来源（search / watch-refresh / schedule），读的时候才敢做迁移
    payload.schemaVersion = SNAPSHOT_SCHEMA_VERSION;
    payload.source = source;
    const entry = {
      id,
      keyword: payload.keyword,
      platforms: payload.platforms || [],
      mode: payload.mode || 'all',
      observedAt: payload.observedAt || new Date().toISOString(),
      durationMs: payload.durationMs || null,
      totalCount: payload.summary ? payload.summary.totalCount : 0,
      lowCount: payload.summary ? payload.summary.lowCount || 0 : 0,
      okPlatforms: (payload.results || []).filter((r) => r.ok).length,
      platformCount: (payload.results || []).length,
    };

    ensureSearchDir();
    fs.writeFileSync(path.join(SEARCH_DIR, `${id}.json`), JSON.stringify(payload, null, 2), 'utf8');

    const rows = readSearchIndex().filter((r) => r.id !== id);
    rows.unshift(entry);
    writeSearchIndex(rows);

    logger.debug('app', 'search-recorded', `已记录搜索：${entry.keyword}`, { detail: entry });
    return entry;
  } catch (err) {
    logger.warn('app', 'search-record-fail', `记录搜索失败：${err.message}`);
    return null;
  }
}

/** 历史列表（最新在前） */
function listSearches(opts = {}) {
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 50;
  const keyword = String(opts.keyword || '').trim();
  let rows = readSearchIndex();
  if (keyword) rows = rows.filter((r) => String(r.keyword || '').includes(keyword));
  return rows.slice(0, limit);
}

/** 读取某次搜索的完整结果 */
function getSearch(id) {
  const safe = String(id || '').replace(/[^\w一-龥.-]/g, '');
  if (!safe) throw new Error('缺少历史 id');
  const file = path.join(SEARCH_DIR, `${safe}.json`);
  if (!fs.existsSync(file)) throw new Error(`历史不存在：${safe}`);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 删除一条历史（同时删索引与明细） */
function deleteSearch(id) {
  const safe = String(id || '').replace(/[^\w一-龥.-]/g, '');
  if (!safe) throw new Error('缺少历史 id');
  const rows = readSearchIndex().filter((r) => r.id !== safe);
  writeSearchIndex(rows);
  try {
    const file = path.join(SEARCH_DIR, `${safe}.json`);
    if (fs.existsSync(file)) fs.unlinkSync(file);
  } catch {
    /* ignore */
  }
  return { ok: true, id: safe };
}

// 比价进度（跨进程查不到回调，用状态轮询代替）
let compareProgress = null;

function compareProgressState() {
  return compareProgress;
}

// ───────────────────────── 详情缓存 ─────────────────────────

/**
 * 详情页缓存。
 *
 * 为什么必须有：1688 最小间隔 20 秒，每取一个详情要等 20 秒。
 * 同一个 offer 反复查（换关键词但命中同一批商品）时，缓存能把等待降到 0。
 * TTL 默认 6 小时 —— 价格不会 6 小时内大变，但也不会拿到几周前的旧价。
 */
const DETAIL_CACHE_PATH = path.join(PATHS.DATA, 'detail-cache.json');
const DETAIL_TTL_MS = 6 * 60 * 60 * 1000;

function readDetailCache() {
  try {
    const data = JSON.parse(fs.readFileSync(DETAIL_CACHE_PATH, 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeDetailCache(cache) {
  try {
    fs.mkdirSync(path.dirname(DETAIL_CACHE_PATH), { recursive: true });
    fs.writeFileSync(DETAIL_CACHE_PATH, JSON.stringify(cache), 'utf8');
  } catch (err) {
    logger.warn('compare', 'detail-cache-write-fail', `详情缓存写入失败：${err.message}`);
  }
}

function cachedDetail(platformId, itemId) {
  const cache = readDetailCache();
  const hit = cache[`${platformId}:${itemId}`];
  if (!hit || !hit.savedAt) return null;
  if (Date.now() - hit.savedAt > DETAIL_TTL_MS) return null;
  return hit.data;
}

function saveDetailToCache(platformId, itemId, data) {
  const cache = readDetailCache();
  cache[`${platformId}:${itemId}`] = { savedAt: Date.now(), data };
  writeDetailCache(cache);
}

/**
 * 把聚合站的条目还原到它真正属于的零售平台。
 *
 * 购物党 / 慢慢买自己不卖货，返回的是京东、淘宝等平台的商品。
 * 顺着链接或卡片上的平台标识还原后，可以和直连抓取的结果合流去重 ——
 * 两边搜索逻辑不同，合并后样本更全。
 */
function resolveRealPlatform(realPlatform, realUrl) {
  const byUrl = (u) => {
    const s2 = String(u || '');
    if (/item\.jd\.com|u\.jd\.com|item\.m\.jd\.com/.test(s2)) return 'jd';
    if (/item\.taobao\.com|detail\.tmall\.com|detail\.tmall\.hk|chaoshi\.detail\.tmall/.test(s2)) return 'taobao';
    if (/mobile\.yangkeduo\.com|pinduoduo/.test(s2)) return 'pdd';
    if (/haohuo\.jinritemai\.com|douyin/.test(s2)) return 'douyin';
    if (/detail\.1688\.com/.test(s2)) return '1688';
    return null;
  };
  const fromUrl = byUrl(realUrl);
  if (fromUrl) return fromUrl;
  const p = String(realPlatform || '').toLowerCase();
  return ['jd', 'taobao', 'pdd', 'douyin', '1688'].includes(p) ? p : null;
}

// ───────────────────────── 候选快照 ─────────────────────────

/**
 * 候选快照。
 *
 * 界面把候选留在内存里，但 CLI 是一条命令一个进程 —— 所以第一步 collect 落地，
 * 第三步 compare-confirmed 再读回来。这样终端里也能走完整的三步流程。
 */
const CANDIDATE_CACHE = path.join(PATHS.DATA, 'candidates-cache.json');

const CANDIDATE_TTL_MS = 30 * 60 * 1000;

/**
 * 写候选快照（同关键词内合并）。
 *
 * 为什么要合并：用户常常分平台拉（先拉 1688 找货源，再单独拉淘宝看零售）。
 * 只存最后一次的话，先前那批货源就从快照里消失了，第 3 步会报
 * 「标记的货源没有可用的价格数据」。所以按 platform:itemId 合并，
 * 30 分钟内的都保留；换关键词则整个重置。
 */
function writeCandidateCache(payload) {
  try {
    fs.mkdirSync(path.dirname(CANDIDATE_CACHE), { recursive: true });
    let merged = payload;
    try {
      const prev = JSON.parse(fs.readFileSync(CANDIDATE_CACHE, 'utf8'));
      const sameKeyword = prev && prev.keyword === payload.keyword;
      const fresh = prev && prev.observedAt && Date.now() - Date.parse(prev.observedAt) < CANDIDATE_TTL_MS;
      if (sameKeyword && fresh && prev.candidates) {
        const key = (c) => `${c.platform}:${c.itemId}`;
        const sources = new Map((prev.candidates.sources || []).map((c) => [key(c), c]));
        for (const c of payload.candidates.sources || []) sources.set(key(c), c);
        const retails = new Map((prev.candidates.retails || []).map((c) => [key(c), c]));
        for (const c of payload.candidates.retails || []) retails.set(key(c), c);
        merged = {
          ...payload,
          candidates: { sources: [...sources.values()], retails: [...retails.values()] },
        };
      }
    } catch {
      /* 旧快照不可读就用新的 */
    }
    fs.writeFileSync(CANDIDATE_CACHE, JSON.stringify(merged), 'utf8');
    return CANDIDATE_CACHE;
  } catch (err) {
    logger.warn('compare', 'cache-write-fail', `候选快照写入失败：${err.message}`);
    return null;
  }
}

function readCandidateCache() {
  try {
    return JSON.parse(fs.readFileSync(CANDIDATE_CACHE, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 把抓取结果装配成候选（纯函数，不碰网络也不读盘）。
 *
 * 关键职责：
 *  - 聚合站（购物党/慢慢买）的条目还原到真实平台，并**用真实 itemId 合并去重**
 *  - 同一商品被两条路径抓到时合成一条：直连数据更全，聚合站记为 alsoVia
 *
 * @param {Array} results  各平台的抓取结果（含 shaped）
 * @param {{learnedLookup?:Function, shapeItem?:Function}} deps
 */
function buildCandidatesFromRows(results, deps = {}) {
  const learnedLookup = deps.learnedLookup || (() => null);
  const shape = deps.shapeItem || shapeItem;

  const offers = new Map();
  const retailItems = [];

  for (const row of results || []) {
    // 注意 shapeItem 是 (platform, item) 两个参数：历史快照可能只有 items，
    // 少传平台会让 platform 变成 undefined（这个分支之前一直坏的）
    const shaped = row.shaped && row.shaped.length
      ? row.shaped
      : (row.items || []).map((it) => shape(row.platform, it));
    for (const item of shaped) {
      // 优先级：① 已解析过的映射库（双击打开商品时学到的）② 提取器读到的平台标识/直达链接
      const learned = learnedLookup(item.platform, item.itemId);
      const realPlatform =
        (learned && learned.real_platform) || resolveRealPlatform(item.realPlatform, item.realUrl);
      const platform = realPlatform || item.platform;

      const entry = {
        platform,
        // 用真实 itemId，才能和「直连抓到的同一条」合并，而不是各出现一次
        itemId: (learned && learned.real_item_id) || item.itemId,
        title: item.title,
        price: item.sortPrice,
        url: (learned && learned.final_url) || item.realUrl || item.url,
        image: item.image || null,
        mall: item.mall || null,
        listPrice: item.price && item.price.list ? item.price.list : null,
        shipping: item.shipping && !item.shipping.included ? item.shipping.value : null,
        moq: item.moq ? item.moq.minQty : null,
        via: realPlatform ? item.platform : null,
        platformFromBadge: Boolean(realPlatform && !(learned && learned.real_platform)),
        platformLearned: Boolean(learned && learned.real_platform),
        realUrl: (learned && learned.final_url) || item.realUrl || null,
      };
      retailItems.push(entry);

      const k = `${entry.platform}:${entry.itemId}`;
      const existing = offers.get(k);
      if (!existing) {
        offers.set(k, entry);
      } else {
        // 两条路径抓到同一商品 → 合成一条，直连的留下，聚合站记为 alsoVia
        // 谁有 via 谁就是「聚合站转来的」，另一方是直连
        const direct = existing.via ? entry : existing;
        const indirect = existing.via ? existing : entry;
        offers.set(k, {
          ...direct,
          via: null,
          alsoVia: indirect.via || direct.alsoVia || null,
          platformLearned: Boolean(direct.platformLearned || indirect.platformLearned),
        });
      }
    }
  }

  return { offers, retailItems };
}

/**
 * 按人工确认的配对装配比价组（纯函数）。
 *
 * @param {object} input
 * @param {Array} input.sources  货源标记 [{platform,itemId,title,url,image}]
 * @param {{sources:Array,retails:Array}} input.candidateSet 候选快照
 * @param {Function} input.linksFor (platform, itemId) => {confirmed:Set<string>}
 */
function buildConfirmedGroups({ sources = [], candidateSet, linksFor }) {
  if (!candidateSet || !candidateSet.sources) {
    throw new Error('没有候选数据。先跑一次 collect 拉候选（或用界面拉一次）。');
  }

  const byKey = new Map();
  for (const c of candidateSet.sources) byKey.set(`${c.platform}:${c.itemId}`, c);
  const retailIndex = new Map();
  for (const r of candidateSet.retails || []) retailIndex.set(`${r.platform}:${r.itemId}`, r);

  const groups = [];
  let orphan = 0;

  for (const [i, src] of sources.entries()) {
    const srcKey = `${src.platform}:${src.itemId}`;
    const offer = byKey.get(srcKey);
    // 没取到详情时退化为列表价：price 优先，其次 priceLow（候选两种形态都要能吃下）
    const fallbackPrice = offer ? (offer.price != null ? offer.price : offer.priceLow) : null;
    const specs = offer && offer.specs && offer.specs.length
      ? offer.specs
      : [{ specName: '', price: fallbackPrice }];
    const usable = specs.filter((sp) => typeof sp.price === 'number' && sp.price > 0);
    if (!usable.length) { orphan += 1; continue; }

    const links = linksFor(src.platform, src.itemId);
    const targets = [];
    for (const tk of links.confirmed) {
      const [tp, ti] = tk.split(':');
      const hit = retailIndex.get(tk) || byKey.get(tk);
      if (!hit) continue;
      // 货源不能当自己的对比项
      if (tp === src.platform && String(ti) === String(src.itemId)) continue;
      targets.push({
        platform: hit.platform,
        itemId: hit.itemId,
        title: hit.title,
        price: hit.price != null ? hit.price : hit.priceLow,
        listPrice: hit.listPrice || null,
        url: hit.url,
        image: hit.image,
        mall: hit.mall,
      });
    }

    // 有代发缓存就挂上去：成本优先用代发口径（包邮 → 运费/打包 0）
    const dropshipHit = readDropshipCache()[String(src.itemId)];
    groups.push({
      groupId: `g${i + 1}`,
      sourceKey: srcKey,
      dropship: dropshipHit && dropshipHit.dropship ? dropshipHit.dropship : null,
      sources: usable.map((sp) => ({
        platform: src.platform,
        itemId: src.itemId,
        offerId: src.itemId,
        title: src.title,
        specName: sp.specName,
        price: sp.price,
        stock: sp.stock,
        moq: sp.moq,
        shipping: sp.shipping,
        url: src.url,
        image: src.image,
        priceSource: offer && offer.priceSource ? offer.priceSource : 'list-approx',
      })),
      targets,
    });
  }

  return { groups, orphan };
}

// ───────────────────────── 候选收集（比价前第一步） ─────────────────────────

/**
 * 只拉列表 + 取货源详情，**不做任何同款判断**。
 *
 * 顺序是硬要求：先收集候选 → 人工核对 → 才算比价。
 * 没核对过的两条商品，默认就是不同款，不能靠规则替你决定。
 */
async function collectCandidates(opts = {}) {
  const keyword = String(opts.keyword || '').trim();
  const historyId = opts.historyId ? String(opts.historyId) : null;
  if (!keyword && !historyId) throw new Error('缺少关键词（或给 historyId 复用一次搜索）');

  const platforms = (opts.platforms && opts.platforms.length ? opts.platforms : Object.keys(extractors)).filter(Boolean);
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 20;
  const detailTop = Number(opts.detailTop) >= 0 ? Number(opts.detailTop) : 3;
  const onProgress =
    typeof opts.onProgress === 'function'
      ? opts.onProgress
      : (event) => { compareProgress = { ...event, at: Date.now() }; };

  const t0 = Date.now();
  let batch;
  let listMs = 0;

  if (historyId) {
    onProgress({ phase: 'history', message: `复用搜索历史 ${historyId}…` });
    const snap = getSearch(historyId);
    batch = {
      keyword: snap.keyword || keyword,
      results: snap.results || [],
      observedAt: snap.observedAt || new Date().toISOString(),
      durationMs: snap.durationMs || 0,
    };
  } else {
    onProgress({ phase: 'list', message: `正在拉取 ${platforms.length} 个平台的列表…` });
    batch = await fetchMany(platforms, keyword, limit, { record: false, sort: 'price-asc' });
    listMs = Date.now() - t0;
  }

  // 全部条目（任意平台）都是候选，谁当货源由人指定
  const { offers, retailItems } = buildCandidatesFromRows(batch.results, {
    learnedLookup: (platform, itemId) => urlResolve.lookup(platform, itemId),
  });

  // 对最便宜的几个 1688 offer 取详情（确切 SKU 价）；其它平台用列表价
  const detailStats = { requested: 0, ok: 0, cached: 0, fallback: 0 };
  const cheap1688 = [...offers.values()]
    .filter((o) => compareLib.SOURCE_PLATFORMS.has(o.platform))
    .sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity))
    .slice(0, detailTop);

  const skuMap = new Map();
  for (const [i, offer] of cheap1688.entries()) {
    detailStats.requested += 1;
    const hit = cachedDetail(offer.platform, offer.itemId);
    let detail = hit;
    if (hit) {
      detailStats.cached += 1;
      onProgress({ phase: 'detail', message: `详情 ${i + 1}/${cheap1688.length}：命中缓存` });
    } else {
      onProgress({ phase: 'detail', message: `详情 ${i + 1}/${cheap1688.length}：正在打开 ${offer.itemId}…` });
      try {
        detail = await fetchDetail(offer.platform, offer.itemId);
      } catch (err) {
        logger.warn('compare', 'detail-failed', `详情拉取异常：${err.message}`, { platform: offer.platform });
        detail = null;
      }
      if (detail && detail.ok) saveDetailToCache(offer.platform, offer.itemId, detail);
    }
    if (detail && detail.ok && Array.isArray(detail.skus) && detail.skus.length) {
      detailStats.ok += 1;
      skuMap.set(`${offer.platform}:${offer.itemId}`, detail);
    } else {
      detailStats.fallback += 1;
    }
  }

  const candidates = [...offers.values()].map((o) => {
    const detail = skuMap.get(`${o.platform}:${o.itemId}`);
    const specs = detail
      ? detail.skus.map((sku) => ({ specName: sku.spec, price: sku.price, stock: sku.stock, moq: detail.moq, shipping: o.shipping }))
      : [{ specName: '', price: o.price, stock: null, moq: o.moq, shipping: o.shipping }];
    const prices = specs.map((x) => x.price).filter((x) => typeof x === 'number' && x > 0);
    return {
      ...o,
      specs,
      priceLow: prices.length ? Math.min(...prices) : o.price,
      priceHigh: prices.length ? Math.max(...prices) : o.price,
      priceSource: detail ? 'detail-sku' : 'list-approx',
      isMarkedSource: sourceStore.has(o.platform, o.itemId),
      confirmedTargets: [...matchStore.linksForSource(o.platform, o.itemId).confirmed],
    };
  });

  // ── 图片指纹：辅人工核验用（排序 + 给建议，不自动判定同款）──
  onProgress({ phase: 'image', message: '正在计算图片指纹（辅助核对）…' });
  let imgHashes = new Map();
  try {
    if (!imageHash.__hasher) {
      imageHash.__hasher = imageHash.createCanvasHasher(BrowserWindow);
    }
    imgHashes = await imageHash.ensureHashes(candidates, { hasher: imageHash.__hasher, limit: 80 });
  } catch (err) {
    logger.warn('compare', 'image-hash-fail', `图片指纹计算失败：${err.message}`);
  }
  for (const c of candidates) {
    const h = imgHashes.get(c.image || '');
    c.imageId = h ? h.imageId : imageHash.imageId(c.image);
    c.imageHash = h && h.dhash ? h.dhash : null;
  }
  const hashOk = candidates.filter((c) => c.imageHash).length;

  const payload = {
    keyword: batch.keyword || keyword,
    observedAt: batch.observedAt,
    imageHashStats: { total: candidates.length, hashed: hashOk },
    // 配额：collect 之后最需要知道的就是「还能不能再拉」
    quota: quota.snapshot(),
    platforms: (batch.results || []).map((r) => r.platform),
    fromHistory: historyId,
    candidates: { sources: candidates, retails: retailItems },
    platformStatus: (batch.results || []).map((row) => ({
      platform: row.platform,
      ok: row.ok === true,
      count: (row.items || row.shaped || []).length,
      error: row.message || row.error || null,
      guard: row.guard || (row.ok ? null : 'error'),
      needsVerification: row.needsVerification === true,
      retryAfterSeconds: row.retryAfterSeconds || null,
    })),
    markedSources: sourceStore.list(),
    manualStats: matchStore.stats(),
    sourceStats: sourceStore.stats(),
    timing: {
      listMs,
      detailMs: Date.now() - t0 - listMs,
      totalMs: Date.now() - t0,
      detailCount: cheap1688.length,
      detailCached: detailStats.cached,
    },
  };
  writeCandidateCache(payload);
  return payload;
}

/**
 * 第二步：只对**人工确认过的配对**做比价。
 *
 * 货源来自 sources.json（人标的那条），对比项来自 matches.json（人勾的那些）。
 * 没有任何自动匹配参与。
 */
async function compareConfirmed(opts = {}) {
  const assumptions = { ...(opts.assumptions || {}) };
  const mode = opts.mode === 'dropship' || opts.mode === 'stock' ? opts.mode : null;
  if (mode) assumptions.mode = mode;

  const allSources = sourceStore.list();
  if (!allSources.length) {
    throw new Error('还没有标记任何货源。先在候选里点「标为货源」，再勾选同款对比项。');
  }
  // 一件代发时零售货源不能当进货价：直接排除，并把原因带回去给界面显示
  const effectiveMode = mode || assumptions.mode || 'dropship';
  const { usable: sources, excluded: excludedSources } = sourceStore.listForMode(effectiveMode);
  if (!sources.length) {
    const why = excludedSources.length
      ? `标了 ${excludedSources.length} 条货源，但都不适用于${effectiveMode === 'dropship' ? '一件代发' : '当前经营方式'}：${excludedSources[0].reason}`
      : '还没有标记任何货源。';
    throw new Error(why);
  }

  let candidateSet = opts.candidates && opts.candidates.sources ? opts.candidates : null;
  if (!candidateSet) {
    // 快照存的是完整 payload（candidates 在下一层），这里做一次归一
    const snap = readCandidateCache();
    candidateSet = snap && snap.candidates && snap.candidates.sources
      ? snap.candidates
      : snap && snap.sources ? snap : null;
  }
  if (!candidateSet || !candidateSet.sources) {
    throw new Error('没有候选数据。先跑一次 collect 拉候选（或用界面拉一次）。');
  }
  const provided = candidateSet.sources;
  const { groups, orphan } = buildConfirmedGroups({
    sources,
    candidateSet,
    linksFor: (p, i) => matchStore.linksForSource(p, i),
  });

  if (!groups.length) throw new Error('标记的货源没有可用的价格数据，请重新拉取一次候选。');

  const report = compareLib.compareConfirmed({
    keyword: opts.keyword || '',
    groups,
    assumptions,
    observedAt: opts.observedAt || new Date().toISOString(),
  });
  report.fromHistory = opts.historyId || null;
  report.platformStatus = opts.platformStatus || [];
  report.candidates = candidateSet;
  report.manualStats = matchStore.stats();
  report.sourceStats = sourceStore.stats();
  report.timing = opts.timing || null;
  report.orphanSources = orphan;
  report.excludedSources = excludedSources;
  report.effectiveMode = effectiveMode;
  report.awaitingTargets = groups.filter((g) => !g.targets.length).length;

  logger.info('compare', 'compare-confirmed', `比价完成（人工确认）：${report.summary.groupCount} 组`, {
    detail: {
      groups: report.summary.groupCount,
      targets: report.summary.targetCount,
      awaiting: report.awaitingTargets,
    },
  });
  return report;
}

// ───────────────────────── 窗口诊断 ─────────────────────────

/** 各平台内置视窗的可见/聚焦/坐标状态（排查「点了没反应」用） */
function diagnoseWindowState() {
  return { windows: diagnoseWindows(), screens: require('electron').screen.getAllDisplays().map((d) => ({ id: d.id, workArea: d.workArea })) };
}

// ───────────────────────── 智能比价 ─────────────────────────

/**
 * 智能比价：拉一次列表，货源（1688）逐条取详情拿确切 SKU 价，再聚合同款、核算成本、给上架方案。
 *
 * @param {object} opts
 * @param {string} opts.keyword
 * @param {string[]} [opts.platforms]
 * @param {number} [opts.limit]      每平台列表条数
 * @param {number} [opts.detailTop]  对最便宜的 N 个 1688 货源取详情（每多一个约 +20 秒）
 * @param {object} [opts.assumptions] 覆盖默认假设
 */
async function compareProducts(opts = {}) {
  const historyId = opts.historyId ? String(opts.historyId) : null;
  let keyword = String(opts.keyword || '').trim();
  // 复用历史时可以不给关键词 —— 标题从快照里取。
  // 之前先检查关键词，导致界面点「用这份比价」直接报「缺少关键词」。
  if (!keyword && !historyId) throw new Error('缺少关键词（或给 historyId 复用一次搜索）');

  const platforms = (opts.platforms && opts.platforms.length ? opts.platforms : Object.keys(extractors)).filter(Boolean);
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 20;
  const detailTop = Number(opts.detailTop) >= 0 ? Number(opts.detailTop) : 3;
  // 业务模式：dropship=一件代发（运费/包装不计），stock=囤货发货
  const mode = opts.mode === 'dropship' || opts.mode === 'stock' ? opts.mode : null;
  const assumptions = { ...(opts.assumptions || {}) };
  if (mode) assumptions.mode = mode;
  const onProgress =
    typeof opts.onProgress === 'function'
      ? opts.onProgress
      : (event) => { compareProgress = { ...event, at: Date.now() }; };

  // 1) 列表拉取
  const t0 = Date.now();
  let batch;
  let listMs = 0;
  let fromHistory = null;

  if (historyId) {
    // 复用搜索历史：跳过列表拉取，不用等 4 个平台的限频间隔。
    // 货源详情仍然可能要抓（走 6 小时缓存），所以成本核算不会因此失真。
    onProgress({ phase: 'history', message: `复用搜索历史 ${historyId}（不重新拉列表）…` });
    const snap = getSearch(historyId);
    if (!keyword) keyword = String(snap.keyword || '').trim();
    batch = {
      keyword: snap.keyword || keyword,
      results: snap.results || [],
      observedAt: snap.observedAt || new Date().toISOString(),
      durationMs: snap.durationMs || 0,
    };
    fromHistory = historyId;
    onProgress({ phase: 'list', message: `已载入历史快照（${(snap.results || []).length} 个平台）` });
  } else {
    onProgress({ phase: 'list', message: `正在拉取 ${platforms.length} 个平台的列表…` });
    batch = await fetchMany(platforms, keyword, limit, { record: false, sort: 'price-asc' });
    listMs = Date.now() - t0;
  }

  const sources = [];
  const retails = [];
  for (const row of batch.results) {
    // 历史快照理论上已带 shaped；极老的数据可能只有 items，这里补齐
    const shaped = row.shaped && row.shaped.length ? row.shaped : (row.items || []).map(shapeItem);
    for (const item of shaped) {
      const entry = {
        platform: item.platform,
        itemId: item.itemId,
        title: item.title,
        price: item.sortPrice,
        url: item.url,
        image: item.image || null,
        mall: item.mall,
        shipping: item.shipping && !item.shipping.included ? item.shipping.value : null,
        moq: item.moq ? item.moq.minQty : null,
        // 零售侧：列表价可能是「到手价」，把原价一起带上做对照
        listPrice: item.price && item.price.list != null ? item.price.list : null,
        // 列表里出现这类标签，说明展示价是「到手价」而非标价
        isConditionalPrice: (item.signals || []).some((t) =>
          /券后|到手|立减|淘金币|补贴|新人价|会员价/.test(String(t))
        ),
        signals: item.signals || [],
      };
      if (compareLib.SOURCE_PLATFORMS.has(item.platform)) sources.push(entry);
      else retails.push(entry);
    }
  }

  // 2) 先按列表价做一次预分组，找出「值得花 20 秒取详情」的组
  const preview = compareLib.compare({ keyword, sources, retails, assumptions, observedAt: batch.observedAt });
  const previewGroups = preview.groups.filter((g) => g.sources.length && g.retails.length);

  // 3) 只对入选组里最便宜的 offer 取详情（每组 1 个 offer，避免同一商品重复抓）
  const pickedOffers = [];
  const seenOffers = new Set();
  for (const group of previewGroups) {
    const cheapest = group.sources[0];
    const key = `${cheapest.platform}:${cheapest.itemId}`;
    if (seenOffers.has(key)) continue;
    seenOffers.add(key);
    pickedOffers.push(cheapest);
    if (pickedOffers.length >= detailTop) break;
  }

  const detailT0 = Date.now();
  const detailStats = { requested: 0, ok: 0, cached: 0, fallback: 0 };
  const byOffer = new Map(); // `${platform}:${itemId}` → sku 列表

  for (const [index, offer] of pickedOffers.entries()) {
    const key = `${offer.platform}:${offer.itemId}`;
    detailStats.requested += 1;

    const hit = cachedDetail(offer.platform, offer.itemId);
    let detail = hit;
    if (hit) {
      detailStats.cached += 1;
      onProgress({ phase: 'detail', message: `详情 ${index + 1}/${pickedOffers.length}：命中缓存 ${offer.itemId}` });
    } else {
      onProgress({
        phase: 'detail',
        message: `详情 ${index + 1}/${pickedOffers.length}：正在打开 ${offer.itemId}（受 20 秒间隔限制，可能需等待）…`,
      });
      try {
        detail = await fetchDetail(offer.platform, offer.itemId);
      } catch (err) {
        logger.warn('compare', 'detail-failed', `详情拉取异常：${err.message}`, { platform: offer.platform });
        detail = null;
      }
      if (detail && detail.ok) saveDetailToCache(offer.platform, offer.itemId, detail);
    }

    if (detail && detail.ok && Array.isArray(detail.skus) && detail.skus.length) {
      detailStats.ok += 1;
      byOffer.set(
        key,
        detail.skus.map((sku) => ({
          ...offer,
          offerId: detail.offerId || offer.itemId,
          specName: sku.spec,
          price: sku.price,
          stock: sku.stock,
          moq: detail.moq != null ? detail.moq : offer.moq,
          priceSource: 'detail-sku',
        }))
      );
    } else {
      detailStats.fallback += 1;
      byOffer.set(key, null);
    }
  }

  // 4) 用详情 SKU 替换 list 价重算
  const detailed = [];
  for (const source of sources) {
    const key = `${source.platform}:${source.itemId}`;
    if (byOffer.has(key) && byOffer.get(key)) {
      detailed.push(...byOffer.get(key));
    } else {
      detailed.push({ ...source, specName: '', priceSource: 'list-approx' });
    }
  }

  onProgress({ phase: 'compare', message: '正在聚合同款并核算成本…' });

  // ── 应用人工确认库：把「人看过图确认/否决」的决定挂到对应货源组上 ──
  const manualLinks = new Map(); // `${platform}:${itemId}` → {confirmed,rejected}
  for (const src of detailed) {
    const key = `${src.platform}:${src.offerId || src.itemId}`;
    if (manualLinks.has(key)) continue;
    manualLinks.set(key, matchStore.linksForSource(src.platform, src.offerId || src.itemId));
  }

  const report = compareLib.compare({
    // 用历史快照时，标题沿用快照里的关键词（命令行可能只给了 --id）
    keyword: (batch && batch.keyword) || keyword,
    sources: detailed,
    retails,
    assumptions,
    observedAt: batch.observedAt,
  });

  // 平台状态必须一起返回：某个平台失败时用户看到的是「0 个同款组」，
  // 不告诉他哪个平台挂了，他会以为算法不行。
  report.quota = quota.snapshot();
  report.platformStatus = (batch.results || []).map((row) => ({
    platform: row.platform,
    ok: row.ok === true,
    count: (row.items || row.shaped || []).length,
    error: row.message || row.error || null,
    // guard 区分「限频」「要验证」「解析失败」，提示方式不一样
    guard: row.guard || (row.ok ? null : 'error'),
    needsVerification: row.needsVerification === true,
    retryAfterSeconds: row.retryAfterSeconds || null,
    role: compareLib.SOURCE_PLATFORMS.has(row.platform) ? 'source' : 'retail',
  }));
  report.sourceCount = sources.length;
  report.retailCount = retails.length;

  const detailMs = Date.now() - detailT0;
  report.timing = {
    listMs,
    detailMs,
    totalMs: Date.now() - t0,
    detailCount: pickedOffers.length,
    detailCached: detailStats.cached,
  };
  // 兼容旧字段：以前这里是「列表耗时」，容易误读成总耗时
  report.durationMs = report.timing.totalMs;
  // ── 候选清单：人工核对台靠图选同款，需要全量候选（含未被规则归组的）──
  const offerMap = new Map();
  for (const src of detailed) {
    const key = `${src.platform}:${src.offerId || src.itemId}`;
    if (!offerMap.has(key)) {
      offerMap.set(key, {
        platform: src.platform,
        itemId: src.offerId || src.itemId,
        title: src.title,
        url: src.url,
        image: src.image || null,
        mall: src.mall,
        specs: [],
        priceLow: src.price,
        priceHigh: src.price,
      });
    }
    const offer = offerMap.get(key);
    offer.specs.push({ specName: src.specName || '', price: src.price, stock: src.stock, moq: src.moq, shipping: src.shipping });
    offer.priceLow = Math.min(offer.priceLow, src.price);
    offer.priceHigh = Math.max(offer.priceHigh, src.price);
  }

  report.candidates = {
    sources: [...offerMap.values()],
    retails: retails.map((r) => ({
      platform: r.platform,
      itemId: r.itemId,
      title: r.title,
      price: r.price,
      listPrice: r.listPrice,
      url: r.url,
      image: r.image || null,
      mall: r.mall,
    })),
  };
  report.manualStats = matchStore.stats();
  report.detailStats = detailStats;
  report.platforms = fromHistory ? (batch.results || []).map((r) => r.platform) : platforms;
  report.fromHistory = fromHistory;
  logger.info('compare', 'compare-done', `比价完成：${report.summary.groupCount} 组`, {
    detail: {
      keyword,
      groups: report.summary.groupCount,
      recommended: report.summary.recommendedCount,
      detailOk: detailStats.ok,
      detailCached: detailStats.cached,
      detailFallback: detailStats.fallback,
    },
  });
  return report;
}

// ───────────────────────── 环境 ─────────────────────────

/** 指纹自检（隔离沙箱，不联网） */
async function envAudit(platformId = null) {
  return sandboxProbe(platformId || null);
}

// ───────────────────────── 日志 ─────────────────────────

const logs = {
  query: (filter) => logger.query(filter || {}),
  queryDisk: (filter) => logger.queryDisk(filter || {}),
  clear: () => {
    const removed = logger.clear();
    logger.info('app', 'logs-cleared', `清空内存日志 ${removed} 条`);
    return { ok: true, removed };
  },
  path: () => ({ dir: logger.logDir, file: logger.logFile() }),
  /** 确保日志目录存在并返回路径（供界面打开目录） */
  ensureDir: () => {
    fs.mkdirSync(logger.logDir, { recursive: true });
    return logger.logDir;
  },
};

// ───────────────────────── 生命周期 ─────────────────────────

/** 必须在 app ready 之前调用 */
function applyAppSwitches() {
  stealth.applyAppSwitches();
}

function chromiumVersion() {
  return stealth.chromiumVersion();
}

/** 关闭所有平台视窗（CLI 退出前必须调，否则进程不退出） */
function closeAllWindows() {
  for (const win of windows.values()) {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {
      /* ignore */
    }
  }
  windows.clear();
}

module.exports = {
  // 平台与会话
  listPlatforms,
  loginState,
  getPlatformStatus,
  getAllPlatformStatuses,
  openPlatformWindow,
  navigatePlatform,
  openInApp,
  solveSlider,
  // 拉取
  fetchPlatform,
  fetchMany,
  fetchLowest,
  fetchDetail,
  fetchDropship,
  getDropship,
  captureImageSearch,
  compareProducts,
  collectCandidates,
  quotaSnapshot: quota.snapshot,
  readCandidateCache,
  writeCandidateCache,
  buildCandidatesFromRows,
  buildConfirmedGroups,
  resolveRealPlatform,
  urlResolve,
  compareConfirmed,
  diagnoseWindowState,
  compareProgressState,
  viewBatch,
  fetchState,
  // 结构化
  shapeItem,
  attachImageHashes,
  SNAPSHOT_SCHEMA_VERSION,
  summarizeBatch,
  summarizePlatform,
  parseItemPrice: priceParse.parseItemPrice,
  // 环境
  envAudit,
  chromiumVersion,
  // 队列
  queueState,
  withJobSlot,
  // 搜索历史
  recordSearch,
  listSearches,
  getSearch,
  deleteSearch,
  // 日志
  logs,
  // 生命周期
  applyAppSwitches,
  closeAllWindows,
  // 内部（仅供入口做窗口父级、焦点回收等）
  internals: { PLATFORMS, LOGIN_SIGNALS, getSession, ensureWindow, getWindow, releaseFocus, showToUser },
};
