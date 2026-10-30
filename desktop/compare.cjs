/**
 * 智能比价（唯一实现处）
 *
 * 三件事：
 *   1. 商品对应：把跨平台的「同一个商品」聚合成分组（同款组）
 *   2. 成本核算：货源 SKU 价 + 运费 + 包装 + 售后 → 到手成本
 *   3. 最优方案：对每个零售平台算「上架价 → 单件贡献」，挑最优
 *
 * 口径约定（很关键，界面与 CLI 都按这套说）：
 *   - 货源价用 1688 详情页的 **SKU 确切价**，不是列表页的「¥0.55 起」（新人价/约价）
 *   - 零售价用**列表价**（不是详情 SKU 价），输出里必须标注这个不对称
 *   - 「单件贡献」= 上架价 − 平台佣金 − 到手成本，**不叫利润**
 *   - 费率是**假设值**，不是平台实际费率
 *   - 同款只能「分组」，不能自动产生 confirmed；结论里必须写「未核同款」
 */
'use strict';

const priceParse = require('./price_parse.cjs');
const { rateOf } = require('./assumptions.cjs');

// ───────────────────────── 默认假设（界面上可改） ─────────────────────────

const DEFAULT_ASSUMPTIONS = {
  // 平台佣金率（含支付通道费口径），**假设值，非平台实际费率**
  // v2 起是 { rate, verified, parts } 结构，读的时候用 rateOf() 取数字（docs/37 G0-4）
  feeRates: {
    ...require('./assumptions.cjs').DEFAULT_ASSUMPTIONS.feeRates,
    gwdang: { rate: 0.012, verified: false, parts: [] },      // 购物党是聚合源，实际归属看卡片上的 mall
    manmanbuy: { rate: 0.012, verified: false, parts: [] },
  },
  packaging: 1.0,        // 每件包装成本
  afterSalesRate: 0.07,  // 售后计提（按到手成本计）
  shippingPerUnit: 5.0,  // 发货运费（按件）
  targetContribution: 5.0, // 目标单件贡献
};

// 货源平台判定：这些平台当「进货渠道」
const SOURCE_PLATFORMS = new Set(['1688']);

/**
 * 平台性质三分，决定它在比价里能扮演什么角色。
 *
 * - retail   真实零售渠道：你可以在上面开店卖货 → 才有「上架价 / 佣金 / 单件贡献」
 * - wholesale 批发渠道（1688）：别人的进货价 → 只能作价差对照
 * - aggregator 第三方比价站（慢慢买 / 购物党）：**自己不卖货**，
 *   展示的是京东淘宝拼多多的价格 → 既不能当上架平台算佣金，也不能当批发价，
 *   只能当「市场价格参考」，而且归属平台要看卡片上的店铺
 */
const RETAIL_PLATFORMS = new Set(['taobao', 'jd', 'pdd', 'douyin']);
const AGGREGATOR_PLATFORMS = new Set(['gwdang', 'manmanbuy']);

function platformKind(platform) {
  if (RETAIL_PLATFORMS.has(platform)) return 'retail';
  if (SOURCE_PLATFORMS.has(platform)) return 'wholesale';
  if (AGGREGATOR_PLATFORMS.has(platform)) return 'aggregator';
  return 'unknown';
}

/**
 * 业务模式预设。
 *
 * 一件代发（dropship）：不囤货，供应商直接发货 —— 运费和包装都不是我们的成本，
 *   到手成本基本等于「代发价 + 售后计提」，主要成本变成平台佣金。
 * 囤货发货（stock）：自己压货、自己发，运费和包装都要算进去。
 *
 * 模式只是把默认值填好，具体数字仍然可以在假设值里改。
 */
const MODE_PRESETS = {
  // 一件代发：不囤货、不发货，运费和包装都不是我们的成本；
  // 退货按源仓库规则走（符合才退），损耗由供应商承担，所以也不计提售后
  dropship: { shippingPerUnit: 0, packaging: 0, afterSalesRate: 0 },
  // 囤货发货：自己压货自己发，运费、包装、退换货损耗全都自己担
  stock: { shippingPerUnit: 5, packaging: 1, afterSalesRate: 0.07 },
};

const MODE_LABELS = {
  dropship: '一件代发',
  stock: '自己囤货发货',
};

// ───────────────────────── 规格抽取（同款判定） ─────────────────────────

const CATEGORY_RULES = [
  ['抽水器', /抽水器|抽水泵|压水器|吸水器|取水器/],
  ['保温杯', /保温杯|保温壶|焖烧/],
  ['水杯', /水杯|杯子|水壶|太空杯/],
  // 「玩具」放在软饰之前：「毛绒公仔抱枕」这类堆词标题按公仔归
  ['服装', /衣|裤|外套|冲锋衣|夹克|裙/],
  ['玩具', /玩具|积木|公仔|玩偶|拼图/],
  // 2026-10-30 补：抱枕/靠垫/腰靠/头枕原本一个都不在名单里，
  // 导致「汽车腰靠 vs 毛绒公仔」两边都抽不出类目，类目否决在毛绒域彻底失效。
  // 词表与 desktop/keyword.cjs 的「家居软饰 / 小家电」保持一致。
  ['家居软饰', /抱枕|靠垫|蒙靠|腰靠|头枕|颈枕|坐垫|睡枕|沙发垫|毛毯|毯子|懒人沙发/],
  ['小家电', /按摩枕|按摩仪|加湿器|取暖器|电煮锅|吹风机|挂烫机/],
  ['收纳', /收纳|置物|整理箱/],
];

