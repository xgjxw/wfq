#!/usr/bin/env node
/**
 * 价格口径基线审计（只读）
 *
 * 用途：在 V2 迭代 1 改代码之前，把现有快照里的价格口径统计成基线表，
 *      改完之后用同一个脚本复测，验证「可比价 / 到手价 / 标价」是否被正确拆开。
 *
 * 只读：只读 %APPDATA%/wangfengqi-desktop/data/searches/*.json，不写任何用户数据。
 * 用法：
 *   node tools/price_baseline_audit.cjs
 *   node tools/price_baseline_audit.cjs --json output/price-baseline.json
 */
'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');

const PATHS = require('../desktop/paths.cjs');

// 计划 2.3 的条件词表（带条件的价 = 到手价，不进价带）
const CONDITION_WORDS = [
  '新人', '新客', '首单', '限时', '券后', '到手', '满减', '会员',
  '补贴', '秒杀', '预售', '定金', '立减', '拼团', '砍价', '特价',
];

const SEARCH_DIR = path.join(PATHS.DATA, 'searches');

function hasNumber(text) {
  return /[0-9]/.test(String(text || ''));
}

function hitConditions(priceText, signal, listText) {
  const blob = [priceText, signal, listText].filter(Boolean).join(' ');
  return CONDITION_WORDS.filter((w) => blob.includes(w));
}

function main() {
  const jsonOut = (() => {
    const i = process.argv.indexOf('--json');
    return i > -1 ? process.argv[i + 1] : null;
  })();

  if (!fs.existsSync(SEARCH_DIR)) {
    console.error(`找不到快照目录：${SEARCH_DIR}`);
    process.exit(2);
  }

  const files = fs.readdirSync(SEARCH_DIR).filter((f) => f.endsWith('.json') && f !== 'index.json');
  const per = new Map();
  const keywords = new Map();
  const itemSeen = new Map(); // platform:itemId -> Set(日期)
  const days = new Set();
  let totalItems = 0;

  const bump = (platform) => {
    if (!per.has(platform)) {
      per.set(platform, { n: 0, plain: 0, conditional: 0, noNumber: 0, hasListPrice: 0, cond: 0 });
    }
    return per.get(platform);
  };

  for (const f of files) {
    let snap;
    try {
      snap = JSON.parse(fs.readFileSync(path.join(SEARCH_DIR, f), 'utf8'));
    } catch (e) {
      continue;
    }
    const kw = String(snap.keyword || '').trim();
    if (kw) keywords.set(kw, (keywords.get(kw) || 0) + 1);
    const day = String(snap.observedAt || '').slice(0, 10);
    if (day) days.add(day);

    for (const r of snap.results || []) {
      const platform = r.platform || 'unknown';
      const o = bump(platform);
      for (const it of r.items || []) {
        totalItems += 1;
        o.n += 1;

        const priceText = it.price_text != null ? it.price_text : it.priceRaw;
        const signal = Array.isArray(it.signals) ? it.signals.join(' ') : it.price_signal;
        const listText = it.list_price_text || it.listPriceRaw;
        const conds = hitConditions(priceText, signal, listText);

        if (listText) o.hasListPrice += 1;
        if (conds.length) o.cond += 1;

        if (!hasNumber(priceText)) {
          o.noNumber += 1;
        } else if (conds.length) {
          o.conditional += 1;
        } else {
          o.plain += 1;
        }

        const key = `${platform}:${it.id || it.itemId || '?'}`;
        if (!itemSeen.has(key)) itemSeen.set(key, new Set());
        if (day) itemSeen.get(key).add(day);
      }
    }
  }

  const pct = (a, b) => (b ? ((100 * a) / b).toFixed(1) + '%' : '—');
  const rows = [...per.entries()].sort((a, b) => b[1].n - a[1].n);

  const total = rows.reduce(
    (acc, [, o]) => {
      acc.n += o.n; acc.plain += o.plain; acc.conditional += o.conditional;
      acc.noNumber += o.noNumber; acc.hasListPrice += o.hasListPrice; acc.cond += o.cond;
      return acc;
    },
    { n: 0, plain: 0, conditional: 0, noNumber: 0, hasListPrice: 0, cond: 0 }
  );

  console.log('价格口径基线审计（只读）');
  console.log('快照目录：' + SEARCH_DIR);
  console.log(`快照 ${files.length} 份 · 商品 ${totalItems} 条 · 关键词 ${keywords.size} 个 · 覆盖 ${days.size} 天\n`);

  const head = ['平台', '条数', '可比价', '条件价', '无数字价', '带标价'];
  const table = rows.map(([p, o]) => [
    p, String(o.n), pct(o.plain, o.n), pct(o.conditional, o.n), pct(o.noNumber, o.n), pct(o.hasListPrice, o.n),
  ]);
  table.push(['合计', String(total.n), pct(total.plain, total.n), pct(total.conditional, total.n), pct(total.noNumber, total.n), pct(total.hasListPrice, total.n)]);

  const widths = head.map((h, i) => Math.max(h.length * 2, ...table.map((r) => String(r[i]).length)));
  const fmt = (r) => r.map((c, i) => String(c).padEnd(widths[i])).join('  ');
  console.log(fmt(head));
  console.log(widths.map((w) => '-'.repeat(w)).join('  '));
  table.forEach((r) => console.log(fmt(r)));

  // 历史深度：迭代 2/3 的曲线的可用性
  const dayCounts = [...itemSeen.values()].map((s) => s.size);
  const withData = dayCounts.filter((d) => d > 0).length;
  const ge7 = dayCounts.filter((d) => d >= 7).length;
  console.log(`\n历史深度：有采样的商品 ${withData} 个，其中 ≥7 个不同日期有数据 ${ge7} 个（${pct(ge7, withData)}）`);
  console.log(`日期范围：${[...days].sort()[0] || '—'} ~ ${[...days].sort().slice(-1)[0] || '—'}`);

  const kwTop = [...keywords.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  console.log('高频关键词：' + kwTop.map(([k, c]) => `${k}(${c})`).join(' · '));

  if (jsonOut) {
    const out = path.isAbsolute(jsonOut) ? jsonOut : path.join(PATHS.ROOT, jsonOut);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(
      out,
      JSON.stringify(
        {
          generatedAt: new Date().toISOString(),
          searchDir: SEARCH_DIR,
          snapshots: files.length,
          items: totalItems,
          keywords: keywords.size,
          days: [...days].sort(),
          total,
          perPlatform: Object.fromEntries(rows),
          historyDepth: { items: withData, atLeast7Days: ge7 },
        },
        null,
        2
      ),
      'utf8'
    );
    console.log('\n已写出：' + out);
  }
}

main();
