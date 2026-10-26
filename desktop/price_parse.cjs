/**
 * 价格与商品属性解析（唯一实现处）
 *
 * 各平台原始文本（DOM 里的真实形态，换行用「⏎」表示）：
 *
 *   1688 阶梯价：  ¥5.60⏎2~119台⏎¥5.50⏎120~41999台⏎¥5.40⏎≥42000台
 *   1688 普通价：  ¥10.8⏎运费3元⏎全网7.4万+件
 *   1688 起批量：  ¥15.00≥2个
 *   购物党：      ¥46.80       + 划线原价 ¥129       + 标签「30天低价」
 *   慢慢买：      11元         + 标签「30天低价」
 *
 * 注意：**不能把空白全部删掉**。`¥5.60` 与 `2~119台` 一旦粘起来就变成
 * `¥5.602~119台`，价格和数量区间再也分不开。统一压成「单空格」保界。
 *
 * 界面与 CLI 都只读这里的结果，**不许各自再拆一遍字符串**
 * （之前 1688 价格被截断成整数，就是两边各解析一次造成的）。
 */
'use strict';

const NUM = '([0-9]+(?:\\.[0-9]+)?)';
const UNIT = '(件|台|个|套|只|包|箱|瓶|支|双|条|张|盒|袋|组|卷|片|付|对|斤|克|kg|g|ml|L)';

/**
 * 智能归一化。三个互相冲突的现实：
 *
 *   1) 1688 把**小数本身**拆到多行：       ¥ ⏎ 10 ⏎ .8 ⏎ 运费3元    → 必须粘回 10.8
 *   2) 1688 的价格与数量**完全没有空白**： ¥5.60 2~119台 被渲染成 ¥5.602~119台
 *   3) 区间价不能切：                      ¥19.90~29.90             → 必须保持原样
 *
 * 切分依据：价格最多两位小数（有时一位）。所以
 *   `5.60` + `2~119台`  →  小数位后面还跟着数字，多出来的那串一定是数量。
 */
function flatten(text) {
  let work = String(text == null ? '' : text);

  // (2)+(3) 价格与数量粘连：只认「两位（或一位）小数 + 多余数字 + ~ / ≥」
  work = work.replace(/([0-9]+\.[0-9]{2})([0-9]+)([~≥])/g, '$1 $2$3');
  work = work.replace(/([0-9]+\.[0-9]{2})(≥)/g, '$1 $2');
  // 整数价 + 起批量，例如 ¥15≥2个
  work = work.replace(/([0-9])(≥)/g, '$1 $2');

  // (1) 拆散的小数粘回去：10 ⏎ .8 → 10.8
  work = work.replace(/[\s 　]+/g, (m, offset, whole) => {
    const before = whole[offset - 1] || '';
    const after = whole[offset + m.length] || '';
    if (/[0-9]/.test(before) && after === '.') return '';
    return ' ';
  });

  return work.replace(/[\s 　]+/g, ' ').trim();
}




function toNumber(text) {
  const n = Number(text);
  return Number.isFinite(n) ? n : null;
}

/**
 * 阶梯价。1688 的结构是「价格在前、数量区间在后」成对出现，且**必带单位**：
 *   ¥5.60 2~119台 ¥5.50 120~41999台 ¥5.40 ≥42000台
 * 也兼容「数量区间在前」的写法：2~119台 ¥5.50
 *
 * 实现要点：每匹配一条就把它从工作串里抹掉，避免后面的模式重复匹配。
 */
