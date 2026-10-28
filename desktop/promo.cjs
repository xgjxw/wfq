/**
 * 大促：规则、到手价估算、先涨后降、候选打分（docs/32 §4 迭代 5）
 *
 * 三条硬约束：
 *   1. **默认模板随包发（只读）**，用户副本放 `PATHS.DATA/promo-rules.json`；
 *      程序目录只读，用户要改的是副本。
 *   2. **过期 / 没到期的规则不参与计算**；每个数字都要说明「按哪条规则估的」。
 *   3. 按规则算出来的是**估算到手价**，必须和页面抓到的到手价分开显示，不能混。
 *
 * 打分不做黑盒：每一项的分值和理由都要输出（计划要求「没有不带理由的推荐」）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');

const DEFAULT_RULES_FILE = path.join(__dirname, 'promo-rules.default.json');
const PHASES = ['presale', 'deposit', 'final', 'onsale'];
const PHASE_LABEL = { presale: '预售', deposit: '定金', final: '尾款', onsale: '现货' };

const DAY = 86400000;

function rulesPath(dataDir) {
  return path.join(dataDir || PATHS.DATA, 'promo-rules.json');
}

/** 读用户副本；没有就从只读模板复制一份过来（用户可改），返回 { rules, events, copied } */
function loadRules(dataDir) {
  const target = rulesPath(dataDir);
  if (fs.existsSync(target)) {
    try {
      const raw = JSON.parse(fs.readFileSync(target, 'utf8'));
      return { rules: normalize(raw.rules || []), events: raw.events || [], copied: false, path: target };
    } catch (err) {
      return { rules: [], events: [], copied: false, path: target, error: '规则文件损坏：' + err.message };
    }
  }
  // 首次运行：把只读模板写进 DATA
  let template = { rules: [], events: [] };
  try {
    template = JSON.parse(fs.readFileSync(DEFAULT_RULES_FILE, 'utf8'));
  } catch (err) {
    return { rules: [], events: [], copied: false, path: target, error: '默认模板缺失：' + err.message };
  }
  const copy = { schemaVersion: template.schemaVersion || 1, events: template.events || [], rules: template.rules || [], copiedFrom: 'promo-rules.default.json' };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, JSON.stringify(copy, null, 2), 'utf8');
  } catch (err) {
    return { rules: normalize(copy.rules), events: copy.events, copied: false, path: target, error: '无法写入副本：' + err.message };
  }
  return { rules: normalize(copy.rules), events: copy.events, copied: true, path: target };
}

function saveRules(payload, dataDir) {
  const target = rulesPath(dataDir);
  const body = {
    schemaVersion: 1,
    events: payload.events || [],
    rules: (payload.rules || []).map((r) => ({ ...r, updatedAt: new Date().toISOString() })),
  };
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(body, null, 2), 'utf8');
  return body;
}

function normalize(rules) {
  return (rules || [])
    .filter((r) => r && r.id && r.type)
    .map((r) => ({
      ...r,
      phase: PHASES.includes(r.phase) ? r.phase : 'onsale',
      platforms: Array.isArray(r.platforms) ? r.platforms : ['*'],
      categories: Array.isArray(r.categories) ? r.categories : ['*'],
      params: r.params || {},
    }));
}

/**
 * 规则合理性校验（防手误）
 *
 * 手填最容易出的错：满 100 减 120、立减 1.5（150%）、券面额大于门槛、时间窗反了。
 * 这些错会让到手价算成负数或离谱值，所以既要拦，也要在界面上说清哪里错。
 */
