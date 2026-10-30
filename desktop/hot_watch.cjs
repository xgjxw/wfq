/**
 * 热门商品监听 + 热点词提炼（纯逻辑）
 *
 * 目标（用户 2026-10-30 提的）：监测热点 → 自动提炼热点词 → 拿去搜商品；
 * 同时盯着最近新冒出来的热门商品。
 *
 * 数据从哪来：
 *   慢慢买的搜索地址本身就带 `c=discount`（`desktop/extractors/manmanbuy.cjs`），
 *   即搜的就是**折扣频道**；提取器还会带出 `listed_at`（发布时间）、
 *   `list_price_text`（划线原价）、`mall`（所属商城）。
 *   所以「最近冒出来的 + 折扣力度大的」是现成信号，不用另接热点 API。
 *   购物党做补充：它的卡片能还原成 jd/taobao/pdd/douyin/1688 的真实链接。
 *
 * 刻意不做的事：
 *   - 不把「互动量/浏览」当销量（docs/09 §3 已定）；这里只用价格、折扣、出现频次。
 *   - 不猜热度。热词只统计「覆盖了多少条不同的商品」，够了才上榜。
 *
 * 纯函数，不碰网络；落盘由 tools/hot_watch.cjs 负责。
 */
'use strict';

const keyword = require('./keyword.cjs');
const priceParse = require('./price_parse.cjs');

const STATE_VERSION = 1;
const DAY = 24 * 60 * 60 * 1000;

function keyOf(platform, itemId) {
  return `${platform}|${itemId == null ? '' : String(itemId).trim()}`;
}

function num(v) {
  // Number(null) === 0 —— 直接把缺失值变成「¥0 划线价」，报告里就冒出假折扣
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null;
}

/**
 * 把一条抓取结果归一成监听记录。
 *
 * @param {object} raw 提取器返回的原始条目（price_text / list_price_text / listed_at / mall …）
 * @param {{platform:string, keyword?:string, at?:string}} ctx
 */
/**
 * 搜索页会把「猜你喜欢」这类推荐位卡片一起抓下来（实测：搜「毛绒公仔」
 * 返回依视路镜片、登山跑鞋、电动摩托车）。这些不是这次搜索的结果，
 * 进了状态库会污染热词统计，所以按「标题和查询词有共同二字组」先筛一道。
 */
function relevantTo(title, query) {
  const q = keyword.bigrams(query || '');
  if (!q.size) return true; // 没有查询词就不筛
  const t = keyword.bigrams(title || '');
  for (const g of q) if (t.has(g)) return true;
  return false;
}

