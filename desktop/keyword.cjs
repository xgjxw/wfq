/**
 * 关键词抽取（找货 + 热点 共用）
 *
 * 为什么单独一个模块：
 *   找货（一个锚点 → 搜对端）和热点（一批标题 → 提炼热词）用的是同一套词表，
 *   以前分别写在 tools/sourcing_experiment.cjs 里，两处会漂。
 *
 * 设计依据（2026-10-30 用 G2 实验的真实结果复盘出来的）：
 *   1. **词典顺序不能决定选词**。旧实现按 NOUNS 数组顺序取第一个命中，
 *      结果 5 个「小茶几/沙发边几」样本全被选成「置物架」，搜回来 15 条
 *      钢制书架、浴室置物架、仓库货架 —— 标题相似度只有 0.11~0.18。
 *      现在改成「标题里最早出现的那个词优先」，同位置取更长的。
 *      中文标题的主体词通常在句首，修饰词在后，这条比词典顺序可靠。
 *   2. **一个锚点要能出多个查询**（docs/36 的「路线三：多关键词召回」）。
 *      queryOf() 给主查询，queriesOf() 给主查询 + 备选，配额够时再补。
 *   3. **热词提取不能被词典卡死**。抱枕/靠垫/腰靠这些最痛的品类原本不在
 *      词表里（毛绒域 380 条标题只有 37% 抽得出类目），所以另有
 *      extractHotTerms()：词典命中给高权重，未命中的走「品类后缀 + n-gram」。
 *
 * 纯函数，不碰文件/网络，可以直接被界面、CLI、tools 复用。
 */
'use strict';

// ───────────────────────── 词表 ─────────────────────────

/**
 * 噪音词：对搜索召回和热词统计都有害。
 * 注意「装 / 送 / 套」这种单字词只做整词剔除时会误伤（「套装」是品类词的一部分），
 * 所以放在这里的是完整词，单字处理交给 stripNoise 的边界判断。
 */
const NOISE = [
  '网红', '爆款', '新款', '2025', '2026', '包邮', '现货', '秒发', '厂家直销', '一件代发',
  '高颜值', 'ins', '男女', '学生', '专用', '家用', '神器', '整箱', '定制', '刻字', '同款',
  '出租房', '出租屋', '小户型', '简易', '创意', '便携', '大容量', '加厚', '北欧', '简约',
  '可折叠', '迷你', '批发', '百亿补贴', '限时价', '官方正品', '旗舰店', '京东自营',
];

/**
 * 品类词表（按类目分组，长词在前无所谓 —— 选词看标题位置，不看数组顺序）。
 *
 * 「家居软饰 / 小家电」是这轮补的：抱枕、靠垫、腰靠、头枕、按摩枕这些
 * 在旧词表里一个都没有，导致 `compare.cjs` 的类目否决在毛绒域完全失效。
 */
const NOUNS = {
  收纳: ['置物架', '床头柜', '边几', '茶几', '收纳箱', '收纳盒', '书架', '衣柜', '鞋架', '置物篮'],
  杯壶: ['保温杯', '咖啡杯', '水杯', '保温壶', '水壶', '吸管杯', '马克杯', '茶具'],
  儿童玩具: ['磁力片', '磁力棒', '积木', '拼图', '七巧板', '玩具', '公仔', '玩偶'],
  日用清洁: ['簸箕套装', '扫把套装', '扫把', '簸箕', '清洁刷', '拖把', '垃圾桶'],
  家居软饰: ['抱枕被', '抱枕套', '抱枕', '靠垫', '腰靠', '头枕', '颈枕', '坐垫', '睡枕', '沙发垫', '毛毯', '懒人沙发'],
  小家电: ['按摩枕', '按摩仪', '颈椎按摩仪', '加湿器', '取暖器', '电煮锅', '吹风机', '挂烫机'],
};

/**
 * 品类后缀：用来抓「词表里还没有」的新品类。
 * 热词提取时，以这些字结尾的 2~4 字片段会被当作候选品类词。
 */
