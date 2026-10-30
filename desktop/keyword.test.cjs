/** 纯 Node 自检：node keyword.test.cjs */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const k = require('./keyword.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

// ── 品类词：位置优先（这轮修的真 bug） ──
ok('收纳：标题里最早出现的是边几，就不能选置物架', () => {
  const t = '小桌子沙发边几客厅置物架简易茶几小户型出租房用卧室收纳床头桌';
  assert.strictEqual(k.pickNoun(t, '收纳').noun, '边几');
});

ok('收纳：茶几在前的样本选茶几，不选置物架', () => {
  const t = '中古风可折叠小茶几客厅沙发边几卧室落地式楠竹小户型床头置物架 简约折叠边几';
  assert.strictEqual(k.pickNoun(t, '收纳').noun, '茶几');
  const t2 = '卓博茶几/边桌白色沙发边桌客厅角落架扫地机器人打印机置物架';
  assert.strictEqual(k.pickNoun(t2, '收纳').noun, '茶几');
});

ok('儿童玩具：七巧板在句首就选七巧板，不选拼图', () => {
  const t = '七巧板磁力拼图儿童益智玩具3到6岁小学生专用幼儿园玩具磁吸磁性';
  assert.strictEqual(k.pickNoun(t, '儿童玩具').noun, '七巧板');
});

ok('同位置取更长的词：抱枕被 胜过 抱枕', () => {
  const t = '胜都卡通抱枕被子两用四季靠垫午休办公室车载女生空调毯靠枕被';
  assert.strictEqual(k.pickNoun(t, '家居软饰').noun, '抱枕被');
});

ok('新补的品类词能抽出来（旧词表这里是 null）', () => {
  assert.strictEqual(k.pickNoun('汽车腰靠头枕套装记忆棉靠垫靠背久坐汽车腰托护腰车载靠垫', '家居软饰').noun, '腰靠');
  assert.strictEqual(k.pickNoun('乐瓜睡觉抱枕夏季女生夹腿凉感抱枕长条靠枕床上靠垫', '家居软饰').noun, '抱枕');
});

ok('给类目就只用该类目词表', () => {
  // 「抱枕」不在 杯壶 词表里
  assert.strictEqual(k.pickNoun('保温杯带抱枕赠品', '杯壶').noun, '保温杯');
});

// ── 规格词 ──
ok('容量：ml 与 L 归一，主规格优先容量', () => {
  assert.strictEqual(k.specOf('保温杯 500ml 双层').primary, '500ml');
  assert.strictEqual(k.specOf('保温壶 1.2L 大容量').primary, '1.2L');
  assert.strictEqual(k.specOf('保温壶 1.2升').primaryKind, '容量');
});

ok('件数：磁力棒 36 件、72 根', () => {
  assert.strictEqual(k.specOf('布鲁奇强磁力棒36件套送收纳盒').primary, '36件套');
  assert.strictEqual(k.specOf('布鲁奇强磁力棒72根送收纳盒').primary, '72根');
});

ok('容量优先于件数（同一个标题都有时）', () => {
  const s = k.specOf('保温杯 500ml 2个装');
  assert.strictEqual(s.primary, '500ml');
  assert.ok(s.specs.some((x) => x.kind === '件数'));
});

// ── 查询词 ──
ok('queryOf 拼成「品牌 + 品类词 + 主规格」', () => {
  assert.strictEqual(k.queryOf('licheers儿童保温杯320ml', '杯壶').query, 'licheers 保温杯 320ml');
  assert.strictEqual(k.queryOf('布鲁奇强磁力棒36件套送收纳盒', '儿童玩具').query, '布鲁奇 磁力棒 36件套');
});

ok('brandOf：IP 款能抽出品牌词（热门榜上全是这类）', () => {
  assert.strictEqual(k.brandOf('卡皮巴拉毛绒玩具公仔儿童生日礼物'), '卡皮巴拉');
  assert.strictEqual(k.brandOf('爱尚熊正版小奶龙玩偶公仔'), '爱尚熊');
  assert.strictEqual(k.brandOf('网红小鲨bee搞怪创意毛绒公仔'), 'bee');
  assert.strictEqual(k.brandOf('316不锈钢保温杯500ml'), null);
});

ok('queriesOf：品牌查询排第一，泛查询排第二（品牌搜空能退一步）', () => {
  const q = k.queriesOf('卡皮巴拉毛绒玩具公仔儿童生日礼物', '', 3);
  assert.strictEqual(q.queries[0], '卡皮巴拉 公仔');
  assert.strictEqual(q.queries[1], '公仔');
});

ok('赠品词不当备选：「送收纳盒」里的收纳盒要被排掉', () => {
  const q = k.queriesOf('布鲁奇强磁力棒36件套送收纳盒', '儿童玩具', 3);
  assert.ok(!q.queries.slice(1).some((x) => x.includes('收纳盒')), JSON.stringify(q.queries));
});

ok('queryOf 无词典命中时走 fallback，不留空', () => {
  const r = k.queryOf('某某某 神秘商品');
  assert.strictEqual(r.source, 'fallback');
  assert.ok(r.query.length >= 2);
});

ok('queriesOf 给多查询召回（路线三）', () => {
  const r = k.queriesOf('小桌子沙发边几客厅置物架简易茶几', '收纳', 3);
  assert.strictEqual(r.queries[0], '边几');
  assert.ok(r.queries.length >= 2, '至少给一条备选');
  assert.ok(r.queries.every((q) => q && !q.includes('  ')));
});

// ── 热词提取 ──
ok('热词：词典命中的排在未命中前面，按覆盖标题数排', () => {
  const items = [
    { title: '毛绒公仔抱枕', category: '收纳' },
    { title: '卡通抱枕靠垫', category: '收纳' },
    { title: '毛绒公仔玩偶', category: '收纳' },
    { title: '神秘小夜灯', category: '收纳' },
    { title: '另一个小夜灯', category: '收纳' },
  ];
  const terms = k.extractHotTerms(items, { minDocFreq: 2 });
  assert.ok(terms.length > 0);
  assert.strictEqual(terms[0].kind, 'dict');
  assert.ok(terms.some((t) => t.term === '小夜灯'), '词表外的品类要靠后缀抓出来');
});

ok('热词：minDocFreq 过滤掉只出现一次的词', () => {
  const items = [{ title: '只出现一次的落地灯' }, { title: '完全不同的东西' }];
  const terms = k.extractHotTerms(items, { minDocFreq: 2 });
  assert.strictEqual(terms.length, 0);
});

ok('热词：已知品类词不被后缀片段重复计一遍', () => {
  const items = [
    { title: '保温杯大容量' },
    { title: '保温杯带盖' },
  ];
  const terms = k.extractHotTerms(items, { minDocFreq: 2 });
  assert.ok(terms.some((t) => t.term === '保温杯'));
  assert.ok(!terms.some((t) => t.term === '温杯'), '「温杯」是「保温杯」的片段，不该单独上榜');
});

ok('热词：粘连碎片被剪掉（枕靠枕 / 座椅靠枕 含更常见的 靠枕）', () => {
  const items = [
    { title: '枕靠枕 客厅沙发抱枕靠垫' },
    { title: '靠枕 床头' },
    { title: '靠枕 沙发' },
    { title: '枕靠枕 奶油风' },
    { title: '靠枕 宿舍' },
    { title: '座椅靠枕 办公室' },
  ];
  const terms = k.extractHotTerms(items, { minDocFreq: 1 }).map((t) => t.term);
  assert.ok(terms.includes('靠枕'), terms.join(','));
  assert.ok(!terms.includes('枕靠枕'), '粘连碎片该被剪掉');
  assert.ok(!terms.includes('座椅靠枕'), '含更高频词的碎片该被剪掉');
});

ok('属性标签：场景/材质单独统计', () => {
  const items = [{ title: '车载靠垫' }, { title: '车载头枕' }, { title: '办公室靠垫' }];
  const attrs = k.extractAttributes(items);
  assert.strictEqual(attrs[0].term, '车载');
  assert.strictEqual(attrs[0].docFreq, 2);
});

// ── 噪声 ──
ok('stripNoise 去掉促销词和标点', () => {
  assert.strictEqual(k.stripNoise('【爆款】包邮 北欧 简约 置物架！'), '置物架');
});

// ── 用真实样本表回归：收纳不再选错词 ──
ok('真实样本回归：5 个收纳样本不再全部选成置物架', () => {
  const csv = fs.readFileSync(path.join(__dirname, 'fixtures', 'sourcing', 'samples.csv'), 'utf8');
  const lines = csv.split(/\r?\n/).filter((l) => l.trim()).slice(1);
  const picked = [];
  for (const line of lines) {
    const m = line.match(/^(S\d+),([^,]+),([^,]+),"(.*)",([^,]+),(.+)$/);
    if (!m) continue;
    const [, id, , , title, , category] = m;
    if (category !== '收纳') continue;
    picked.push({ id, noun: k.pickNoun(title, category).noun });
  }
  assert.strictEqual(picked.length, 5);
  assert.ok(picked.every((p) => p.noun === '边几' || p.noun === '茶几'), JSON.stringify(picked));
});

console.log(`\n${pass} 项通过`);
