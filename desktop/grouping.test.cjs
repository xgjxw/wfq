/** 纯 Node 自检：node grouping.test.cjs */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const g = require('./grouping.cjs');

let pass = 0;
const ok = (name, fn) => {
  fn();
  pass += 1;
  console.log('ok - ' + name);
};

// ── 规格抽取 ──
ok('容量：ml / L 统一成 ml', () => {
  assert.strictEqual(g.specProfile('保温杯 500ml 双层').capacity, 500);
  assert.strictEqual(g.specProfile('保温壶 1.2L').capacity, 1200);
  assert.strictEqual(g.specProfile('保温壶 1.2升').capacity, 1200);
});

ok('件数：*1个 vs *2个 能抽出来', () => {
  const a = g.specProfile('抽水器【新款】*1个');
  const b = g.specProfile('抽水器【新款】*2个');
  assert.strictEqual(a.counts[0].n, 1);
  assert.strictEqual(b.counts[0].n, 2);
});

ok('工作方式：电动 / 手压', () => {
  assert.strictEqual(g.specProfile('电动抽水器').mode, 'electric');
  assert.strictEqual(g.specProfile('手压式抽水器').mode, 'manual');
  assert.strictEqual(g.specProfile('抽水器').mode, null);
});

// ── 一票否决 ──
ok('规格冲突必不并组：容量', () => {
  const a = { title: '不锈钢保温杯 500ml' };
  const b = { title: '不锈钢保温杯 1L' };
  const c = g.specConflicts(a, b);
  assert.ok(c.length > 0, '容量不同必须报冲突');
  const d = g.pairDecision(a, b);
  assert.strictEqual(d.same, false);
});

ok('规格冲突必不并组：包装数量（*1个 vs *2个）', () => {
  const a = { title: '桶装水抽水器【升级款】*1个' };
  const b = { title: '桶装水抽水器【升级款】*2个' };
  assert.ok(g.specConflicts(a, b).length > 0);
  assert.strictEqual(g.pairDecision(a, b).same, false);
});

ok('规格冲突必不并组：品牌型号', () => {
  const a = { title: '骆驼户外冲锋衣 A7W217127' };
  const b = { title: '骆驼户外冲锋衣 A7W217130' };
  assert.ok(g.specConflicts(a, b).length > 0);
});

ok('工作方式冲突：电动 vs 手压', () => {
  const a = { title: '桶装水抽水器 电动自动' };
  const b = { title: '桶装水抽水器 手压式' };
  assert.ok(g.specConflicts(a, b).length > 0);
});

ok('尺码不同不算冲突（同款不同 SKU）', () => {
  const a = { title: '冲锋衣 三合一 M码' };
  const b = { title: '冲锋衣 三合一 2XL' };
  // M / 2XL 都不是数字规格，不应触发容量/件数/型号冲突
  assert.deepStrictEqual(g.specConflicts(a, b), []);
});

ok('标题一致且无冲突 → 判为同款', () => {
  const a = { title: '桌面迷你小扫把套装桌扫工具儿童簸箕组合' };
  const b = { title: '桌面迷你小扫把套装桌扫工具儿童簸箕组合' };
  const d = g.pairDecision(a, b);
  assert.strictEqual(d.same, true);
  assert.ok(d.score >= 0.95, '同标题且无冲突，原始分应接近 1');
  assert.ok(d.confidence <= 0.9, '没有主图 hash 时置信度打折');
});

// ── 分组：不做传递闭包 + 组大小上限 ──
ok('链式相似不合并成一整组（组大小上限 4）', () => {
  // 造一条链：每两条都像，但首尾不像
  const base = '桶装水抽水器电动饮水机';
  const items = [
    { platform: '1688', itemId: '1', title: base + '自动抽水泵' },
    { platform: '1688', itemId: '2', title: base + '自动抽水泵家用' },
    { platform: '1688', itemId: '3', title: base + '自动抽水泵家用静音' },
    { platform: '1688', itemId: '4', title: base + '自动抽水泵家用静音折叠' },
    { platform: '1688', itemId: '5', title: base + '自动抽水泵家用静音折叠便携' },
    { platform: '1688', itemId: '6', title: base + '自动抽水泵家用静音折叠便携款' },
  ];
  const groups = g.suggestGroups(items, { threshold: 0.5, maxGroupSize: 4 });
  for (const grp of groups) assert.ok(grp.members.length <= 4, '组大小不能超过 4');
});

ok('suggestGroups 不把规格冲突的塞进同一组', () => {
  const items = [
    { platform: 'a', itemId: '1', title: '保温杯 500ml 真空' },
    { platform: 'b', itemId: '2', title: '保温杯 500ml 真空' },
    { platform: 'c', itemId: '3', title: '保温杯 1L 真空' },
  ];
  const groups = g.suggestGroups(items);
  for (const grp of groups) {
    const titles = grp.members.map((m) => m.title);
    const has500 = titles.some((t) => t.includes('500ml'));
    const has1L = titles.some((t) => t.includes('1L'));
    assert.ok(!(has500 && has1L), '500ml 和 1L 不能同组');
  }
});

ok('空输入不炸', () => {
  assert.deepStrictEqual(g.suggestGroups([]), []);
  assert.deepStrictEqual(g.suggestGroups(null), []);
});