const CATEGORY_SUFFIX = [
  '杯', '壶', '碗', '盘', '锅', '刀', '勺', '垫', '枕', '被', '毯', '套', '罩', '袋', '包',
  '架', '柜', '箱', '盒', '筐', '篮', '椅', '桌', '灯', '镜', '钟',
  '机', '器', '仪', '泵', '扇', '炉',
  '玩具', '公仔', '玩偶', '地板', '车品',
];

/** 属性词：热词统计里当作「场景/材质」信号，不单独成词条 */
const ATTRIBUTE_WORDS = [
  '记忆棉', 'pp棉', '乳胶', '硅胶', '不锈钢', '陶瓷', '玻璃', '竹', '木',
  '车载', '办公室', '床上', '沙发', '客厅', '卧室', '厨房', '浴室', '宠物', '儿童',
  '电动', '手动', '充电', '折叠', '可拆洗', '加大', '特大',
];

/**
 * 上位词（泛类词）。它们压不过具体品类词：
 * 「卡皮巴拉毛绒玩具公仔…」里「玩具」出现得比「公仔」早，但拿「玩具」去搜 1688
 * 会召回一堆不相关的东西。只有标题里没有具体词时，才退而用泛词。
 */
const GENERIC_NOUNS = new Set(['玩具', '水杯', '收纳', '服装', '毯子', '茶具']);

const ALL_NOUNS = [...new Set(Object.values(NOUNS).flat())];

/**
 * 已知的「不是词」的碎片。后缀法能抓到词表外的新品类（这轮抓到抱枕被、腰枕），
 * 代价是会漏出粘连碎片。清单短，遇到就加，比调阈值稳。
 */
const SUFFIX_BLACKLIST = new Set(['靠套', '载枕', '用座椅', '枕靠枕', '脖枕套']);

/**
 * 品牌 / IP / 厂名词。
 *
 * 为什么必须有：热门榜上的锚点常常是 IP 款（卡皮巴拉、爱尚熊、小鲨 bee），
 * 而品类词只能搜出「公仔」这种泛结果 —— 实测 6 个锚点里有 3 个因此「没找到」，
 * 1688 拿「公仔」召回的是奶牛/狐狸/星黛露，一条卡皮巴拉都没有。
 *
 * 表会随遇到的货增长；拉丁词不需要进表（下面按长度自动识别）。
 */
const BRANDS = [
  '卡皮巴拉', '水豚', '爱尚熊', '迪士尼', '小猪佩奇', '星黛露', '草莓熊', '奶龙', '裸熊',
  '京东京造', '名创优品', '无印良品', '佳奥', '夕多', '布鲁奇', '泰迪拾光', '欣格', '乐乐鱼',
  '炊大皇', '希乐', '富光', '乐扣', '九阳', '苏泊尔', '小米', '华为', '倍思', '绿联',
  '奈雪的茶', '可口可乐', '卡西欧', '国誉', '晨光', '得力',
];

/** 拉丁品牌：>=3 个字母的独立词（muji / licheers / hape / 3m 之外的一般都够） */
const LATIN_BRAND = /(?:^|[^a-z])([a-z]{3,})(?![a-z])/i;

/**
 * 抽品牌/厂名。返回 null 表示没有可信品牌词。
 * 拉丁词优先（更明确），其次查 CJK 表（长词优先，避免「小米」吃掉「小米粒」）。
 */
function brandOf(title) {
  const t = text(title);
  const latin = t.match(LATIN_BRAND);
  if (latin && !/^(the|for|and|new|set|pro|max|plus|ins|pp|pvc|abs)$/i.test(latin[1])) {
    return latin[1];
  }
  const dict = [...BRANDS].sort((a, b) => b.length - a.length);
  for (const b of dict) if (t.includes(b)) return b;
  return null;
}

// ───────────────────────── 基础工具 ─────────────────────────

function text(title) {
  return String(title == null ? '' : title);
}

