/**
 * 自动找货 · 计划与打分（纯逻辑）
 *
 * 补的是「热点 → 热词」到「找货」之间缺的那一环：
 *   热门商品/热词 → 自动生成查询 → 去 1688 搜 → 打分 → 出「货源候选盘」
 *
 * 三条硬规矩（都是这轮实测换来的）：
 *   1. **不承诺同款**。输出只有「疑似同款 / 可替代 / 没找到」三档，
 *      每条都带证据（标题相似度、冲突字段、价格倍数）。人没点过就不能写 confirmed。
 *   2. **价格不参与判定，只做标注**。G2 实测有反例：零售 12.45 元 < 1688 14.5 元，
 *      拿倍数当门闩会把真同款杀掉（见 docs/38）。
 *   3. **冲突优先于分数**。`grouping.pairDecision` 给的冲突（类目/件数/品牌/电动）
 *      一出现就直接 reject，不看相似度 —— 这是唯一能挡住「*1个 vs *2个」这类假同款的闸门。
 *
 * 不碰网络，不碰文件；RPC 与落盘在 tools/auto_source.cjs。
 */
'use strict';

const grouping = require('./grouping.cjs');
const imageHash = require('./image_hash.cjs');
const compare = require('./compare.cjs');
const keyword = require('./keyword.cjs');

/**
 * 对外档位：
 *   confirmed   人工确认过（唯一能说「是同款」的来源）
 *   likely      疑似同款（机器判的，还要人看）
 *   comparable  同类可替代
 *   none        没找到
 */
const TIERS = ['confirmed', 'likely', 'comparable', 'none'];

/** 相似度到「同类」的门槛。低于它连同类都不算，只能算「搜到了些东西」 */
const COMPARABLE_TITLE_SIM = 0.25;

/**
 * 从热门商品状态里挑锚点。
 *
 * @param {Array} hot buildReport().hot 的结果
 * @param {{maxAnchors?:number, platforms?:string[]}} [opts]
 */
/**
 * 同一款商品的不同 SKU（1个装 / 2个装 / 1个）在热门榜上是好几条，
 * 各给一次 1688 搜索就是白花配额。去重口径：去掉噪音词和所有数字后标题相同 → 同一款。
 */
function anchorDedupeKey(title) {
  return keyword.stripNoise(title).replace(/\d+/g, '').slice(0, 40);
}

function pickAnchors(hot, opts = {}) {
  const maxAnchors = opts.maxAnchors == null ? 5 : opts.maxAnchors;
  const platforms = opts.platforms || null;
  const seen = new Set();
  const out = [];
  for (const x of hot || []) {
    if (!x || !x.title) continue;
    if (platforms && !platforms.includes(x.platform)) continue;
    const key = anchorDedupeKey(x.title);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(x);
    if (out.length >= maxAnchors) break;
  }
  return out.map((x) => ({
      id: `${x.platform}:${x.itemId}`,
      platform: x.platform,
      itemId: x.itemId,
      title: x.title,
      price: x.price == null ? null : x.price,
      url: x.url || '',
      mall: x.mall || '',
      hotScore: x.hotScore == null ? null : x.hotScore,
    }));
}

/**
 * 给每个锚点生成查询（主查询 + 备选）。
 *
 * 配额紧，所以默认每个锚点只排 1 条查询；`queriesPerAnchor=2` 时把备选也排进去，
 * 由调用方按剩余配额决定跑不跑。
 */
function buildPlan(anchors, opts = {}) {
  const queriesPerAnchor = Math.max(1, opts.queriesPerAnchor == null ? 1 : opts.queriesPerAnchor);
  return (anchors || []).map((a) => {
    const q = keyword.queriesOf(a.title, opts.category || '', 3);
    return {
      ...a,
      queries: q.queries.slice(0, queriesPerAnchor),
      allQueries: q.queries,
      noun: q.noun,
      spec: q.spec,
      querySource: q.source,
    };
  });
}

/** 纯词找货（不锚定零售商品时用）：把词直接当锚点 */
function planFromKeywords(words, opts = {}) {
  return (words || [])
    .filter(Boolean)
    .map((w) => ({
      id: `kw:${w}`,
      platform: 'keyword',
      itemId: w,
      title: String(w),
      price: null,
      url: '',
      mall: '',
      hotScore: null,
      queries: [String(w)],
      allQueries: [String(w)],
      noun: String(w),
      spec: '',
      querySource: 'given',
    }));
}

/**
 * 类目/材质/驱动方式冲突：这类判定只在 compare.judgeSame 里，
 * grouping.pairDecision 用的是另一套（件数/品牌/型号/容量/重量/工作方式）。
 * 两边都要跑 —— 少一边就会漏掉「汽车腰靠 vs 毛绒公仔」这种跨类目假同款。
 *
 * 只采信「硬冲突」：judgeSame 在没有可判信息时会退化成「规格与标题都对不上」，
 * 那只是「没法判」，不是「冲突」，不能当 reject 的理由。
 */
const SOFT_REASON = '规格与标题都对不上';