// ── 真实样本回归（人工/预标注）──
const fixture = path.join(__dirname, 'fixtures', 'grouping', 'cases.json');
if (fs.existsSync(fixture)) {
  const { cases } = JSON.parse(fs.readFileSync(fixture, 'utf8'));
  let posHit = 0;
  let posTotal = 0;
  let negWrong = 0;
  let negTotal = 0;
  let undecidable = 0;
  const misses = [];
  const pending = [];
  for (const c of cases) {
    for (const m of c.members) {
      const d = g.pairDecision({ ...c.head }, { ...m });
      if (m.expectSame) {
        posTotal += 1;
        if (d.same) posHit += 1;
        else misses.push(`${c.id} 漏并：${c.head.title.slice(0, 18)} / ${m.title.slice(0, 18)}（${d.score} ${d.conflicts.join('；')}）`);
      } else {
        // 缺主图 hash 且标题极像：算法不可能知道图不一样，算「不可判」而不是「误并」
        if (d.needsImageCheck) {
          undecidable += 1;
          pending.push(`${c.id} 待确认：${c.head.title.slice(0, 16)} / ${m.title.slice(0, 16)}（缺主图证据）`);
          continue;
        }
        negTotal += 1;
        if (d.same) negWrong += 1;
        if (d.same) misses.push(`${c.id} 误并：${c.head.title.slice(0, 18)} / ${m.title.slice(0, 18)}（${d.score}）`);
      }
    }
  }
  const hitRate = posTotal ? posHit / posTotal : 1;
  console.log(
    `
样本回归：正例命中 ${posHit}/${posTotal}（${(hitRate * 100).toFixed(1)}%）· 误并 ${negWrong}/${negTotal} · 待确认(缺主图证据) ${undecidable}`
  );
  if (pending.length) {
    console.log('待确认（只有看图能判，算法不冒充结论）：');
    pending.slice(0, 6).forEach((m) => console.log('  - ' + m));
  }
  if (misses.length) {
    console.log('问题对（最多列 12 条）：');
    misses.slice(0, 12).forEach((m) => console.log('  - ' + m));
  }
  // 计划 §4 迭代3 验收：命中 ≥ 80%，误并 ≤ 3
  assert.ok(hitRate >= 0.8, `正例命中率 ${(hitRate * 100).toFixed(1)}% 低于 80%`);
  assert.ok(negWrong <= 3, `误并 ${negWrong} 对，超过 3 对`);
  pass += 1;
  console.log('ok - 真实样本回归（命中 ≥80% / 误并 ≤3）');
} else {
  console.log('（跳过真实样本回归：没有 fixtures/grouping/cases.json）');
}

console.log(`\n同款分组用例通过（${pass} 项）`);

// ── 逐单位比较件数（40抽×30包 vs 40抽×10包）──
{
  const a = { title: '可心柔云柔巾 婴儿柔纸巾 3层40抽×30包 乳霜保湿' };
  const b = { title: '可心柔云柔巾 婴儿柔纸巾 3层40抽×10包 便携出行' };
  const d = g.pairDecision(a, b);
  assert.strictEqual(d.same, false, '30包 和 10包 不能判同款');
  assert.ok(d.conflicts.some((c) => c.includes('包')), '冲突理由要说清是包数不同');
  const c = { title: '可心柔 婴儿柔纸巾 3层40抽×30包 乳霜保湿' };
  assert.deepStrictEqual(g.specConflicts(a, c), [], '同规格不该报冲突');
  console.log('ok - 件数按单位比较（30包 vs 10包）');
}

// ── 跨平台优先（V3.2：核心价值是跨平台价差）──
{
  const items = [
    { platform: 'taobao', itemId: 't1', title: '餐桌折叠桌小户型经济型饭桌小桌子简易学习桌宿舍厨房出租房便携', price: 14.9 },
    { platform: 'taobao', itemId: 't2', title: '餐桌折叠桌小户型经济型饭桌小桌子简易学习桌宿舍厨房出租房便携', price: 15.9 },
    { platform: 'taobao', itemId: 't3', title: '餐桌折叠桌小户型经济型饭桌小桌子简易学习桌宿舍厨房出租房便携', price: 16.9 },
    { platform: 'jd', itemId: 'j1', title: '餐桌折叠桌小户型经济型饭桌小桌子简易学习桌宿舍厨房出租房便携', price: 39.9 },
  ];
  const groups = g.suggestGroups(items);
  const multi = groups.filter((x) => x.platformCount > 1);
  assert.ok(multi.length >= 1, '应该形成跨平台组');
  const grp = multi[0];
  assert.strictEqual(grp.platformCount, 2, '淘宝 + 京东 两个平台');
  assert.strictEqual(grp.members.filter((m) => m.platform === 'taobao').length, 1, '同平台只留 1 条代表');
  assert.strictEqual(grp.extras.length, 2, '淘宝另外 2 条进 extras（折叠，不占名额）');
  assert.ok(grp.spread > 2, '价差倍数应该被算出来');
  // 代表取最便宜那条
  assert.strictEqual(grp.members.find((m) => m.platform === 'taobao').price, 14.9);
  console.log('ok - 跨平台优先：同平台重复压成 extras，组头有 platformCount / spread');
}

{
  // 单平台各自为战时标 solo，不要伪装成"对比组"
  const items = [
    { platform: '1688', itemId: 'a1', title: '床上小桌子 折叠 书桌 学习 便携', price: 22.8 },
    { platform: 'taobao', itemId: 't1', title: '沙发边几 茶几 床头柜 收纳 北欧', price: 21.6 },
  ];
  const groups = g.suggestGroups(items);
  assert.ok(groups.every((x) => x.solo === true), '不同品类不应被并成跨平台组');
  assert.ok(groups.every((x) => x.platformCount === 1));
  console.log('ok - 不同品类不乱并（solo 标记）');
}