/** 去掉噪音词与标点，只保留中文/字母/数字 */
function stripNoise(title) {
  let t = text(title);
  for (const w of NOISE) t = t.split(w).join('');
  // 全角标点、空格、分隔符一律去掉，避免「置物架！」这类尾巴污染热词
  return t.replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
}

/** 中文按二字组切，英文数字按词切（与 grouping.cjs 同口径） */
function bigrams(title) {
  const s = stripNoise(title).toLowerCase();
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  (text(title).toLowerCase().match(/[a-z]{2,}|\d{3,}/g) || []).forEach((w) => set.add(w));
  return set;
}

// ───────────────────────── 品类词 ─────────────────────────

/**
 * 取「标题里最早出现的品类词」。
 *
 * @param {string} title
 * @param {string} [category] 给了就只在这个类目的词表里找（样本表有类目时更准）
 * @returns {{noun:string|null, at:number, alternates:string[]}}
 */
function pickNoun(title, category) {
  const t = text(title);
  const dict = (category && NOUNS[category]) || ALL_NOUNS;
  const hits = [];
  for (const w of dict) {
    const at = t.indexOf(w);
    if (at >= 0) hits.push({ w, at, len: w.length });
  }
  // 有具体词就不用泛词
  const specific = hits.filter((h) => !GENERIC_NOUNS.has(h.w));
  const pool = specific.length ? specific : hits;
  // 位置优先；同位置取更长的（「抱枕被」胜过「抱枕」）
  pool.sort((a, b) => a.at - b.at || b.len - a.len || a.w.localeCompare(b.w));
  if (!pool.length) return { noun: null, at: -1, alternates: [] };

  const noun = pool[0].w;
  // 备选：不同词的其它命中，按出现顺序。
  // 但要排掉赠品/配件：「布鲁奇磁力棒36件套送收纳盒」里的「收纳盒」是赠品，
  // 当备选查询会把结果带偏（实测它排到了备选第一位）。
  const GIFT_PREFIX = /[送赠配带]\s*$/;
  const alternates = [];
  for (const h of pool.slice(1)) {
    if (h.w === noun || alternates.includes(h.w)) continue;
    if (GIFT_PREFIX.test(t.slice(Math.max(0, h.at - 1), h.at))) continue;
    alternates.push(h.w);
  }
  return { noun, at: hits[0].at, alternates };
}

// ───────────────────────── 规格词 ─────────────────────────

/**
 * 抽规格：容量 / 件数 / 尺寸 / 重量。
 * 只取「能直接拼进搜索词」的那一个作为主规格（容量 > 件数 > 尺寸 > 重量）。
 */
function specOf(title) {
  const t = text(title);
  const all = [];
  const push = (raw, kind, value, unit) => {
    if (!all.some((x) => x.raw === raw)) all.push({ raw: raw.replace(/\s+/g, ''), kind, value, unit });
  };

  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(ml|ML|毫升)/g)) push(m[0], '容量', parseFloat(m[1]), 'ml');
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(l|L|升)(?![a-zA-Z])/g)) push(m[0], '容量', parseFloat(m[1]) * 1000, 'ml');
  for (const m of t.matchAll(/(\d+)\s*(件套|件装|个装|只装|支装|片装|包装|抽|片|根|件|个|只|条|双|对|卷|包)/g)) {
    push(m[0], '件数', parseInt(m[1], 10), m[2]);
  }
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(cm|CM|厘米|mm|寸)/g)) push(m[0], '尺寸', parseFloat(m[1]), m[2]);
  for (const m of t.matchAll(/(\d+(?:\.\d+)?)\s*(kg|KG|g|G|克|千克|斤)(?![a-zA-Z])/g)) push(m[0], '重量', parseFloat(m[1]), m[2]);

  const order = { 容量: 0, 件数: 1, 尺寸: 2, 重量: 3 };
  all.sort((a, b) => order[a.kind] - order[b.kind]);

  // 能拼进搜索词的规格只有两种：
  //   容量（500ml / 1.2L）—— 标品的硬区分
  //   大件数（36件套 / 72根）—— 「套数/根数」本身就是款式
  // 「1个装 / 2个装」是包装数量、「23厘米」是尺寸变体，拿去搜只会把结果收窄到不相关，
  // 所以它们留在 specs 里做证据，但不进查询词。
  const usable = (x) => x.kind === '容量' || (x.kind === '件数' && x.value >= 10);
  const primary = all.find(usable) || null;
  return {
    specs: all,
    primary: primary ? primary.raw : '',
    primaryKind: primary ? primary.kind : null,
  };
}