function categoryConflicts(anchor, candidate, titleSim) {
  try {
    const a = compare.extractProductSpecs(anchor.title);
    const b = compare.extractProductSpecs(candidate.title);
    const d = compare.judgeSame(a, b, titleSim);
    if (d.level !== 'conflict') return [];
    return (d.reasons || []).filter((r) => !r.includes(SOFT_REASON));
  } catch {
    return [];
  }
}

/**
 * 按查询去重。
 *
 * 热门榜经常是同一类商品刷屏（十几条毛绒公仔），按标题去重后查询仍然可能撞车
 * （全是「公仔」）。同一个查询搜两次，拿到的是同一批候选，纯浪费 1688 配额。
 * 所以真正发请求的单位是「唯一查询」，锚点挂在查询下面共享候选。
 */
function groupByQuery(plan) {
  const groups = new Map();
  for (const p of plan || []) {
    const q = (p.queries && p.queries[0]) || '';
    if (!q) continue;
    if (!groups.has(q)) groups.set(q, { query: q, anchors: [] });
    groups.get(q).anchors.push(p);
  }
  return [...groups.values()];
}

/** 数字或 null（注意 Number(null)===0，缺失值不能被当成 0） */
function num(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * 取一个数字价格。
 *
 * 为什么需要：CLI 传进来的候选是 `{price: 14.5}`，
 * 而界面传进来的是 core 的 shaped 结构 —— `price` 是 `{value, high, kind}` 对象，
 * 直接塞进表格就成了「¥[object Object]」、差价算成 NaN（2026-10-30 实测）。
 * 口径优先用 comparablePrice（无附加条件的可比价），它才是能直接相减的那个数。
 */
function priceOf(c) {
  if (!c) return null;
  const direct = num(c.comparablePrice);
  if (direct != null) return direct;
  const p = c.price;
  if (typeof p === 'number') return Number.isFinite(p) ? p : null;
  if (p && typeof p === 'object') {
    const v = num(p.value);
    if (v != null) return v;
    const h = num(p.high);
    if (h != null) return h;
  }
  return num(c.sortPrice);
}

/** 价格倍数：零售价 / 货源价。只做标注，不参与判定 */
function priceMultiple(anchorPrice, sourcePrice) {
  if (anchorPrice == null || sourcePrice == null) return null;
  if (!(sourcePrice > 0)) return null;
  return Number((anchorPrice / sourcePrice).toFixed(2));
}

/**
 * 打分用的权重（按实测标定，不是拍脑袋）。
 *
 * 在 300 对真实候选 + 117 条人工标注上量过：
 *   标题 bigram 相似度  同款 0.910 / 不同款 0.435   ← 有区分度
 *   主图 dHash 相似度   同款 0.658 / 不同款 0.705   ← 没有区分度，甚至反向
 * 所以这里把主图从 grouping 默认的 0.6 权重降到 0.25，且否决线放得很宽（0.35）——
 * 主图只用来「两边差得太离谱就别硬凑」，判同款主要靠标题和规格。
 * （同一张图被搬运的情况，用 imageId 精确相等来抓，比 dHash 可靠。）
 */
const SCORE_OPTS = { weightImage: 0.25, weightTitle: 0.75, imageVeto: 0.35 };

/**
 * 给一个锚点下的候选打分。
 *
 * @param {object} anchor  {title, price}
 * @param {Array} candidates 1688 候选（{itemId,title,price,url,image,...}）
 * @returns {{tier:string, items:Array, counts:object}}
 */
function scoreCandidates(anchor, candidates, opts = {}) {
  // 人工确认库：确认过的直接算 confirmed，打回过的直接否掉——
  // 已经有人看过的东西不该再让机器猜一遍，也不该再花配额去判。
  const confirmedSet = (opts.manual && opts.manual.confirmed) || new Set();
  const rejectedSet = (opts.manual && opts.manual.rejected) || new Set();
  const pairOf = (c) => `${c.platform || '1688'}:${c.itemId}`;
  const scored = [];
  for (const c of candidates || []) {
    if (!c || !c.title) continue;
    const decision = grouping.pairDecision(
      // 锚点必须带 imageHash：grouping 只在「两边都有指纹」时才算图相似度
      {
        platform: anchor.platform || '',
        itemId: anchor.itemId || '',
        title: anchor.title,
        imageHash: anchor.imageHash || null,
      },
      { platform: c.platform || '1688', itemId: c.itemId, title: c.title, imageHash: c.imageHash || null },
      SCORE_OPTS
    );

    const price = priceOf(c);
    const manualKey = pairOf(c);
    const manuallyConfirmed = confirmedSet.has(manualKey);
    const manuallyRejected = rejectedSet.has(manualKey);
    // 同一张图被搬到两个平台 → imageId 精确相等，比 dHash 可靠得多
    const anchorImageId = imageHash.imageId(anchor.image || '');
    const candImageId = imageHash.imageId(c.image || '');
    const sameImage = Boolean(anchorImageId && candImageId && anchorImageId === candImageId);

    // 两套冲突合并去重：grouping 的（件数/品牌/型号/容量）+ compare 的（类目/材质/驱动方式）
    const conflicts = [
      ...new Set([...(decision.conflicts || []), ...categoryConflicts(anchor, c, decision.titleSim)]),
    ];
    // 人工确认过的一律采信（人工结论优先于机器冲突判定）；
    // 打回过的附上原因，让人知道这是自己以前判的，不是这次算出来的。
    let manualReason = '';
    if (manuallyConfirmed) conflicts.length = 0;
    if (manuallyRejected) manualReason = '你之前判过：不是同款';
    // 同一张图 = 强证据，但**件数/类目冲突照样能否掉它**（*1个 vs *2个 就是同图不同 SKU）
    if (sameImage && !conflicts.length) {
      decision.reasons.push('同一张主图（imageId 一致）');
    }
    let tier;
    if (manuallyRejected) tier = 'rejected';
    else if (manuallyConfirmed) tier = 'confirmed';
    else if (conflicts.length) tier = 'rejected';
    else if (decision.same) tier = 'likely';
    else if (decision.titleSim >= COMPARABLE_TITLE_SIM) tier = 'comparable';
    else tier = 'weak';

    scored.push({
      platform: c.platform || '1688',
      itemId: c.itemId,
      title: c.title,
      price: priceOf(c),
      url: c.url || '',
      image: c.image || '',
      moq: c.moq || null,
      // 打分证据
      tier,
      titleSim: decision.titleSim,
      score: decision.score,
      confidence: decision.confidence,
      basis: decision.basis,
      conflicts: manualReason ? [manualReason, ...conflicts] : conflicts,
      reasons: manualReason ? [manualReason, ...decision.reasons] : decision.reasons,
      manuallyConfirmed,
      needsImageCheck: decision.needsImageCheck,
      imageSim: decision.imageSim,
      sameImage,
      priceMultiple: priceMultiple(num(anchor.price), price),
      rankRaw: c.rankRaw == null ? null : c.rankRaw,
    });
  }

  // 排序：先按档位，再按相似度、再按价格倍数（倍数只影响顺序，不影响判定）
  const tierOrder = { confirmed: 0, likely: 1, comparable: 2, weak: 3, rejected: 4 };
  scored.sort(
    (a, b) =>
      tierOrder[a.tier] - tierOrder[b.tier] ||
      b.titleSim - a.titleSim ||
      (a.price == null ? Infinity : a.price) - (b.price == null ? Infinity : b.price)
  );

  const counts = { confirmed: 0, likely: 0, comparable: 0, weak: 0, rejected: 0 };
  for (const s of scored) counts[s.tier] += 1;

  // 对外只报三档：rejected 不进货盘，weak 也不进
  let tierOut = 'none';
  if (counts.confirmed > 0) tierOut = 'confirmed';
  else if (counts.likely > 0) tierOut = 'likely';
  else if (counts.comparable > 0) tierOut = 'comparable';

  return {
    tier: tierOut,
    // 货盘只放前 3 条「不是 rejected/weak」的
    items: scored
      .filter((s) => s.tier === 'confirmed' || s.tier === 'likely' || s.tier === 'comparable')
      .slice(0, 3),
    counts,
    rejected: scored.filter((s) => s.tier === 'rejected'),
    all: scored,
  };
}

/**
 * 汇总成一盘货。
 *
 * @param {Array<{plan:object, candidates:Array}>} results
 */
function summarize(results, opts = {}) {
  const rows = (results || []).map(({ plan, candidates }) => {
    const scored = scoreCandidates(plan, candidates);
    return {
      anchor: {
        id: plan.id,
        platform: plan.platform,
        itemId: plan.itemId,
        title: plan.title,
        price: plan.price,
        url: plan.url,
        mall: plan.mall,
      },
      queries: plan.queries || [],
      queryUsed: plan.queryUsed || (plan.queries || [])[0] || '',
      tier: scored.tier,
      sources: scored.items,
      counts: scored.counts,
      rejectedSample: scored.rejected.slice(0, 3).map((r) => ({ title: r.title, conflicts: r.conflicts })),
      candidateCount: (candidates || []).length,
    };
  });

  const totals = {
    anchors: rows.length,
    confirmed: rows.filter((r) => r.tier === 'confirmed').length,
    likely: rows.filter((r) => r.tier === 'likely').length,
    comparable: rows.filter((r) => r.tier === 'comparable').length,
    none: rows.filter((r) => r.tier === 'none').length,
    sourcesOffered: rows.reduce((n, r) => n + r.sources.length, 0),
  };

  return {
    generatedAt: new Date().toISOString(),
    disclaimer: '未核同款：这里的「疑似同款」只是标题+规格的粗筛结果，不是已确认的同款，也不是利润承诺。',
    totals,
    rows,
  };
}

module.exports = {
  TIERS,
  groupByQuery,
  COMPARABLE_TITLE_SIM,
  SCORE_OPTS,
  pickAnchors,
  buildPlan,
  planFromKeywords,
  priceMultiple,
  priceOf,
  scoreCandidates,
  summarize,
};