const MATERIAL_RULES = [
  ['316不锈钢', /316l?|316/],
  ['304不锈钢', /304/],
  ['不锈钢', /不锈钢|钢/],
  ['塑料', /塑料|pp|abs/i],
  ['硅胶', /硅胶/],
  ['钛', /纯钛|钛/],
];

/**
 * 功能属性规则：同一组里正常只该有一个值。
 *
 * 类目一致只能说明「都是抽水器」，分不清手动压水和电动抽水 ——
 * 而这两者成本、售价、人群完全不同，是同款判定里最关键的一刀。
 * 1688 标题常把「电动/手动」一起堆进去做关键词，所以两边都要判「是否明确」。
 */
const FEATURE_RULES = [
  {
    name: '驱动方式',
    values: [
      ['电动', /电动|电机|马达|自动|充电|锂电|水泵/],
      ['手动', /手动|手压|按压|手提|气压|手捏/],
    ],
  },
  {
    name: '安装形态',
    values: [
      ['折叠', /折叠|可折|伸缩/],
      ['台式', /台式|一体|座式|台面/],
    ],
  },
  {
    name: '供电方式',
    values: [
      ['充电', /充电|锂电|usb|Type-?C/i],
      ['插电', /插电|直插|电源|插座/],
      ['电池', /电池|干电池/],
    ],
  },
];

/** 常见品牌：两边都有品牌且不同 → 直接判冲突（白牌不算） */
const BRAND_LIST = [
  '美的', '苏泊尔', '九阳', '志高', '荣事达', '小熊', '奥克斯', '小米', '米家',
  '华为', '飞利浦', '松下', '海尔', '格力', '格兰仕', '半球', '万利达',
  '长虹', '康佳', 'tcl', '苏泊尔', '南极人', '恒源祥', '富光', '希诺', '哈尔斯',
  '象印', '虎牌', '膳魔师', '摩飞', '北鼎', '摩米士', '素士', 'usmile', '飞科',
];

// 去重：同一个品牌名在表里出现两次会命中 2 个，被误判成「多品牌不明确」
const BRAND_SET = [...new Set(BRAND_LIST)];

function detectBrand(text) {
  const t = String(text || '').toLowerCase();
  const hit = BRAND_SET.filter((b) => t.includes(b.toLowerCase()));
  // 多个品牌同时出现（"小米生态链/适用美的"）视为不明确，不参与判定
  return hit.length === 1 ? hit[0] : null;
}

/**
 * 检测功能属性。
 * 返回 { name: value } 或 { name: null }（不明确：一个都没提，或同时提到多个）。
 * 只有「两边都明确且不同」才判冲突，避免关键词堆砌造成误杀。
 */
function detectFeatures(text) {
  const t = String(text || '');
  const out = {};
  for (const rule of FEATURE_RULES) {
    const hits = rule.values.filter(([, re]) => re.test(t)).map(([v]) => v);
    out[rule.name] = hits.length === 1 ? hits[0] : null;
    if (hits.length > 1) out[`${rule.name}冲突候选`] = hits;
  }
  return out;
}

/** 从标题里抽体积/容量：500ml / 2L / 1.5升 */
function extractCapacity(text) {
  const t = String(text || '');
  let m = t.match(/(\d+(?:\.\d+)?)\s*(ml|毫升)/i);
  if (m) return Math.round(Number(m[1]));
  m = t.match(/(\d+(?:\.\d+)?)\s*(l|升)/i);
  if (m) return Math.round(Number(m[1]) * 1000);
  return null;
}

/** 件数：2个装 / 10支 / 一套 */
function extractPack(text) {
  const t = String(text || '');
  const m = t.match(/(\d+)\s*(个|只|支|件|片|双|条|袋|盒|套)\s*(装|包)?/);
  if (m) return Number(m[1]);
  return null;
}

/** 从标题抽取规格，用于同款判定 */
function extractProductSpecs(title) {
  const text = String(title || '');
  const brand = detectBrand(text);
  const features = detectFeatures(text);
  let category = null;
  for (const [name, re] of CATEGORY_RULES) {
    if (re.test(text)) { category = name; break; }
  }
  let material = null;
  for (const [name, re] of MATERIAL_RULES) {
    if (re.test(text)) { material = name; break; }
  }
  return {
    category,
    material,
    capacityMl: extractCapacity(text),
    pack: extractPack(text),
    brand,
    features,
  };
}