function extractTiers(text) {
  const tiers = [];
  let work = text;

  const take = (re, map) => {
    work = work.replace(re, (...args) => {
      const value = map(args);
      if (value) tiers.push(value);
      return ' ';
    });
  };

  // A) 价格 + 数量区间 + 单位（1688 主形态）——单位是必需的，
  //    否则「¥19.90~29.90」这种区间价会被误判成阶梯价
  take(new RegExp(`[¥￥]?${NUM} ?${NUM}~${NUM} ?${UNIT}`, 'g'), (a) => ({
    minQty: toNumber(a[2]), maxQty: toNumber(a[3]), unit: a[4], price: toNumber(a[1]),
  }));

  // B) 价格 + 开区间 + 单位：¥5.40 ≥42000台
  take(new RegExp(`[¥￥]?${NUM} ?(?:≥|>=) ?${NUM} ?${UNIT}`, 'g'), (a) => ({
    minQty: toNumber(a[2]), maxQty: null, unit: a[3], price: toNumber(a[1]),
  }));

  // C) 数量区间 + 单位 + 价格：2~119台 ¥5.50
  take(new RegExp(`${NUM}~${NUM} ?${UNIT} ?[¥￥]?${NUM}`, 'g'), (a) => ({
    minQty: toNumber(a[1]), maxQty: toNumber(a[2]), unit: a[3], price: toNumber(a[4]),
  }));

  // D) 开区间 + 单位 + 价格：≥42000台 ¥5.40
  take(new RegExp(`(?:≥|>=) ?${NUM} ?${UNIT} ?[¥￥]?${NUM}`, 'g'), (a) => ({
    minQty: toNumber(a[1]), maxQty: null, unit: a[2], price: toNumber(a[3]),
  }));

  return { tiers, rest: work.replace(/\s+/g, ' ').trim() };
}

/** 起批量：优先取最小阶梯的起订量 */
function extractMoq(text, tiers) {
  const m = new RegExp(`(?:≥|>=)${NUM} ?${UNIT}`).exec(text);
  if (m) return { minQty: toNumber(m[1]), unit: m[2] };
  const m2 = new RegExp(`${NUM} ?${UNIT} ?起(?:批|订|售)?`).exec(text);
  if (m2) return { minQty: toNumber(m2[1]), unit: m2[2] };
  if (tiers.length && tiers[0].minQty) {
    return { minQty: tiers[0].minQty, unit: tiers[0].unit || null };
  }
  return null;
}

/** 运费：「运费3元」「运费3.5元」「包邮」 */
function extractShipping(text) {
  if (/包邮/.test(text)) return { value: 0, included: true };
  const m = new RegExp(`运费 ?${NUM} ?元?`).exec(text);
  if (m) return { value: toNumber(m[1]), included: false };
  return null;
}

/**
 * 销量。必须带 `+`、`万`、或「已售/销量/成交」前缀，
 * 否则会把阶梯价的「2~119台」误判成销量。
 */
function extractSales(text) {
  const patterns = [
    new RegExp(`已售 ?${NUM}(万)?\\+? ?${UNIT}?`),
    new RegExp(`销量 ?${NUM}(万)?\\+? ?${UNIT}?`),
    new RegExp(`成交 ?${NUM}(万)?\\+? ?${UNIT}?`),
    new RegExp(`(?:全网)?${NUM}(万)?\\+ ?${UNIT}?`),
    new RegExp(`(?:全网)?${NUM}万\\+? ?${UNIT}?`),
  ];
  for (const re of patterns) {
    const m = re.exec(text);
    if (!m) continue;
    const base = toNumber(m[1]);
    if (base === null) continue;
    const count = m[2] ? Math.round(base * 10000) : Math.round(base);
    return { count, text: m[0].trim() };
  }
  return null;
}

/** 主价格：区间优先，其次单个 */
function extractPrice(text) {
  const range = new RegExp(`[¥￥]?${NUM} ?元? ?[~～\\-] ?[¥￥]? ?${NUM} ?元?`).exec(text);
  if (range) {
    return { value: toNumber(range[1]), high: toNumber(range[2]), kind: 'ranged' };
  }
  const single = new RegExp(`[¥￥]?${NUM} ?元`).exec(text) || new RegExp(`${NUM}`).exec(text);
  if (single) return { value: toNumber(single[1]), high: null, kind: 'fixed' };
  return { value: null, high: null, kind: 'unknown' };
}

