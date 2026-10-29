/**
 * 同款分组（docs/32 §4 迭代 3 第 1–3 条）
 *
 * 目标：给「疑似同款」建议 + 置信度。**只是建议**，最终由人确认（写进 matches.json）。
 *
 * 四条设计决定（前两条是踩坑得来的）：
 *   1. **不做传递闭包**：A~B、B~C 不能因此把三件并成一组，否则整类商品会连成一片。
 *   2. **组内最多 4 个**，超过就只保留最像的那几个。
 *   3. **规格冲突一票否决**：容量 / 件数 / 重量 / 品牌型号 / 电动 vs 手压，冲突就不并组。
 *   4. 主图 hash 有就用（权重大），没有就只看标题，并且**置信度打折**。
 *
 * 尺码（S/M/L/2XL）不同**不算**冲突：那是同款不同 SKU，价格差异本身就是要比的东西。
 */
'use strict';

const imageHash = require('./image_hash.cjs');

const DEFAULTS = {
  threshold: 0.55,
  maxGroupSize: 4,
  /** 组内每个平台最多保留几条代表（跨平台价差是核心，所以默认 1） */
  maxPerPlatform: 1,
  weightImage: 0.6,
  weightTitle: 0.4,
  noImagePenalty: 0.9, // 没有主图 hash 时，置信度打折
  imageVeto: 0.6, // 两边都有主图 hash 且相似度低于它 → 一票否决
  titleNeedsImage: 0.85, // 标题极像但没有主图证据 → 只能给"待确认"
  specGapPenalty: 0.12, // 一边写了规格（40件套/500ml）、另一边没写 → 阈值上抬
};

/** 中文按二字组切，英文数字按词切 */
function titleTokens(title) {
  const s = String(title || '').toLowerCase().replace(/[\s\-_/|,，。·（）()【】\[\]「」*]+/g, '');
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  (String(title || '').toLowerCase().match(/[a-z]{2,}|\d{3,}/g) || []).forEach((w) => set.add(w));
  return set;
}