function validateRule(rule) {
  const errors = [];
  const r = rule || {};
  if (!r.name || !String(r.name).trim()) errors.push('规则名不能为空');

  const s = new Date(r.start).getTime();
  const e = new Date(r.end).getTime();
  if (Number.isNaN(s) || Number.isNaN(e)) errors.push('开始 / 结束时间格式不对');
  else if (s >= e) errors.push('结束时间必须晚于开始时间');

  const p = r.params || {};
  if (r.type === 'threshold') {
    if (!(p.threshold > 0)) errors.push('满减门槛必须大于 0');
    if (!(p.minus > 0)) errors.push('满减金额必须大于 0');
    if (p.threshold > 0 && p.minus > 0 && p.minus >= p.threshold) errors.push('「减」不能大于等于「满」（会把价格算成 0 或负数）');
  } else if (r.type === 'official') {
    if (!(p.rate > 0 && p.rate < 1)) errors.push('立减率要在 0 和 1 之间（0.1 = 减 10%）');
    if (p.cap != null && !(p.cap > 0)) errors.push('封顶金额必须大于 0');
  } else if (r.type === 'coupon') {
    if (!(p.face > 0)) errors.push('券面额必须大于 0');
    if (p.threshold != null && p.face > p.threshold) errors.push('券面额不能大于门槛');
  } else if (r.type === 'deposit') {
    if (!(p.deposit > 0)) errors.push('定金必须大于 0');
    if (!(p.offset > 0)) errors.push('抵扣金额必须大于 0');
    if (p.offset <= p.deposit) errors.push('抵扣金额要大于定金，否则没有膨胀效果');
  }
  return { ok: errors.length === 0, errors };
}

/** 规则是否在指定时间生效（且平台匹配） */
function isActive(rule, at, platform) {
  const t = new Date(at).getTime();
  if (Number.isNaN(t)) return false;
  const start = new Date(rule.start).getTime();
  const end = new Date(rule.end).getTime();
  if (Number.isNaN(start) || Number.isNaN(end)) return false;
  if (t < start || t > end) return false;
  if (!platform) return true;
  const plats = rule.platforms || ['*'];
  return plats.includes('*') || plats.includes(platform);
}

function activeRules(rules, at, platform) {
  return normalize(rules).filter((r) => isActive(r, at, platform));
}

/**
 * 按规则估算到手价
 *
 * 顺序固定：官方立减 → 跨店满减 → 平台券（券只能用一张，取最优）。
 * 每步都记 breakdown，界面要能展开「这 22 块是怎么减出来的」。
 */
function applyRules(comparablePrice, rules, opts = {}) {
  const base = typeof comparablePrice === 'number' && Number.isFinite(comparablePrice) ? comparablePrice : null;
  if (base == null || base <= 0) {
    return { base, finalPrice: null, breakdown: [], estimated: true, rulesUsed: [], note: '无可比价，无法按规则估算' };
  }

  let price = base;
  const breakdown = [];
  const rulesUsed = [];

  // 非法规则（手填错误）不参与计算，并记下来让界面提示
  const skipped = [];
  const usable = [];
  for (const r of rules) {
    const v = validateRule(r);
    if (v.ok) usable.push(r);
    else skipped.push({ id: r.id, name: r.name, errors: v.errors });
  }

  const sorted = [...usable].sort((a, b) => {
    const order = { official: 0, threshold: 1, coupon: 2, deposit: 3 };
    return (order[a.type] ?? 9) - (order[b.type] ?? 9);
  });

  for (const rule of sorted) {
    const p = rule.params || {};
    if (rule.type === 'official') {
      if (typeof p.rate === 'number' && p.rate > 0) {
        let cut = price * p.rate;
        if (typeof p.cap === 'number' && p.cap > 0) cut = Math.min(cut, p.cap);
        cut = round2(cut);
        price = round2(price - cut);
        breakdown.push({ rule: rule.name, type: 'official', cut, detail: `官方立减 ${(p.rate * 100).toFixed(0)}%${p.cap ? `（封顶 ¥${p.cap}）` : ''}` });
        rulesUsed.push(rule.id);
      }
    } else if (rule.type === 'threshold') {
      if (typeof p.threshold === 'number' && p.threshold > 0 && typeof p.minus === 'number' && p.minus > 0) {
        const times = Math.floor(price / p.threshold);
        if (times > 0) {
          const cut = round2(times * p.minus);
          price = round2(price - cut);
          breakdown.push({ rule: rule.name, type: 'threshold', cut, detail: `满 ${p.threshold} 减 ${p.minus} × ${times} 档` });
          rulesUsed.push(rule.id);
        }
      }
    } else if (rule.type === 'coupon') {
      if (typeof p.face === 'number' && p.face > 0 && price >= (p.threshold || 0)) {
        const cut = round2(Math.min(p.face, price));
        price = round2(price - cut);
        breakdown.push({ rule: rule.name, type: 'coupon', cut, detail: `平台券 满 ${p.threshold || 0} 减 ${p.face}` });
        rulesUsed.push(rule.id);
      }
    } else if (rule.type === 'deposit') {
      if (typeof p.deposit === 'number' && typeof p.offset === 'number') {
        // 定金膨胀：定金 X 抵 Y，相当于额外减 (Y - X)
        const gain = round2(Math.max(0, p.offset - p.deposit));
        if (gain > 0) {
          price = round2(price - gain);
          breakdown.push({ rule: rule.name, type: 'deposit', cut: gain, detail: `定金 ¥${p.deposit} 抵 ¥${p.offset}` });
          rulesUsed.push(rule.id);
        }
      }
    }
  }

  return {
    base,
    finalPrice: round2(Math.max(price, 0)),
    breakdown,
    rulesUsed,
    skipped,
    estimated: true,
    note: skipped.length
      ? `按规则估算（有 ${skipped.length} 条规则填错已跳过：${skipped.map((x) => x.name).join('、')}）`
      : '按规则估算，不是页面抓到的到手价',
  };
}