// ───────────────────────── 查询词 ─────────────────────────

/**
 * 给一个商品标题拼搜索词。
 *
 * @returns {{query:string, noun:string|null, spec:string, alternates:string[], source:'dict'|'fallback'}}
 */
function queryOf(title, category) {
  const t = text(title);
  const picked = pickNoun(t, category);
  const spec = specOf(t).primary;
  const brand = brandOf(t);

  let noun = picked.noun;
  let source = 'dict';
  if (!noun) {
    // 兜底：去掉噪音后取开头 2~6 字（比整句搜索好得多）
    const cleaned = stripNoise(t);
    const m = cleaned.match(/^[A-Za-z一-龥]{2,6}/);
    noun = m ? m[0] : cleaned.slice(0, 6);
    source = 'fallback';
  }

  // 品牌词放在最前面（1688 的搜索对词序不敏感，但人看着更清楚）
  const parts = [];
  if (brand && !noun.includes(brand) && !brand.includes(noun)) parts.push(brand);
  parts.push(noun);
  if (spec) parts.push(spec);
  const query = parts.filter(Boolean).join(' ').trim();

  const alternates = picked.alternates.filter((w) => w !== noun);
  return { query, noun, brand, spec, alternates, source };
}

/**
 * 多查询召回（docs/36「路线三」）：主查询 + 备选查询。
 *
 * 1688 每次搜索要占配额，所以默认最多给 3 条，调用方按配额决定跑几条。
 */
function queriesOf(title, category, max = 3) {
  const base = queryOf(title, category);
  const out = [base.query];

  // 第一条备选：去掉品牌词的泛查询（品牌搜空了还能退一步）
  if (base.brand) {
    const plain = [base.noun, base.spec].filter(Boolean).join(' ').trim();
    if (plain && !out.includes(plain)) out.push(plain);
  }
  // 其余备选：换品类词
  for (const w of base.alternates) {
    if (out.length >= max) break;
    const q = [base.brand, w, base.spec].filter(Boolean).join(' ').trim();
    if (q && !out.includes(q)) out.push(q);
  }
  return { queries: out, source: base.source, noun: base.noun, brand: base.brand, spec: base.spec };
}

// ───────────────────────── 热词提取 ─────────────────────────

/**
 * 从一批标题里提炼热词（「监测热点 → 自动提取热点词」的后半段）。
 *
 * 打分思路：
 *   - 词典命中的品类词权重高（已知品类，召回质量有保证）
 *   - 未命中的走「词尾是品类后缀」的 2~4 字片段，权重低（可能是新品类，也可能不是）
 *   - 覆盖的标题数（docFreq）是主指标；出现次数（count）是副指标
 *
 * @param {Array<{title:string, category?:string, price?:number, discount?:number, at?:string}>} items
 * @param {{minDocFreq?:number, limit?:number, known?:boolean}} [opts]
 */
