/** 纯 Node 自检：node promo.test.cjs */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wfq-promo-'));
const promo = require('./promo.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

// ── 规则文件：默认模板随包发，用户副本落到 DATA ──
ok('首次运行把只读模板复制成 DATA 里的可编辑副本', () => {
  const r = promo.loadRules(tmp);
  assert.strictEqual(r.copied, true, '首次应该复制');
  assert.ok(r.rules.length > 0, '模板里要有规则');
  assert.ok(fs.existsSync(path.join(tmp, 'promo-rules.json')), '副本要落在 DATA');
});

ok('第二次读的是副本，不再复制', () => {
  const r = promo.loadRules(tmp);
  assert.strictEqual(r.copied, false);
});

ok('改副本不影响只读模板', () => {
  const before = JSON.parse(fs.readFileSync(promo.DEFAULT_RULES_FILE, 'utf8'));
  promo.saveRules({ events: [], rules: [{ id: 'x', name: '测试规则', type: 'threshold', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', platforms: ['taobao'], params: { threshold: 100, minus: 10 } }] }, tmp);
  const after = JSON.parse(fs.readFileSync(promo.DEFAULT_RULES_FILE, 'utf8'));
  assert.deepStrictEqual(before.rules.length, after.rules.length, '模板不能被改');
  assert.strictEqual(promo.loadRules(tmp).rules.length, 1);
});

// ── 时间窗 ──
const RULES = [
  { id: 'a', name: '淘宝满300减50', type: 'threshold', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', platforms: ['taobao'], params: { threshold: 300, minus: 50 } },
  { id: 'b', name: '京东官方立减10%', type: 'official', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', platforms: ['jd'], params: { rate: 0.1 } },
  { id: 'c', name: '过期规则', type: 'threshold', phase: 'onsale', start: '2025-11-01T00:00:00+08:00', end: '2025-11-11T23:59:59+08:00', platforms: ['taobao'], params: { threshold: 100, minus: 99 } },
];

ok('过期规则不参与计算；平台不匹配也不参与', () => {
  const at = '2026-11-05T12:00:00+08:00';
  const active = promo.activeRules(RULES, at, 'taobao');
  assert.deepStrictEqual(active.map((r) => r.id), ['a'], '只有 a 生效（c 过期、b 是京东）');
});

ok('规则不在时间窗内 → 到手价 = 可比价，且说明没有规则', () => {
  const at = '2026-10-01T12:00:00+08:00';
  const active = promo.activeRules(RULES, at, 'taobao');
  const r = promo.applyRules(320, active);
  assert.strictEqual(r.finalPrice, 320);
  assert.deepStrictEqual(r.breakdown, []);
  assert.strictEqual(r.estimated, true);
});

// ── 到手价估算 ──
ok('满减：320 按满300减50 → 270，并给出明细', () => {
  const at = '2026-11-05T12:00:00+08:00';
  const r = promo.applyRules(320, promo.activeRules(RULES, at, 'taobao'));
  assert.strictEqual(r.finalPrice, 270);
  assert.strictEqual(r.breakdown.length, 1);
  assert.strictEqual(r.breakdown[0].cut, 50);
  assert.ok(/满 300 减 50/.test(r.breakdown[0].detail));
  assert.strictEqual(r.estimated, true, '必须标明是估算');
});

ok('满减按档数累加：900 → 750', () => {
  const at = '2026-11-05T12:00:00+08:00';
  const r = promo.applyRules(900, promo.activeRules(RULES, at, 'taobao'));
  assert.strictEqual(r.finalPrice, 750);
});

ok('官方立减 + 满减可叠加，顺序固定（立减先算）', () => {
  const rules = [
    { id: 'o', name: '立减10%', type: 'official', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', platforms: ['*'], params: { rate: 0.1 } },
    { id: 't', name: '满300减50', type: 'threshold', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', platforms: ['*'], params: { threshold: 300, minus: 50 } },
  ];
  const r = promo.applyRules(1000, rules);
  // 1000 → 立减 100 → 900 → 满减 3 档 150 → 750
  assert.strictEqual(r.finalPrice, 750);
  assert.deepStrictEqual(r.breakdown.map((b) => b.type), ['official', 'threshold']);
});

ok('券有门槛：不满门槛不减', () => {
  const rules = [{ id: 'c', name: '满100减20', type: 'coupon', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', platforms: ['*'], params: { face: 20, threshold: 100 } }];
  assert.strictEqual(promo.applyRules(99, rules).finalPrice, 99);
  assert.strictEqual(promo.applyRules(120, rules).finalPrice, 100);
});

ok('没有可比价 → 不出估算，不填 0', () => {
  const r = promo.applyRules(null, RULES);
  assert.strictEqual(r.finalPrice, null);
  assert.strictEqual(r.breakdown.length, 0);
});

// ── 先涨后降 ──
function series(values, startISO, days = 1) {
  const start = new Date(startISO).getTime();
  return values.map((v, i) => ({ observedAt: new Date(start + i * days * 86400000).toISOString(), comparablePrice: v }));
}

ok('样本不足 14 天 → 不给结论', () => {
  const points = series([100, 100, 100, 100, 100], '2026-10-01T00:00:00Z');
  const r = promo.detectPriceHike(points, '2026-11-11T00:00:00Z');
  assert.strictEqual(r.enough, false);
  assert.ok(/样本不足/.test(r.reason));
});

ok('先涨后降：大促前一周抬价 → 识别出来', () => {
  // 30 天基线 100；前 7 天抬到 130；大促当天回 95
  const pts = [];
  for (let i = 0; i < 30; i += 1) pts.push({ observedAt: new Date(new Date('2026-10-04T00:00:00Z').getTime() + i * 86400000).toISOString(), comparablePrice: 100 });
  for (let i = 0; i < 6; i += 1) pts.push({ observedAt: new Date(new Date('2026-11-04T00:00:00Z').getTime() + i * 86400000).toISOString(), comparablePrice: 130 });
  pts.push({ observedAt: '2026-11-11T02:00:00.000Z', comparablePrice: 95 });
  const r = promo.detectPriceHike(pts, '2026-11-11T00:00:00Z');
  assert.strictEqual(r.enough, true);
  assert.strictEqual(r.hike, true);
  assert.ok(r.dropPct > 0);
  assert.ok(/先涨后降/.test(r.reason));
});

ok('正常降价：未见先涨后降', () => {
  const pts = [];
  for (let i = 0; i < 30; i += 1) pts.push({ observedAt: new Date(new Date('2026-10-04T00:00:00Z').getTime() + i * 86400000).toISOString(), comparablePrice: 100 });
  pts.push({ observedAt: '2026-11-09T00:00:00.000Z', comparablePrice: 102 });
  pts.push({ observedAt: '2026-11-11T02:00:00.000Z', comparablePrice: 88 });
  const r = promo.detectPriceHike(pts, '2026-11-11T00:00:00Z');
  assert.strictEqual(r.hike, false);
  assert.ok(/未见先涨后降/.test(r.reason));
});

// ── 候选打分：每项都要有理由 ──
ok('打分每项都有分值和理由，缺项会被点名', () => {
  const r = promo.scoreCandidate({ spreadMultiple: 3, pricePosition: 0.2, contribution: 8, daysSinceSample: 1, sampleDays: 20 });
  assert.strictEqual(r.parts.length, 5);
  for (const p of r.parts) {
    assert.ok(typeof p.point === 'number', p.key + ' 缺分值');
    assert.ok(p.reason && p.reason.length > 0, p.key + ' 缺理由');
  }
  assert.ok(r.score > 0.6, '各项都好时总分应该高');
  assert.deepStrictEqual(r.missing, []);

  const poor = promo.scoreCandidate({ spreadMultiple: null, contribution: -5 });
  assert.ok(poor.missing.includes('价差倍数'));
  assert.ok(poor.score < r.score);
  assert.ok(/缺：/.test(poor.summary), '缺项要写进摘要');
});

ok('没测算过的候选不会被硬推荐（贡献项 0 分且说明原因）', () => {
  const r = promo.scoreCandidate({ spreadMultiple: 3, pricePosition: 0.1, sampleDays: 20, daysSinceSample: 1 });
  const part = r.parts.find((p) => p.key === 'contribution');
  assert.strictEqual(part.point, 0);
  assert.ok(/去测算页/.test(part.reason));
});

// ── 阶段 ──
ok('currentEvent 能算出离下个大促几天', () => {
  const e = promo.currentEvent([{ id: 'x', name: '双11', date: '2026-11-11' }], new Date('2026-11-01T00:00:00+08:00'));
  assert.strictEqual(e.daysLeft, 10);
  const none = promo.currentEvent([{ id: 'x', name: '双11', date: '2026-11-11' }], new Date('2026-01-01T00:00:00+08:00'));
  assert.strictEqual(none, null);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n大促用例通过（${pass} 项）`);

// ── 规则校验（防手误）──
{
  const good = { id: 'g', name: '满300减50', type: 'threshold', phase: 'onsale', start: '2026-11-01T00:00:00+08:00', end: '2026-11-11T23:59:59+08:00', params: { threshold: 300, minus: 50 } };
  if (!promo.validateRule(good).ok) throw new Error('正常规则不该报错');

  const badThreshold = { ...good, params: { threshold: 100, minus: 120 } };
  const r1 = promo.validateRule(badThreshold);
  if (r1.ok || !r1.errors.some((e) => e.includes('不能大于等于'))) throw new Error('减>满 必须报错');

  const badRate = { ...good, type: 'official', params: { rate: 1.5 } };
  if (promo.validateRule(badRate).ok) throw new Error('立减率 >1 必须报错');

  const badWindow = { ...good, start: '2026-11-12T00:00:00+08:00', end: '2026-11-01T00:00:00+08:00' };
  if (promo.validateRule(badWindow).ok) throw new Error('时间窗反了必须报错');

  const badCoupon = { ...good, type: 'coupon', params: { face: 50, threshold: 30 } };
  if (promo.validateRule(badCoupon).ok) throw new Error('券面额>门槛必须报错');

  // 非法规则不参与计算，且结果里能查到被跳过
  const out = promo.applyRules(1000, [badThreshold]);
  if (out.finalPrice !== 1000) throw new Error('非法规则不该改变价格');
  if (!out.skipped || out.skipped.length !== 1) throw new Error('被跳过的规则要能查到');
  console.log('ok - 规则校验：填错不参与计算，且能查到原因');
}