/**
 * 历史新低信号。
 *
 * 各站的搜索列表本身就会带这类标签，不需要另外去爬「新低榜」：
 *   购物党  30天低价 / 60天低价 / 180天新低 / 历史低价
 *   慢慢买  再降价 / 历史低价 / 低于60天均价
 *
 * 返回 { isLow, label, days }：days 是「多少天低价」里的天数（拿不到就是 null）。
 */
const LOW_PATTERNS = [
  { re: /(\d{2,4})\s*天新低/, kind: 'newLow' },
  { re: /(\d{2,4})\s*天低价/, kind: 'dayLow' },
  { re: /低于\s*(\d{2,4})\s*天均价/, kind: 'belowAvg' },
  { re: /历史新低|历史最低/, kind: 'historyLow' },
  { re: /再降价|降价/, kind: 'priceCut' },
  { re: /券后价|到手价/, kind: 'afterCoupon' },
];

function extractHistoricalLow(...texts) {
  const hay = texts
    .flat()
    .filter(Boolean)
    .map((t) => String(t))
    .join(' ');

  for (const { re, kind } of LOW_PATTERNS) {
    const m = re.exec(hay);
    if (!m) continue;
    return {
      isLow: true,
      kind,
      label: m[0],
      days: m[1] ? Number(m[1]) : null,
    };
  }
  return { isLow: false, kind: null, label: null, days: null };
}

/** 标签：只保留短而可读的词，避免把整串噪声当标签 */
const SIGNAL_WORDS = [
  '新人价', '限时价', '促销价', '包邮', '爆款', '热销', '30天低价', '60天低价',
  '180天新低', '历史低价', '券后价', '需用券', '先采后付', '一件代发', '支持定制',
];

function extractSignals(text, extra) {
  const out = new Set();
  for (const word of SIGNAL_WORDS) {
    if (text.includes(word)) out.add(word);
  }
  for (const word of Array.isArray(extra) ? extra : []) {
    const t = String(word || '').trim();
    if (t && t.length <= 12) out.add(t);
  }
  return [...out];
}

/**
 * 主入口：把平台返回的原始价格文本解析成结构体。
 * @param {string} rawPriceText 原始 price_text（未压平）
 * @param {{rawListPrice?:string, signals?:string[]}} extra
 */
function parseItemPrice(rawPriceText, extra = {}) {
  const raw = flatten(rawPriceText);
  const listRaw = flatten(extra.rawListPrice);

  const shipping = extractShipping(raw);
  const sales = extractSales(raw);

  // 先把「运费X元」从文本里剥掉，否则主价格会取到运费
  let priceScope = raw;
  if (shipping && !shipping.included) {
    priceScope = priceScope.replace(new RegExp(`运费 ?${NUM} ?元?`), ' ');
  }

  const { tiers, rest } = extractTiers(priceScope);
  // 注意：rest 可能是空字符串，不能用 `rest || priceScope` 回退，
  // 否则会把已经消费掉的阶梯区间再当成起批量。
  const moq = extractMoq(rest, tiers);

  // 阶梯价场景：第一档（最小起订）就是对外报价
  const price = tiers.length
    ? { value: tiers[0].price, high: null, kind: 'tiered' }
    : extractPrice(rest || priceScope);

  let list = null;
  if (listRaw) list = extractPrice(listRaw).value;

  const signals = extractSignals(raw + ' ' + listRaw, extra.signals);

  return {
    raw,
    price: { ...price, list },
    tiers,
    moq,
    shipping,
    sales,
    signals,
    // 历史新低信号：界面与 CLI 都用它做「只看新低」筛选
    historicalLow: extractHistoricalLow(raw, listRaw, signals),
  };
}

/** 中位数（忽略非数字） */
function median(values) {
  const nums = values.filter((v) => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!nums.length) return null;
  const mid = Math.floor(nums.length / 2);
  const value = nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
  return Number(value.toFixed(2));
}

/** 保留两位小数 */
function money(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Number(value.toFixed(2));
}

module.exports = {
  parseItemPrice,
  extractHistoricalLow,
  extractTiers,
  extractMoq,
  extractShipping,
  extractSales,
  extractPrice,
  extractSignals,
  median,
  money,
  flatten,
};