function extractHotTerms(items, opts = {}) {
  const minDocFreq = opts.minDocFreq == null ? 2 : opts.minDocFreq;
  const limit = opts.limit == null ? 30 : opts.limit;

  const terms = new Map();
  const bump = (term, kind, item, weight) => {
    if (!terms.has(term)) {
      terms.set(term, { term, kind, docFreq: 0, count: 0, weight, categories: new Set(), examples: [] });
    }
    const rec = terms.get(term);
    rec.docFreq += 1;
    rec.weight = Math.max(rec.weight, weight);
    if (item.category) rec.categories.add(item.category);
    if (rec.examples.length < 3) rec.examples.push(text(item.title).slice(0, 40));
  };

  for (const item of items || []) {
    const title = text(item && item.title);
    if (!title) continue;

    // 1) 词典命中：一个标题里可能同时出现多个品类词，都算命中
    const seen = new Set();
    for (const w of ALL_NOUNS) {
      if (title.includes(w) && !seen.has(w)) {
        seen.add(w);
        terms.set(w, terms.get(w) || { term: w, kind: 'dict', docFreq: 0, count: 0, weight: 1, categories: new Set(), examples: [] });
        bump(w, 'dict', item, 1);
      }
    }

    // 2) 未命中词表：找以品类后缀结尾的 2~4 字片段
    const cleaned = stripNoise(title);
    for (let end = 2; end <= cleaned.length; end += 1) {
      for (let len = 2; len <= 4 && end - len >= 0; len += 1) {
        const cand = cleaned.slice(end - len, end);
        if (cand.length < 2) continue;
        if (!CATEGORY_SUFFIX.some((s) => cand.endsWith(s))) continue;
        if ([...seen].some((w) => w.includes(cand) || cand.includes(w))) continue; // 已知词覆盖的不重复计
        if (/^\d+$/.test(cand)) continue;
        terms.set(cand, terms.get(cand) || { term: cand, kind: 'suffix', docFreq: 0, count: 0, weight: 0.5, categories: new Set(), examples: [] });
        bump(cand, 'suffix', item, 0.5);
      }
    }

    // 3) 属性词只做标签，不进排行榜
  }

  const list = [...terms.values()]
    .filter((r) => r.docFreq >= minDocFreq)
    .map((r) => ({
      term: r.term,
      kind: r.kind,
      docFreq: r.docFreq,
      score: Number((r.docFreq * r.weight).toFixed(2)),
      categories: [...r.categories],
      examples: r.examples,
    }))
    .sort((a, b) => b.score - a.score || b.docFreq - a.docFreq || a.term.localeCompare(b.term));

  // 剪碎片：后缀命中出来的词，如果**包含**了一个出现更多的词，它就是这个词的粘连碎片。
  //   枕靠枕(14) 含 靠枕(105)       → 砍（「枕」+「靠枕」粘起来的）
  //   用座椅(13) 含 座椅(50)        → 砍
  //   座椅靠枕(15) 含 靠枕(105)     → 砍
  //   抱枕被(11) 是词典词，不受这条影响
  // 用严格大于（>）而不是 >=：像「靠背垫(17)」含「背垫(17)」这种同频的，
  // 更长的那个通常是真词，两个都留。
  const kept = list.filter((t) => {
    if (t.kind !== 'suffix') return true;
    if (SUFFIX_BLACKLIST.has(t.term)) return false;
    return !list.some(
      (o) => o !== t && o.term !== t.term && t.term.includes(o.term) && o.docFreq > t.docFreq
    );
  });

  return kept.slice(0, limit);
}

/** 从一批标题里提炼属性标签（场景/材质），供热点报告做归类 */
function extractAttributes(items, limit = 15) {
  const counts = new Map();
  for (const item of items || []) {
    const title = text(item && item.title);
    for (const w of ATTRIBUTE_WORDS) {
      if (title.includes(w)) counts.set(w, (counts.get(w) || 0) + 1);
    }
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([term, docFreq]) => ({ term, docFreq }));
}

module.exports = {
  NOISE,
  NOUNS,
  ALL_NOUNS,
  CATEGORY_SUFFIX,
  ATTRIBUTE_WORDS,
  stripNoise,
  bigrams,
  pickNoun,
  brandOf,
  BRANDS,
  specOf,
  queryOf,
  queriesOf,
  extractHotTerms,
  extractAttributes,
  SUFFIX_BLACKLIST,
};