function normalizeItem(raw, ctx) {
  const platform = (ctx && ctx.platform) || raw.platform || 'unknown';
  const itemId = raw.id != null ? raw.id : raw.itemId != null ? raw.itemId : raw.item_id;
  if (itemId == null || itemId === '') return null;

  const priceText = raw.price_text || raw.priceText || '';
  const listText = raw.list_price_text || raw.listPriceText || '';
  const parsed = priceParse.parseItemPrice(priceText, { rawListPrice: listText, title: raw.title });
  const price = num(parsed.price && parsed.price.value);
  const listPrice = num(parsed.listPrice);

  const title = String(raw.title || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  const query = (ctx && ctx.keyword) || '';
  if (query && !relevantTo(title, query)) return null;

  const at = (ctx && ctx.at) || new Date().toISOString();
  return {
    platform,
    itemId: String(itemId),
    key: keyOf(platform, itemId),
    title,
    url: raw.url || raw.real_url || '',
    realUrl: raw.real_url || '',
    image: raw.image_url || raw.imageUrl || '',
    mall: raw.mall || '',
    price: price,
    listPrice: listPrice,
    // 折扣：只在不带条件、且划线价确实更高时才算，避免把「新人价」当成折扣
    discount: priceBasis(parsed) === 'plain' && listPrice && price && listPrice > price
      ? round2(1 - price / listPrice)
      : null,
    keyword: (ctx && ctx.keyword) || '',
    listedAt: raw.listed_at || '',
    reviewCount: reviewCountOf(raw),
    handPrice: handPriceOf(raw),
    signals: String(raw.price_signal || '').split(/[\s,，/|]+/).filter(Boolean),
    // 比价站会直接标「历史新低」，这比我们自己算折扣更可信
    historicalLow: /历史新低|新低|天低价|近\d+天最低/.test(`${raw.price_signal || ''} ${raw.text || ''}`),
    firstSeenAt: at,
    at,
  };
}

/** 评论数：提取器把「100万评论」写在 text 里，这是「热度」的可用代理（不是销量） */
function reviewCountOf(raw) {
  const blob = `${raw.text || ''} ${raw.price_text || ''} ${raw.list_price_text || ''}`;
  const m = blob.match(/([\d.]+)\s*(万|亿)?\s*\+?\s*评论/);
  if (!m) return null;
  const base = Number(m[1]);
  if (!Number.isFinite(base)) return null;
  const mult = m[2] === '亿' ? 1e8 : m[2] === '万' ? 1e4 : 1;
  return Math.round(base * mult);
}

/**
 * 到手价：比价站卡片里会写「¥70.00 ¥59.50 到手价」或「到手价:59.5」。
 *
 * 口径：**只记录、不替换标价**。docs/09 §4 已定「券后/到手价不能当确定到手价」，
 * 所以它单独一列，算折扣仍然只用可信的划线价。
 */
function handPriceOf(raw) {
  const blob = `${raw.text || ''}`;
  const m1 = blob.match(/到手价\s*[:：]?\s*¥?\s*([\d.]+)/);
  if (m1) return num(m1[1]);
  const m2 = blob.match(/¥\s*([\d.]+)\s*¥\s*([\d.]+)\s*到手价/);
  if (m2) return num(m2[2]);
  return null;
}

/** 价格口径：只有 plain 价才敢拿来算折扣 */
function priceBasis(parsed) {
  return (parsed && parsed.priceBasis) || 'unknown';
}

/**
 * 把一轮抓取并进长期状态。
 *
 * 状态结构：
 *   { version, items: { "manmanbuy|596500959": {...} }, rounds: [{at, platform, keyword, count, newCount, dropCount}] }
 *
 * 记录只增不删（价格历史要靠它）。单轮里的条目如果已存在：
 *   - seenCount +1、lastSeenAt 刷新
 *   - priceLow / priceHigh 更新
 *   - 价格相对上一次**下降**时记一次 drop
 */
function applyRound(state, round) {
  const next = {
    version: STATE_VERSION,
    items: { ...((state && state.items) || {}) },
    rounds: [...((state && state.rounds) || [])],
  };

  const newItems = [];
  const priceDrops = [];
  const seen = [];

  for (const raw of (round && round.items) || []) {
    const item = normalizeItem(raw, round);
    if (!item || !item.title) continue;
    const prev = next.items[item.key];

    if (!prev) {
      next.items[item.key] = {
        ...item,
        firstSeenAt: item.at,
        lastSeenAt: item.at,
        seenCount: 1,
        priceLow: item.price,
        priceHigh: item.price,
        keywords: item.keyword ? [item.keyword] : [],
        history: item.price == null ? [] : [{ at: item.at, price: item.price }],
      };
      newItems.push(next.items[item.key]);
      seen.push(next.items[item.key]);
      continue;
    }

    const rec = { ...prev };
    rec.lastSeenAt = item.at;
    rec.seenCount = (prev.seenCount || 1) + 1;
    rec.title = item.title || prev.title;
    rec.url = item.url || prev.url;
    rec.image = item.image || prev.image;
    rec.mall = item.mall || prev.mall;
    if (item.keyword && !(rec.keywords || []).includes(item.keyword)) {
      rec.keywords = [...(rec.keywords || []), item.keyword];
    }
    if (item.reviewCount != null) rec.reviewCount = Math.max(rec.reviewCount || 0, item.reviewCount);
    if (item.handPrice != null) rec.handPrice = item.handPrice;
    if (item.historicalLow) rec.historicalLow = true;
    if (item.listedAt) rec.listedAt = item.listedAt;
    if ((item.signals || []).length) {
      rec.signals = [...new Set([...(rec.signals || []), ...item.signals])];
    }
    if (item.price != null) {
      if (prev.price != null && item.price < prev.price) {
        priceDrops.push({
          key: rec.key,
          title: rec.title,
          from: prev.price,
          to: item.price,
          pct: round2(prev.price > 0 ? (prev.price - item.price) / prev.price : null),
          at: item.at,
        });
      }
      rec.price = item.price;
      rec.discount = item.discount == null ? prev.discount : item.discount;
      rec.listPrice = item.listPrice == null ? prev.listPrice : item.listPrice;
      rec.priceLow = num(prev.priceLow) == null ? item.price : Math.min(prev.priceLow, item.price);
      rec.priceHigh = num(prev.priceHigh) == null ? item.price : Math.max(prev.priceHigh, item.price);
      rec.history = [...(prev.history || []), { at: item.at, price: item.price }].slice(-60);
    }
    next.items[rec.key] = rec;
    seen.push(rec);
  }

  next.rounds = [
    ...next.rounds,
    {
      at: (round && round.at) || new Date().toISOString(),
      platform: (round && round.platform) || '',
      keyword: (round && round.keyword) || '',
      count: seen.length,
      newCount: newItems.length,
      dropCount: priceDrops.length,
    },
  ].slice(-500);

  return { state: next, newItems, priceDrops, seen };
}

/**
 * 生成「最近的热门商品 + 热点词」报告。
 *
 * 热门分（hotScore）明说口径，别让人误当销量：
 *   新出现（窗口内）+ 反复出现（seenCount）+ 折扣力度
 *   hotScore = seenCount*1 + (窗口内新出现 ? 3 : 0) + min(discount*10, 5)
 */
function buildReport(state, opts = {}) {
  const onlyLow = Boolean(opts.onlyLow);
  const now = opts.now ? new Date(opts.now).getTime() : Date.now();
  const days = opts.days == null ? 7 : opts.days;
  const since = now - days * DAY;
  const minDocFreq = opts.minDocFreq == null ? 2 : opts.minDocFreq;
  const limit = opts.limit == null ? 40 : opts.limit;

  const all = Object.values((state && state.items) || {});
  const recent = all.filter((it) => {
    if (onlyLow && !it.historicalLow) return false;
    const t = Date.parse(it.lastSeenAt || it.firstSeenAt || 0);
    return Number.isFinite(t) && t >= since;
  });

  const scored = recent.map((it) => {
    const first = Date.parse(it.firstSeenAt || 0);
    const isNew = Number.isFinite(first) && first >= since;
    const disc = num(it.discount);
    const keywordHits = (it.keywords || []).length || 1;
    const reviews = num(it.reviewCount);
    const parts = {
      seen: it.seenCount || 1,
      keywordHits: (keywordHits - 1) * 2,
      isNew: isNew ? 3 : 0,
      // 「历史新低」不参与打分：慢慢买折扣频道**每条**都标新低，加了就是全站并列。
      // 它是页面级属性，只当标签和筛选条件（--only-low）。
      reviews: reviews == null ? 0 : Number(Math.min(Math.log10(1 + reviews), 3).toFixed(2)),
      discount: disc == null ? 0 : Number(Math.min(disc * 10, 5).toFixed(2)),
    };
    const hotScore = Number(Object.values(parts).reduce((a, b) => a + b, 0).toFixed(2));
    return {
      key: it.key,
      platform: it.platform,
      itemId: it.itemId,
      title: it.title,
      mall: it.mall,
      url: it.realUrl || it.url,
      price: it.price,
      listPrice: it.listPrice,
      discount: it.discount,
      priceLow: it.priceLow,
      seenCount: it.seenCount,
      keywordHits,
      reviewCount: it.reviewCount == null ? null : it.reviewCount,
      handPrice: it.handPrice == null ? null : it.handPrice,
      historicalLow: Boolean(it.historicalLow),
      signals: it.signals || [],
      listedAt: it.listedAt || '',
      scoreParts: parts,
      firstSeenAt: it.firstSeenAt,
      lastSeenAt: it.lastSeenAt,
      isNew,
      hotScore,
    };
  });

  scored.sort(
    (a, b) =>
      b.hotScore - a.hotScore ||
      (b.reviewCount || 0) - (a.reviewCount || 0) ||
      b.seenCount - a.seenCount ||
      (b.discount || 0) - (a.discount || 0) ||
      a.title.localeCompare(b.title)
  );

  // 热词只从「窗口内出现过的商品」里提炼，避免历史旧词一直压在榜首
  const terms = keyword.extractHotTerms(
    recent.map((it) => ({ title: it.title, category: '', at: it.lastSeenAt })),
    { minDocFreq, limit: opts.termLimit == null ? 20 : opts.termLimit }
  );
  const attributes = keyword.extractAttributes(
    recent.map((it) => ({ title: it.title })),
    opts.attrLimit == null ? 12 : opts.attrLimit
  );

  return {
    generatedAt: new Date(now).toISOString(),
    windowDays: days,
    totals: {
      items: all.length,
      recent: recent.length,
      newInWindow: scored.filter((x) => x.isNew).length,
      rounds: ((state && state.rounds) || []).length,
    },
    hot: scored.slice(0, limit),
    terms,
    attributes,
  };
}

/**
 * 把热词报告变成词包（`config/keyword-packs/*.json` 同构），
 * 后续直接喂给 packs.fetch_pack_items 就能开搜。
 *
 * 只收「词典命中」或「覆盖 ≥2 条商品」的词 —— 热点词的价值在能搜出东西，
 * 单个商品里蹦出来的怪词搜出去只会浪费配额。
 */
/**
 * 已知的「不是词」的碎片。后缀法能抓到词表外的新品类（这轮抓到了抱枕被、腰枕），
 * 代价是会漏出粘连碎片。清单短，遇到就加，比调阈值稳。
 */
const SUFFIX_BLACKLIST = new Set(['靠套', '载枕', '用座椅', '枕靠枕', '靠套']);

function packFromReport(report, meta = {}) {
  const id = meta.id || `hot-${new Date(report.generatedAt).toISOString().slice(0, 10)}`;
  const minDocFreq = meta.minDocFreq == null ? 2 : meta.minDocFreq;
  const picked = (report.terms || [])
    .filter((t) => {
      if (!t.term || SUFFIX_BLACKLIST.has(t.term)) return false;
      // 词典词直接收；后缀词要求覆盖更多（碎片基本都低频）
      return t.kind === 'dict' || t.docFreq >= Math.max(3, minDocFreq);
    })
    // 词典词优先，其次按覆盖数
    .sort((a, b) => (a.kind === 'dict' ? 0 : 1) - (b.kind === 'dict' ? 0 : 1) || b.docFreq - a.docFreq);
  const keywords = [...new Set(picked.map((t) => t.term))].slice(0, meta.maxKeywords == null ? 20 : meta.maxKeywords);
  return {
    id,
    theme: meta.theme || `热点词包 ${new Date(report.generatedAt).toISOString().slice(0, 10)}`,
    min_groups: meta.minGroups == null ? 10 : meta.minGroups,
    source_platforms: meta.sourcePlatforms || ['1688'],
    retail_platforms: meta.retailPlatforms || ['manmanbuy'],
    gap_seconds: 45,
    gap_seconds_by_side: { source: 45, retail: 20 },
    note: `由 hot_watch 自动生成：窗口 ${report.windowDays} 天，覆盖 ${report.totals.recent} 条在售商品。词表来自标题频次，非人工编辑。`,
    keywords,
  };
}

module.exports = {
  STATE_VERSION,
  DAY,
  keyOf,
  normalizeItem,
  applyRound,
  buildReport,
  packFromReport,
};