function round2(v) {
  return typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(2)) : null;
}

/**
 * 先涨后降（计划：大促前 30 天中位数 vs 大促前 7 天最高价 vs 大促价）
 *
 * @param {Array<{observedAt:string, comparablePrice:number|null}>} points
 * @param {string} promoAt 大促当天（ISO）
 */
function detectPriceHike(points, promoAt) {
  const promoT = new Date(promoAt).getTime();
  const list = (points || [])
    .filter((p) => typeof p.comparablePrice === 'number')
    .map((p) => ({ t: new Date(p.observedAt).getTime(), v: p.comparablePrice }))
    .filter((p) => Number.isFinite(p.t))
    .sort((a, b) => a.t - b.t);

  const days = new Set(list.map((p) => String(new Date(p.t).toISOString().slice(0, 10)))).size;
  const baseline = list.filter((p) => p.t >= promoT - 30 * DAY && p.t < promoT - 7 * DAY);
  const preWeek = list.filter((p) => p.t >= promoT - 7 * DAY && p.t < promoT);
  const promo = list.filter((p) => p.t >= promoT && p.t < promoT + DAY);

  const median = (arr) => {
    const v = arr.map((x) => x.v).sort((a, b) => a - b);
    if (!v.length) return null;
    const mid = Math.floor(v.length / 2);
    return round2(v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2);
  };

  const baselineMedian = median(baseline);
  const preMax = preWeek.length ? round2(Math.max(...preWeek.map((p) => p.v))) : null;
  const promoPrice = promo.length ? round2(promo[promo.length - 1].v) : null;

  const enough = days >= 14 && baseline.length >= 3 && preWeek.length >= 1 && promoPrice != null;
  if (!enough) {
    return { enough: false, samples: list.length, days, baselineMedian, preMax, promoPrice, hike: null, reason: `样本不足（需要 ≥14 天日采样，现在 ${days} 天）` };
  }

  const hike = preMax != null && baselineMedian != null ? preMax > baselineMedian * 1.15 : false;
  const dropPct = baselineMedian ? round2(((baselineMedian - promoPrice) / baselineMedian) * 100) : null;
  return {
    enough: true,
    samples: list.length,
    days,
    baselineMedian,
    preMax,
    promoPrice,
    hike,
    dropPct,
    reason: hike
      ? `大促前一周最高 ¥${preMax}，比 30 天中位 ¥${baselineMedian} 高 ${round2(((preMax - baselineMedian) / baselineMedian) * 100)}% → 疑似先涨后降`
      : `大促前一周没超过中位的 15% → 未见先涨后降`,
  };
}

/**
 * 候选打分（透明加权，不做黑盒）
 *
 * 五个因子，各自独立可解释；权重可在 opts 里改。
 */
const SCORE_WEIGHTS = {
  spread: 0.3, // 价差倍数
  position: 0.2, // 历史位置（越低越好）
  contribution: 0.25, // 单件贡献（来自测算 2.0）
  freshness: 0.15, // 数据新鲜度
  samples: 0.1, // 样本数
};