/** 包含度：|交| / min(|A|,|B|) —— 一条是另一条子集时很高 */
function containment(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / Math.min(a.size, b.size);
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/**
 * 常见品牌表：品牌不同 → 一票否决。
 * 没有品牌词典时，「欣格婴儿积木…」和「泰迪拾光婴儿积木…」标题重合度 0.88，
 * 会被误判成同款。表可以继续加；没收录的品牌不影响其它规则。
 */
const BRANDS = [
  '欣格', '泰迪拾光', '布鲁奇', '乐乐鱼', 'hape', '骆驼', '探路者', '马克华菲',
  '志高', '奥克斯', '苏泊尔', '小熊', '美的', '九阳', '格力', '京严', '京冇',
  '荣事达', '榄茵', '美厨', 'maxcook', '佳帮手', '洁比世', '妙洁', '3m',
  '南极人', '花花公子', '回力', '得力', '晨光', '小米', '华为', '倍思', '绿联',
];

/** 标题里出现的品牌（小写比较） */
function brandsIn(title) {
  const t = String(title || '').toLowerCase();
  return BRANDS.filter((b) => t.includes(b));
}

/** 规格画像：只抽能"一票否决"的那几类 */
function specProfile(title) {
  const t = String(title || '');
  const lower = t.toLowerCase();

  const capMatch = lower.match(/(\d+(?:\.\d+)?)\s*(ml|毫升|l|升|oz)/);
  let capacity = null;
  if (capMatch) {
    const v = Number(capMatch[1]);
    const unit = capMatch[2];
    if (Number.isFinite(v)) capacity = unit === 'l' || unit === '升' ? v * 1000 : unit === 'oz' ? v * 29.57 : v;
  }

  const wtMatch = lower.match(/(\d+(?:\.\d+)?)\s*(kg|千克|公斤|g|克)/);
  let weight = null;
  if (wtMatch) {
    const v = Number(wtMatch[1]);
    const unit = wtMatch[2];
    if (Number.isFinite(v)) weight = unit === 'kg' || unit === '千克' || unit === '公斤' ? v * 1000 : v;
  }

  // 件数：*1个 / 2件装 / 53块 / 100抽 —— 这些不同就是不同 SKU
  const countMatches = [...lower.matchAll(/(\d+)\s*(个|件|片|抽|卷|包|套|只|支|瓶|条|张|盒|袋|双|块)/g)];
  const counts = countMatches.map((m) => ({ n: Number(m[1]), unit: m[2] }));

  const sizes = [...lower.matchAll(/(\d+(?:\.\d+)?)\s*(cm|mm|寸|米)/g)].map((m) => ({ n: Number(m[1]), unit: m[2] }));

  // 型号：A7W217127 / E9858 / YSJ-D05U2 这类
  const models = [...t.matchAll(/\b[A-Z]{1,5}[-]?[A-Z0-9]{2,}\d[A-Z0-9-]{2,}\b/g)].map((m) => m[0].toUpperCase());

  // 工作方式：电动 vs 手压
  const manual = /手压|手动|按压|手按/.test(t);
  const electric = /电动|充电|自动|电泵|插电/.test(t);
  const mode = electric && !manual ? 'electric' : manual && !electric ? 'manual' : electric && manual ? 'mixed' : null;

  return { capacity, weight, counts, sizes, models: [...new Set(models)], mode };
}

function near(a, b, tolerance = 0.05) {
  if (a == null || b == null) return true;
  const m = Math.max(Math.abs(a), Math.abs(b)) || 1;
  return Math.abs(a - b) / m <= tolerance;
}

/**
 * 规格冲突：返回冲突原因数组，非空即"绝不能并到一组"
 */
function specConflicts(a, b) {
  const pa = specProfile(a.title);
  const pb = specProfile(b.title);
  const out = [];

  if (pa.capacity != null && pb.capacity != null && !near(pa.capacity, pb.capacity, 0.02)) {
    out.push(`容量不同（${pa.capacity}ml vs ${pb.capacity}ml）`);
  }
  if (pa.weight != null && pb.weight != null && !near(pa.weight, pb.weight, 0.1)) {
    out.push(`重量不同（${pa.weight}g vs ${pb.weight}g）`);
  }
  // 逐单位比较，不能取「最大值」：
  // 「40抽×30包」和「40抽×10包」按最大值都是 40，就漏了 30 包 vs 10 包的差异。
  if (pa.counts.length && pb.counts.length) {
    const unitMap = (list) => {
      const m = new Map();
      for (const c of list) {
        // 同一单位出现多次时取最大的那个（避免「3层40抽」把层数当抽数）
        if (!m.has(c.unit) || c.n > m.get(c.unit)) m.set(c.unit, c.n);
      }
      return m;
    };
    const ma = unitMap(pa.counts);
    const mb = unitMap(pb.counts);
    for (const [unit, na] of ma) {
      if (!mb.has(unit)) continue;
      const nb = mb.get(unit);
      if (!near(na, nb, 0.01)) {
        out.push(`件数不同（${na}${unit} vs ${nb}${unit}）`);
        break;
      }
    }
  }
  if (pa.mode && pb.mode && pa.mode !== 'mixed' && pb.mode !== 'mixed' && pa.mode !== pb.mode) {
    out.push(`工作方式不同（${pa.mode} vs ${pb.mode}）`);
  }
  const brandA = brandsIn(a.title);
  const brandB = brandsIn(b.title);
  if (brandA.length && brandB.length && !brandA.some((x) => brandB.includes(x))) {
    out.push(`品牌不同（${brandA[0]} vs ${brandB[0]}）`);
  }
  if (pa.models.length && pb.models.length) {
    const same = pa.models.some((m) => pb.models.some((x) => x === m || x.startsWith(m) || m.startsWith(x)));
    if (!same) out.push(`型号不同（${pa.models[0]} vs ${pb.models[0]}）`);
  }
  return out;
}

/**
 * 一边有规格、另一边没有 → 「规格不明」
 *
 * 实测坑：`儿童水果蔬菜切切乐玩具` 与 `…果蔬40件套` 标题重合 64%，被判成同款，
 * 但一个是单品、一个是 40 件套，价格差 3 倍。单边缺规格必须提高门槛。
 */
function specGapOf(pa, pb) {
  const aHas = pa.counts.length > 0 || pa.capacity != null || pa.weight != null;
  const bHas = pb.counts.length > 0 || pb.capacity != null || pb.weight != null;
  if (!aHas && !bHas) return null;
  if (aHas === bHas) return null;
  const present = aHas ? pa : pb;
  const spec = present.counts.length ? `${present.counts[0].n}${present.counts[0].unit}` : present.capacity ? `${present.capacity}ml` : `${present.weight}g`;
  return `一边标了 ${spec}，另一边没写规格`;
}

/** 单对判定：给建议 + 理由 + 冲突 */
function pairDecision(a, b, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const ta = titleTokens(a.title);
  const tb = titleTokens(b.title);
  // 纯 jaccard 对跨平台太严：一条标题常带着品牌词、促销词，另一条没有。
  // 掺一半包含度，能把「子集关系」认出来，同时不会把不相关的并进来。
  const titleSim = 0.55 * jaccard(ta, tb) + 0.45 * containment(ta, tb);

  let imageSim = null;
  if (a.imageHash && b.imageHash) imageSim = imageHash.similarity(a.imageHash, b.imageHash);

  const conflicts = specConflicts(a, b);
  const specGap = specGapOf(specProfile(a.title), specProfile(b.title));
  // 两边都有主图 hash 且不像 → 同标题也可能是不同商品（G19 就是标题一模一样、主图不同）
  if (imageSim != null && imageSim < cfg.imageVeto) {
    conflicts.push(`主图不像（相似 ${(imageSim * 100).toFixed(0)}%）`);
  }

  let score;
  let basis;
  if (imageSim != null) {
    score = imageSim * cfg.weightImage + titleSim * cfg.weightTitle;
    basis = 'image+title';
  } else {
    // 没有主图时只能靠标题：判定阈值不打折，但**置信度**打折（给人看到的数字更保守）
    score = titleSim;
    basis = 'title-only';
  }

  const reasons = [];
  if (specGap) reasons.push(specGap);
  if (imageSim != null) reasons.push(`主图相似 ${(imageSim * 100).toFixed(0)}%`);
  reasons.push(`标题重合 ${(titleSim * 100).toFixed(0)}%`);
  if (conflicts.length) reasons.push(...conflicts);

  // 没有主图 hash、但标题极像：可能是同款，也可能是「标题抄了、图不一样」。
  // 这种只能给"待确认"，不让它冒充确定结论。
  const needsImageCheck = imageSim == null && titleSim >= cfg.titleNeedsImage && conflicts.length === 0;

  // 单边缺规格时把门槛抬高（宁可漏并，也不要把单品和 40 件套并在一起）
  const effectiveThreshold = cfg.threshold + (specGap ? cfg.specGapPenalty : 0);
  const same = conflicts.length === 0 && score >= effectiveThreshold;
  let confBase = imageSim != null ? score : score * cfg.noImagePenalty;
  if (needsImageCheck) confBase = Math.min(confBase, 0.5); // 压低，界面显示"待确认"
  if (specGap) confBase *= 0.8; // 规格不明，置信度打八折
  const confidence = Math.max(0, Math.min(1, conflicts.length ? Math.min(confBase, 0.35) : confBase));

  return {
    same,
    needsImageCheck,
    specGap,
    score: Number(score.toFixed(3)),
    confidence: Number(confidence.toFixed(3)),
    titleSim: Number(titleSim.toFixed(3)),
    imageSim,
    conflicts,
    basis,
    reasons: needsImageCheck ? [...reasons, '缺主图证据，只能待确认'] : reasons,
  };
}

/**
 * 给一批商品建议分组（迭代 3 查价页用）
 *
 * 注意：**两两判定 + 组大小上限**，不做传递闭包。
 * @param {Array<{platform,itemId,title,imageHash?}>} items
 */
function suggestGroups(items, opts = {}) {
  const cfg = { ...DEFAULTS, ...opts };
  const list = (items || []).filter((it) => it && it.title);
  const keyOf = (it) => `${it.platform}:${it.itemId}`;

  /**
   * 第一层：同平台内部先「去重」
   *
   * 为什么必须这一步：同一个平台（尤其淘宝同店）会返回同标题、差 1 块钱的多条。
   * 它们天然属于同一个报价簇，**不需要**占用组内名额。以前直接跨全量贪心聚类，
   * 淘宝自己的几条近重复就把 4 个名额吃满，真正的跨平台价差反而进不来。
   */
  const byPlatform = new Map();
  for (const it of list) {
    if (!byPlatform.has(it.platform)) byPlatform.set(it.platform, []);
    byPlatform.get(it.platform).push(it);
  }

  const reps = []; // 每个平台内部的报价簇代表
  for (const [, bucket] of byPlatform) {
    const usedLocal = new Set();
    for (let i = 0; i < bucket.length; i += 1) {
      const head = bucket[i];
      if (usedLocal.has(keyOf(head))) continue;
      const cluster = [head];
      usedLocal.add(keyOf(head));
      for (let j = i + 1; j < bucket.length; j += 1) {
        const cand = bucket[j];
        if (usedLocal.has(keyOf(cand))) continue;
        const d = pairDecision(head, cand, cfg);
        if (!d.same) continue;
        cluster.push(cand);
        usedLocal.add(keyOf(cand));
      }
      // 代表取这一簇里最便宜的（价格低的那个才是要比的）
      cluster.sort((a, b) => (a.price ?? Infinity) - (b.price ?? Infinity));
      reps.push({ rep: cluster[0], extras: cluster.slice(1), platform: head.platform });
    }
  }

  /**
   * 第二层：只在**不同平台**之间做同款配对
   *
   * 核心价值是跨平台价差，所以组内每个平台默认只留 1 条代表（maxPerPlatform）。
   */
  const maxPerPlatform = cfg.maxPerPlatform || 1;
  const usedRep = new Set();
  const groups = [];

  const repItems = reps.map((r) => r.rep);
  for (let i = 0; i < reps.length; i += 1) {
    const base = reps[i];
    const baseKey = keyOf(base.rep);
    if (usedRep.has(baseKey)) continue;

    const members = [base.rep];
    const extras = [...base.extras];
    const platforms = new Set([base.platform]);
    usedRep.add(baseKey);

    for (let j = 0; j < reps.length && members.length < cfg.maxGroupSize; j += 1) {
      if (i === j) continue;
      const cand = reps[j];
      const ck = keyOf(cand.rep);
      if (usedRep.has(ck)) continue;
      if (cand.platform === base.platform && maxPerPlatform <= 1) continue; // 同平台不再进
      const d = pairDecision(base.rep, cand.rep, cfg);
      if (!d.same) continue;
      if (!platforms.has(cand.platform) && platforms.size >= cfg.maxGroupSize) continue;
      members.push(cand.rep);
      extras.push(...cand.extras);
      platforms.add(cand.platform);
      usedRep.add(ck);
    }

    // 置信度：取组内最弱的那一对，别用最好看的那个
    let confidence = 0;
    /** 待确认：组内有对「缺主图证据」或「有冲突但仍被并进来」的（V3.2 #9） */
    let needsReview = 0;
    if (members.length > 1) {
      const pairs = members.slice(1).map((m) => pairDecision(base.rep, m, cfg));
      confidence = Math.min(...pairs.map((d) => d.confidence));
      needsReview = pairs.filter((d) => d.needsImageCheck || d.conflicts.length > 0).length;
    }

    const priced = members.map((m) => m.price).filter((v) => typeof v === 'number');
    const spread = priced.length >= 2 ? Number((Math.max(...priced) / Math.min(...priced)).toFixed(2)) : null;

    groups.push({
      head: base.rep,
      members,
      extras,
      platformCount: platforms.size,
      platforms: [...platforms],
      spread,
      /** 只有 1 个平台：不是"没配上"，而是这个平台上暂时只有这一家 */
      solo: platforms.size < 2,
      confidence,
      needsReview,
      basis: members.length > 1 ? 'cross-platform' : 'solo',
    });
  }

  // 跨平台的排前面（这才是有价值的部分），其次看置信度
  groups.sort(
    (a, b) =>
      Number(b.platformCount > 1) - Number(a.platformCount > 1) ||
      (b.spread || 0) - (a.spread || 0) ||
      b.confidence - a.confidence
  );
  return groups;
}

module.exports = { DEFAULTS, BRANDS, brandsIn, specProfile, specConflicts, pairDecision, suggestGroups, titleTokens, jaccard, containment };