/** 标题归一化：去掉营销词、标点，用于相似度 */
const NOISE_WORDS = [
  '包邮', '新品', '爆款', '热销', '特价', '现货', '批发', '厂家', '定制', '代发',
  '一件代发', '支持', '首发', '限时', '促销', '正品', '官方', '旗舰店', '同款',
];

function normalizeTitle(title) {
  let text = String(title || '').toLowerCase();
  for (const word of NOISE_WORDS) text = text.split(word).join('');
  return text.replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 字符二元组集合，用于 Dice 相似度 */
function bigrams(text) {
  const set = new Set();
  const chars = [...text];
  for (let i = 0; i < chars.length - 1; i++) set.add(chars[i] + chars[i + 1]);
  return set;
}

function diceSimilarity(a, b) {
  const sa = bigrams(a);
  const sb = bigrams(b);
  if (!sa.size || !sb.size) return 0;
  let hit = 0;
  for (const g of sa) if (sb.has(g)) hit += 1;
  return (2 * hit) / (sa.size + sb.size);
}

// ───────────────────────── 同款分组 ─────────────────────────

/**
 * 两个商品是否可能是同一个。
 * 返回 { level: 'strong' | 'weak' | 'conflict', reasons: [] }
 *
 * 判定只用「标题能抽出来的硬规格」：类目、件数、容量、材质。
 * 永远不产生 confirmed —— 那只能人工给。
 */
function judgeSame(specA, specB, titleSim) {
  const reasons = [];

  // 品牌：两边都是明确品牌且不同 → 不可能是同款
  if (specA.brand && specB.brand && specA.brand !== specB.brand) {
    return { level: 'conflict', reasons: [`品牌冲突（${specA.brand} vs ${specB.brand}）`] };
  }

  // 功能属性：电动/手动、折叠/台式、充电/插电 —— 这一刀比类目更关键。
  // 只有两边都明确且不同才冲突；标题堆砌关键词导致不明确的，不参与判定。
  const fa = specA.features || {};
  const fb = specB.features || {};
  for (const [name, va] of Object.entries(fa)) {
    if (name.endsWith('冲突候选')) continue;
    const vb = fb[name];
    if (va && vb && va !== vb) {
      return { level: 'conflict', reasons: [`${name}冲突（${va} vs ${vb}）`] };
    }
  }

  if (specA.category && specB.category && specA.category !== specB.category) {
    return { level: 'conflict', reasons: [`类目冲突（${specA.category} vs ${specB.category}）`] };
  }
  if (specA.pack && specB.pack && specA.pack !== specB.pack) {
    return { level: 'conflict', reasons: [`件数冲突（${specA.pack} vs ${specB.pack}）`] };
  }

  let hits = 0;
  let checks = 0;

  if (specA.category && specB.category) { checks += 1; hits += 1; reasons.push(`类目一致（${specA.category}）`); }
  if (specA.pack && specB.pack) { checks += 1; hits += 1; reasons.push(`件数一致（${specA.pack}）`); }

  if (specA.capacityMl && specB.capacityMl) {
    checks += 1;
    const diff = Math.abs(specA.capacityMl - specB.capacityMl) / Math.max(specA.capacityMl, specB.capacityMl);
    if (diff <= 0.05) { hits += 1; reasons.push(`容量一致（${specA.capacityMl}ml）`); }
    else return { level: 'conflict', reasons: [`容量冲突（${specA.capacityMl} vs ${specB.capacityMl}ml）`] };
  }

  if (specA.material && specB.material) {
    checks += 1;
    if (specA.material === specB.material) { hits += 1; reasons.push(`材质一致（${specA.material}）`); }
    else return { level: 'conflict', reasons: [`材质冲突（${specA.material} vs ${specB.material}）`] };
  }

  for (const [name, va] of Object.entries(fa)) {
    if (name.endsWith('冲突候选')) continue;
    if (va && fb[name] === va) {
      checks += 1;
      hits += 1;
      reasons.push(`${name}一致（${va}）`);
    }
  }
  if (specA.brand && specB.brand && specA.brand === specB.brand) {
    checks += 1;
    hits += 1;
    reasons.push(`品牌一致（${specA.brand}）`);
  }

  // 标题里同时出现互斥属性（如 1688 堆砌「电动…手动…」）→ 判不了，最多 weak。
  // 否则会把这个最该警惕的情况误报成 strong。
  const ambiguous = [...Object.keys(fa), ...Object.keys(fb)].some((k) => k.endsWith('冲突候选'));
  if (ambiguous) reasons.push('标题属性互相矛盾（关键词堆砌），无法判定');

  const strongText = titleSim >= 0.55;
  if (strongText) reasons.push(`标题相似度 ${(titleSim * 100).toFixed(0)}%`);

  if (!ambiguous && checks > 0 && hits === checks && strongText) return { level: 'strong', reasons };
  if (hits >= 1 || strongText) return { level: 'weak', reasons };
  return { level: 'conflict', reasons: ['规格与标题都对不上'] };
}

/**
 * 把货源与零售候选聚成同款组。
 *
 * 两步：
 *   1. **货源先聚类**：同一个商品的多个 SKU（基础款/升级款）是不同档位，
 *      应该共用一组零售对照，而不是各成一组去抢。按标题相似度聚。
 *   2. **零售再归类**：每条零售只归到最相似的货源组，避免重复统计。
 *
 * 成本以组内**最便宜的 SKU** 为基准（真实进货会挑便宜的档），
 * 但所有档位都列出来，便于人工挑规格。
 *
 * @param {Array} sources 货源条目（含 specName / price / url）
 * @param {Array} retails 零售条目
 */
function groupBySameProduct(sources, retails, manualLinks = null) {
  // ── 第 1 步：货源聚类（同商品不同档 → 一组） ──
  const sourceGroups = [];
  for (const src of sources) {
    const norm = normalizeTitle(`${src.title} ${src.specName || ''}`);
    const spec = extractProductSpecs(`${src.title} ${src.specName || ''}`);

    let target = null;
    for (const group of sourceGroups) {
      // 同一 offer 的不同 SKU = 同商品不同档，必须归组
      const sameOffer = group.offerId && src.offerId && group.offerId === src.offerId;
      if (sameOffer) {
        target = { group, sim: 1 };
        break;
      }
      // 不同 offer：要求标题高度相似 + 规格不冲突，否则各自成组。
      // 门槛故意收紧 —— 之前 18 个不同商品被并成一组，比价完全失真。
      const sim = diceSimilarity(group.normTitle, norm);
      if (sim < 0.62) continue;
      const verdict = judgeSame(group.specs, spec, sim);
      if (verdict.level === 'strong') {
        if (!target || sim > target.sim) target = { group, sim };
      }
    }

    if (target) {
      if (!target.group.manual && manualLinks) {
        const k = `${src.platform}:${src.offerId || src.itemId}`;
        target.group.manual = manualLinks.get(k) || null;
      }
      target.group.sources.push(src);
      target.group.normTitle = target.group.normTitle.length >= norm.length ? target.group.normTitle : norm;
    } else {
      const offerId = src.offerId || src.itemId || null;
      const linkKey = `${src.platform}:${offerId}`;
      sourceGroups.push({
        title: src.title,
        normTitle: norm,
        specs: spec,
        offerId,
        sources: [src],
        retails: [],
        // 人工确认/否决：同一 offer 的所有 SKU 档共享同一份决定
        manual: (manualLinks && manualLinks.get(linkKey)) || null,
      });
    }
  }

  const groups = sourceGroups.map((group, index) => {
    // 组内按价格升序，最便宜的排第一（成本和推荐都以它为准）
    group.sources.sort((a, b) => a.price - b.price);
    return {
      groupId: `g${index + 1}`,
      title: group.title,
      specs: group.specs,
      normTitle: group.normTitle,
      sources: group.sources,
      retails: [],
      level: 'strong',
      reasons: [],
      // 必须带过来：漏了这行人工确认就不生效（曾经踩过）
      manual: group.manual || null,
    };
  });

  if (!groups.length) return [];

  // ── 第 2 步：零售归类 ──
  // 一条零售可以进多个货源组：它们本来就是同一类商品的不同档位/不同 offer，
  // 只允许「唯一归属」会让大多数组拿不到对照，价格带样本太少。
  // 冲突（类目/件数/容量/材质对不上）的不进组。
  for (const retail of retails) {
    const retailSpecs = extractProductSpecs(retail.title);
    const retailNorm = normalizeTitle(retail.title);
    const retailKey = `${retail.platform}:${retail.itemId}`;

    for (const group of groups) {
      // ── 人工决定优先于任何规则 ──
      // confirmed：人看过图确认是同一款 → 直接入组，置信度 confirmed
      // rejected ：人看过图说不是 → 直接跳过，规则不得翻案
      const decisions = group.manual || (group.manual = { confirmed: new Set(), rejected: new Set() });
      if (decisions.rejected.has(retailKey)) continue;
      if (decisions.confirmed.has(retailKey)) {
        group.retails.push({
          ...retail,
          matchLevel: 'confirmed',
          matchReasons: ['人工确认同款'],
        });
        continue;
      }

      const sim = diceSimilarity(group.normTitle, retailNorm);
      const verdict = judgeSame(group.specs, retailSpecs, sim);
      if (verdict.level === 'conflict') continue;
      group.retails.push({ ...retail, matchLevel: verdict.level, matchReasons: verdict.reasons });
    }
  }

  // 组置信度：看「有多少条是 strong 匹配」
  for (const group of groups) {
    const confirmedHits = group.retails.filter((r) => r.matchLevel === 'confirmed').length;
    const strongHits = group.retails.filter((r) => r.matchLevel === 'strong').length;
    if (!group.retails.length) {
      group.level = 'weak';
      group.reasons = ['没有匹配到零售对照'];
    } else if (confirmedHits > 0) {
      // 只有人能给 confirmed，这里是它的唯一来源
      group.level = 'confirmed';
      group.reasons = [`人工确认 ${confirmedHits} 条同款`];
    } else if (strongHits > 0) {
      group.level = 'strong';
      group.reasons = group.retails.find((r) => r.matchLevel === 'strong').matchReasons || [];
    } else {
      group.level = 'weak';
      group.reasons = ['只有弱匹配的零售对照'];
    }
    delete group.manual;
  }

  return groups;
}

// ───────────────────────── 成本核算与方案 ─────────────────────────

function round2(value) {
  return Number(Number(value).toFixed(2));
}

/**
 * 单件成本：货源价 + 运费 + 包装 + 售后计提
 * 售后按到手成本比例计提（不含平台佣金，那是售价侧的）。
 */
function computeCost(source, assumptions) {
  const purchase = Number(source.price) || 0;
  const mode = assumptions.mode || 'stock';
  const dropshipMode = mode === 'dropship';
  // 有代发口径就用代发口径（docs/37 G1-6）：包邮 → 运费/打包 0；否则沿用假设值
  const ds = source && source.dropship ? source.dropship : null;
  const basis = {};

  let shipping;
  if (source.shipping != null) {
    shipping = Number(source.shipping);
    basis.shipping = 'page';
  } else if (dropshipMode && ds && ds.freePostage === true) {
    shipping = 0;
    basis.shipping = '已含在包邮代发价里';
  } else {
    shipping = assumptions.shippingPerUnit;
    basis.shipping = 'assumption';
  }

  let packaging;
  if (dropshipMode && ds && ds.freePostage === true) {
    packaging = 0;
    basis.packaging = '含在包邮代发价里';
  } else {
    packaging = assumptions.packaging;
    basis.packaging = 'assumption';
  }

  const subtotal = purchase + shipping + packaging;
  const afterSales = round2(subtotal * assumptions.afterSalesRate);
  return {
    purchase: round2(purchase),
    shipping: round2(shipping),
    packaging: round2(packaging),
    afterSales,
    total: round2(subtotal + afterSales),
    shippingKnown: source.shipping != null || (dropshipMode && ds && ds.freePostage === true),
    afterSalesRate: assumptions.afterSalesRate,
    // 一件代发时运费/包装本来就不该算钱，界面据此隐藏这两项明细
    mode,
    basis,
    dropship: ds ? { supportsDropship: ds.supportsDropship, freePostage: ds.freePostage, shipFrom: ds.shipFrom } : null,
  };
}

/**
 * 某个零售平台上架方案。
 * @param {string} platform
 * @param {number} listPrice 该平台同款零售价的代表值（中位数）
 */
function computePlan(platform, listPrice, cost, assumptions) {
  const feeRate = rateOf(assumptions.feeRates, platform);
  if (feeRate == null) return null;

  const fee = round2(listPrice * feeRate);
  const contribution = round2(listPrice - fee - cost.total);
  // 保本价：覆盖成本与佣金的最低售价
  const breakeven = round2(cost.total / (1 - feeRate));
  // 目标价：保本价 + 目标单件贡献放大
  const targetPrice = round2((cost.total + assumptions.targetContribution) / (1 - feeRate));

  let verdict = 'no_margin';
  let note = '';
  if (contribution >= assumptions.targetContribution) {
    verdict = 'recommended';
    note = `贡献 ¥${contribution} ≥ 目标 ¥${assumptions.targetContribution}`;
  } else if (contribution > 0) {
    verdict = 'possible';
    note = `贡献 ¥${contribution}，低于目标 ¥${assumptions.targetContribution}`;
  } else {
    note = `贡献 ¥${contribution}，零售价 ¥${listPrice} 低于保本价 ¥${breakeven}`;
  }

  return {
    platform,
    listPrice: round2(listPrice),
    feeRate,
    fee,
    contribution,
    breakeven,
    targetPrice,
    verdict,
    note,
  };
}

/** 分位数（线性插值）；传入的数组必须已升序 */
function percentile(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const idx = (sorted.length - 1) * q;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (idx - lo);
}

/**
 * 一个平台上「同款零售价」的分布刻画。
 *
 * 为什么不用单一中位数：同组里往往混着不同档位的商品
 * （手动压水器 ¥2.77 与电动带显示屏 ¥99 会被归到一起），
 * 中位数被高价档拉高，算出来的贡献虚高、推荐平台全挤到同一个。
 * 所以给三个位置：P25（保守）/ 中位（中性）/ P75（乐观），判定只用 P25。
 */
function priceBand(prices) {
  const sorted = prices.filter((p) => typeof p === 'number' && p > 0).sort((a, b) => a - b);
  if (!sorted.length) return null;
  const p25 = round2(percentile(sorted, 0.25));
  const med = round2(percentile(sorted, 0.5));
  const p75 = round2(percentile(sorted, 0.75));
  return {
    n: sorted.length,
    low: round2(sorted[0]),
    high: round2(sorted[sorted.length - 1]),
    p25,
    median: med,
    p75,
    // 倍差 > 2 说明这一组里档位很杂，报价参考价值要打折
    spread: p25 > 0 ? round2(p75 / p25) : null,
  };
}

/**
 * 某个零售平台的上架方案（三档情景）。
 */
function computePlan(platform, bandOrPrice, cost, assumptions) {
  const feeRate = rateOf(assumptions.feeRates, platform);
  if (feeRate == null) return null;

  // 兼容传单个价格：退化成「三档相同」，调用方做单点测算时不用自己造 band
  const band =
    typeof bandOrPrice === 'number'
      ? (() => {
          const v = round2(bandOrPrice);
          return { n: 1, low: v, high: v, p25: v, median: v, p75: v, spread: 1 };
        })()
      : bandOrPrice;
  if (!band) return null;

  const scenario = (price, label) => {
    const fee = round2(price * feeRate);
    return { label, price: round2(price), fee, contribution: round2(price - fee - cost.total) };
  };

  const conservative = scenario(band.p25, '保守');
  const neutral = scenario(band.median, '中性');
  const optimistic = scenario(band.p75, '乐观');

  // 保本价：覆盖成本与佣金的最低售价
  const breakeven = round2(cost.total / (1 - feeRate));
  // 目标价：保本价 + 目标单件贡献
  const targetPrice = round2((cost.total + assumptions.targetContribution) / (1 - feeRate));

  // 判定一律用最保守的 P25：宁可漏掉机会，也不要把「靠运气」说成「能做」
  const contribution = conservative.contribution;
  let verdict = 'no_margin';
  let note = '';
  if (contribution >= assumptions.targetContribution) {
    verdict = 'recommended';
    note = `保守情景（P25 ¥${band.p25}）贡献 ¥${contribution} ≥ 目标 ¥${assumptions.targetContribution}`;
  } else if (contribution > 0) {
    verdict = 'possible';
    note = `保守情景贡献 ¥${contribution}，低于目标 ¥${assumptions.targetContribution}`;
  } else {
    note = `保守情景 ¥${band.p25} 已低于保本价 ¥${breakeven}`;
  }

  return {
    platform,
    band,
    feeRate,
    scenarios: { conservative, neutral, optimistic },
    // 兼容旧字段：headline 用保守档，避免下游把乐观数字当结论
    listPrice: conservative.price,
    medianPrice: band.median,
    fee: conservative.fee,
    contribution,
    conservativeContribution: conservative.contribution,
    neutralContribution: neutral.contribution,
    optimisticContribution: optimistic.contribution,
    breakeven,
    targetPrice,
    verdict,
    note,
  };
}

/** 价格中位数（忽略非数字） */
function median(values) {
  return priceParse.median(values);
}

/**
 * 对一组同款做完整核算：成本 + 各平台方案 + 最优方案。
 */
function analyzeGroup(group, assumptions) {
  const source = group.sources[0];
  const cost = computeCost(source, assumptions);

  const byPlatform = new Map();
  for (const retail of group.retails) {
    if (typeof retail.price !== 'number' || retail.price <= 0) continue;
    if (!byPlatform.has(retail.platform)) byPlatform.set(retail.platform, []);
    byPlatform.get(retail.platform).push(retail.price);
  }

  const plans = [];
  for (const [platform, prices] of byPlatform) {
    const plan = computePlan(platform, priceBand(prices), cost, assumptions);
    if (plan) plans.push(plan);
  }

  // 排序看保守贡献：这是「最差情况还能不能做」
  plans.sort((a, b) => b.conservativeContribution - a.conservativeContribution);

  // best 直接指向完整方案对象（渲染层要用 scenarios/band/breakeven/verdict，
  // 之前裁剪成摘要导致「Cannot read properties of undefined」）
  const best = plans.length ? plans[0] : null;

  return { ...group, cost, plans, best };
}


// ───────────────────────── 人工确认后的核算（唯一正规路径） ─────────────────────────

/**
 * 对比项分两类，算法不同：
 *  - 零售平台（淘宝/京东/购物党/慢慢买/抖店/拼多多）→ 这是你的**上架价**，
 *    要扣平台佣金，算单件贡献。
 *  - 批发平台（1688）→ 这是**别人的进货价**，不是你卖出去的价，
 *    不扣佣金，只报「比你贵/便宜多少」。
 *
 * 不能混：把另一个 1688 offer 当上架价去扣佣金，等于算出一个不存在的生意。
 */
function isRetailPlatform(platform) {
  // 只有真实零售渠道才算「上架平台」；聚合站与批发站都不算
  return RETAIL_PLATFORMS.has(platform);
}

/**
 * 一个对比项的核算结果。
 * @param {object} target { platform, itemId, title, price, listPrice, url, image, mall }
 * @param {object} cost   computeCost 结果
 */
function computeTarget(target, cost, assumptions) {
  const price = round2(Number(target.price) || 0);
  if (!price) return null;

  if (isRetailPlatform(target.platform)) {
    const feeRate = rateOf(assumptions.feeRates, target.platform);
    const plan = computePlan(target.platform, price, cost, assumptions);
    if (!plan) return null;
    return {
      kind: 'listing',
      platform: target.platform,
      itemId: target.itemId,
      title: target.title,
      url: target.url || null,
      image: target.image || null,
      mall: target.mall || null,
      price,
      listPrice: target.listPrice != null ? target.listPrice : null,
      feeRate,
      fee: plan.fee,
      contribution: plan.contribution,
      breakeven: plan.breakeven,
      targetPrice: plan.targetPrice,
      verdict: plan.verdict,
      // 单点价：三档情景在这里退化为同一个价，保留结构便于渲染统一
      scenarios: plan.scenarios,
      band: plan.band,
    };
  }

  // 非零售渠道（批发 / 聚合站）：只报价差，不谈佣金与贡献。
  // 聚合站尤其不能算佣金 —— 它不是你的销售渠道，展示的也是别人家的价。
  const kind = platformKind(target.platform) === 'wholesale' ? 'peer' : 'reference';
  const gap = round2(price - cost.total);
  return {
    kind,
    platform: target.platform,
    itemId: target.itemId,
    title: target.title,
    url: target.url || null,
    image: target.image || null,
    mall: target.mall || null,
    price,
    listPrice: target.listPrice != null ? target.listPrice : null,
    costTotal: cost.total,
    gap,
    gapPct: cost.total > 0 ? round2((gap / cost.total) * 100) : null,
    verdict: gap > 0 ? 'higher' : gap < 0 ? 'lower' : 'same',
    // 聚合站要提醒：这条价是别人的，不是你的可选上架平台
    note:
      kind === 'reference'
        ? '第三方比价站展示的他人售价，不是你可在其上开店的渠道'
        : '同为批发渠道，是别人的进货价',
  };
}

/**
 * 按**人工确认**的配对做核算。不做任何同款猜测。
 *
 * @param {object} input
 * @param {string} input.keyword
 * @param {Array}  input.groups [{ sourceKey, sources:[货源档位], targets:[对比项] }]
 * @param {object} [input.assumptions]
 */
function compareConfirmed({ keyword, groups = [], assumptions = {}, observedAt = null }) {
  const preset = MODE_PRESETS[assumptions.mode] || {};
  const merged = {
    ...DEFAULT_ASSUMPTIONS,
    ...preset,
    ...assumptions,
    feeRates: { ...DEFAULT_ASSUMPTIONS.feeRates, ...(assumptions.feeRates || {}) },
  };
  merged.mode = assumptions.mode || 'dropship';

  const out = [];
  for (const raw of groups) {
    const sources = (raw.sources || [])
      .filter((x) => typeof x.price === 'number' && x.price > 0)
      .sort((a, b) => a.price - b.price);
    if (!sources.length) continue;

    // 货源条目上挂着代发口径（core 从缓存里挂的），成本优先用它
    const cheapest = raw.dropship ? { ...sources[0], dropship: raw.dropship } : sources[0];
    const cost = computeCost(cheapest, merged);
    const targets = (raw.targets || [])
      .map((t) => computeTarget(t, cost, merged))
      .filter(Boolean);

    // 有上架价（零售）的排在前面按贡献降序；批发对比项单独排
    const listings = targets.filter((t) => t.kind === 'listing').sort((a, b) => b.contribution - a.contribution);
    const peers = targets.filter((t) => t.kind === 'peer').sort((a, b) => a.gap - b.gap);
    const refs = targets.filter((t) => t.kind === 'reference').sort((a, b) => a.gap - b.gap);
    const sorted = [...listings, ...peers, ...refs];

    out.push({
      groupId: raw.groupId || '',
      sourceKey: raw.sourceKey,
      title: sources[0].title,
      level: 'confirmed',
      reasons: [`人工确认 ${targets.length} 个对比项`],
      sources,
      cost,
      targets: sorted,
      plans: listings,
      best: listings.length ? listings[0] : null,
      cheapestPeer: peers.length ? peers[0] : null,
      cheapestRef: refs.length ? refs[0] : null,
    });
  }

  const withListings = out.filter((g) => g.plans.length);
  return {
    keyword,
    observedAt: observedAt || new Date().toISOString(),
    assumptions: merged,
    groups: out,
    summary: {
      groupCount: out.length,
      targetCount: out.reduce((n, g) => n + g.targets.length, 0),
      recommendedCount: out.filter((g) => g.plans.some((p) => p.verdict === 'recommended')).length,
      conservativePositiveCount: out.filter((g) => g.plans.some((p) => p.contribution > 0)).length,
      possibleCount: out.filter((g) => g.plans.some((p) => p.verdict === 'possible')).length,
      strongCount: withListings.length,
      conflictCount: 0,
      sourceCount: out.reduce((n, g) => n + g.sources.length, 0),
      retailCount: out.reduce((n, g) => n + g.plans.length, 0),
      peerCount: out.reduce((n, g) => n + g.targets.filter((t) => t.kind === 'peer').length, 0),
      sourceMedian: null,
      retailMedian: null,
    },
    caveats: [
      '只统计人工确认过的配对：没核对过的商品不参与比价',
      '货源与对比项都由人指定，可以是任意平台（1688 内部撞同款同样适用）',
      ...(merged.mode === 'dropship'
        ? ['一件代发口径：运费、包装、售后计提均不计入到手成本']
        : ['囤货发货口径：运费、包装、退换货损耗都计入到手成本']),
      '只有真实零售渠道（淘宝/京东/拼多多/抖店）算上架方案与单件贡献',
      '1688 是批发价、慢慢买/购物党是第三方比价站 —— 都不算你的销售渠道，只作价差参考',
      '费率为假设值，非平台实际费率',
      '单件贡献 = 上架价 − 平台佣金 − 到手成本，不是净利润',
    ],
  };
}

// ───────────────────────── 主入口 ─────────────────────────

/**
 * 把「货源 + 零售」的原始抓取结果做成比价报告。
 *
 * @param {object} input
 * @param {string} input.keyword
 * @param {Array} input.sources  [{ platform, itemId, title, specName, price, moq, stock, shipping, url }]
 * @param {Array} input.retails [{ platform, itemId, title, price, url, mall }]
 * @param {object} [input.assumptions]
 */
function compare({ keyword, sources = [], retails = [], assumptions = {}, observedAt = null, manualLinks = null }) {
  // 先套业务模式预设，再让显式传进来的数字覆盖它
  const preset = MODE_PRESETS[assumptions.mode] || {};
  const merged = {
    ...DEFAULT_ASSUMPTIONS,
    ...preset,
    ...assumptions,
    feeRates: { ...DEFAULT_ASSUMPTIONS.feeRates, ...(assumptions.feeRates || {}) },
  };
  merged.mode = assumptions.mode || DEFAULT_ASSUMPTIONS.mode || 'stock';

  const usableSources = sources.filter((s) => typeof s.price === 'number' && s.price > 0);
  const usableRetails = retails.filter((r) => typeof r.price === 'number' && r.price > 0);

  const groups = groupBySameProduct(usableSources, usableRetails, manualLinks).map((g) =>
    analyzeGroup(g, merged)
  );

  // 排序：有推荐的在前，其次按最优贡献降序
  groups.sort((a, b) => {
    const rank = (g) => (g.plans.some((p) => p.verdict === 'recommended') ? 0 : g.plans.length ? 1 : 2);
    if (rank(a) !== rank(b)) return rank(a) - rank(b);
    return (b.best ? b.best.contribution : -Infinity) - (a.best ? a.best.contribution : -Infinity);
  });

  const sourcePrices = usableSources.map((s) => s.price);
  const retailPrices = usableRetails.map((r) => r.price);

  return {
    keyword,
    observedAt: observedAt || new Date().toISOString(),
    assumptions: merged,
    groups,
    summary: {
      groupCount: groups.length,
      strongCount: groups.filter((g) => g.level === 'strong').length,
      conflictCount: groups.filter((g) => g.level === 'conflict').length,
      recommendedCount: groups.filter((g) => g.plans.some((p) => p.verdict === 'recommended')).length,
      // 保守口径（P25）下仍有正贡献的组数 —— 比 recommendedCount 更接近「真的能做」
      conservativePositiveCount: groups.filter((g) =>
        g.plans.some((p) => p.conservativeContribution > 0)
      ).length,
      possibleCount: groups.filter((g) => g.plans.some((p) => p.verdict === 'possible')).length,
      sourceCount: usableSources.length,
      retailCount: usableRetails.length,
      sourceMedian: median(sourcePrices),
      retailMedian: median(retailPrices),
    },
    // 口径声明，界面与 CLI 必须原样带出
    caveats: [
      ...(merged.mode === 'dropship'
        ? [
            '一件代发口径：运费、包装、售后计提均不计入到手成本；退货按源仓库规则处理，损耗不由你承担',
          ]
        : ['囤货发货口径：运费、包装、退换货损耗都计入到手成本']),
      '货源价为 1688 详情页 SKU 确切价；诱导价（新人价/首件到手价）已排除',
      '零售价为列表页的「到手价」，可能含立减/淘金币/券，非人人可得；原价另行标注',
      '零售价为列表页价格，未落到 SKU',
      '零售对照含同类的不同档位，价格带仅供区间参考，不代表真同款报价',
      '每个平台给 P25 / 中位 / P75 三档报价，判定只用最保守的 P25；倍差越大说明同组档位越杂',
      '未核同款：分组是标题+规格的粗筛，不是同款判定',
      '费率为假设值，非平台实际费率',
      '单件贡献 = 上架价 − 平台佣金 − 到手成本，不是净利润',
    ],
  };
}

module.exports = {
  DEFAULT_ASSUMPTIONS,
  SOURCE_PLATFORMS,
  RETAIL_PLATFORMS,
  AGGREGATOR_PLATFORMS,
  platformKind,
  MODE_PRESETS,
  MODE_LABELS,
  computeCost,
  computePlan,
  priceBand,
  percentile,
  groupBySameProduct,
  judgeSame,
  extractProductSpecs,
  detectFeatures,
  detectBrand,
  normalizeTitle,
  diceSimilarity,
  analyzeGroup,
  compare,
  compareConfirmed,
  computeTarget,
  isRetailPlatform,
};