function scoreCandidate(input = {}, opts = {}) {
  const w = { ...SCORE_WEIGHTS, ...(opts.weights || {}) };
  const parts = [];

  // 1) 价差倍数：零售中位 / 货源价，1.0~4.0 映射到 0~1
  const spread = typeof input.spreadMultiple === 'number' ? input.spreadMultiple : null;
  const spreadPoint = spread == null ? 0 : clamp((spread - 1) / 3);
  parts.push({
    key: 'spread',
    label: '价差倍数',
    weight: w.spread,
    value: spread,
    point: round2(spreadPoint),
    reason: spread == null ? '价差未知' : `零售约为货源的 ${spread.toFixed(1)} 倍`,
  });

  // 2) 历史位置：当前价在 30 天区间的百分位，越靠低越好
  const pos = typeof input.pricePosition === 'number' ? input.pricePosition : null; // 0=最低 1=最高
  const posPoint = pos == null ? 0 : 1 - clamp(pos);
  parts.push({
    key: 'position',
    label: '历史位置',
    weight: w.position,
    value: pos,
    point: round2(posPoint),
    reason: pos == null ? '历史样本不足' : `当前价处于 30 天的 ${(pos * 100).toFixed(0)}% 位置`,
  });

  // 3) 单件贡献：达到目标贡献得满分，0 或负分得 0
  const contribution = typeof input.contribution === 'number' ? input.contribution : null;
  const target = typeof input.targetContribution === 'number' ? input.targetContribution : 5;
  const contribPoint = contribution == null || contribution <= 0 ? 0 : clamp(contribution / Math.max(target, 1));
  parts.push({
    key: 'contribution',
    label: '单件贡献',
    weight: w.contribution,
    value: contribution,
    point: round2(contribPoint),
    reason:
      contribution == null
        ? '还没测算（去测算页补成本假设）'
        : contribution <= 0
          ? `贡献 ¥${contribution.toFixed(2)}，不赚钱`
          : `贡献 ¥${contribution.toFixed(2)}（目标 ¥${target}）`,
  });

  // 4) 数据新鲜度：3 天内满分，超过 14 天为 0
  const freshDays = typeof input.daysSinceSample === 'number' ? input.daysSinceSample : null;
  const freshPoint = freshDays == null ? 0 : clamp(1 - (freshDays - 3) / 11);
  parts.push({
    key: 'freshness',
    label: '数据新鲜度',
    weight: w.freshness,
    value: freshDays,
    point: round2(freshPoint),
    reason: freshDays == null ? '没有采样时间' : `${freshDays} 天前采的样`,
  });

  // 5) 样本数：14 天以上满分
  const samples = typeof input.sampleDays === 'number' ? input.sampleDays : null;
  const samplePoint = samples == null ? 0 : clamp(samples / 14);
  parts.push({
    key: 'samples',
    label: '样本数',
    weight: w.samples,
    value: samples,
    point: round2(samplePoint),
    reason: samples == null ? '样本未知' : `${samples} 天采样`,
  });

  const score = parts.reduce((sum, p) => sum + p.weight * p.point, 0);
  const missing = parts.filter((p) => p.value == null).map((p) => p.label);
  return {
    score: round2(score),
    parts,
    missing,
    summary: `综合 ${(score * 100).toFixed(0)} 分` + (missing.length ? `（缺：${missing.join('、')}）` : ''),
  };
}

function clamp(v) {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

/** 当前处于哪个大促阶段（用来在页头画阶段条） */
function currentEvent(events, at = new Date()) {
  const t = new Date(at).getTime();
  for (const e of events || []) {
    const d = new Date(e.date);
    if (Number.isNaN(d.getTime())) continue;
    const diff = Math.round((d.getTime() - t) / DAY);
    if (diff >= 0 && diff <= 30) return { ...e, daysLeft: diff };
  }
  return null;
}

module.exports = {
  DEFAULT_RULES_FILE,
  PHASES,
  PHASE_LABEL,
  SCORE_WEIGHTS,
  rulesPath,
  loadRules,
  saveRules,
  normalize,
  isActive,
  validateRule,
  activeRules,
  applyRules,
  detectPriceHike,
  scoreCandidate,
  currentEvent,
  round2,
};
