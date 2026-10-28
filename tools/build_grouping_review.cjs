#!/usr/bin/env no\de
/**
 * 生成「同款分组」人工标注清单（迭代 3 的测试夹具，不是产品功能）
 *
 * 做两件事：
 *   1. 从真实快照里挑商品，用「主图 hash 相似 + 标题二字组重合」做预分组
 *   2. 输出一份待复核清单（CSV + Markdown），人只需要改「人工判定」那一列
 *
 * 用法：
 *   node tools/build_grouping_review.cjs                      # 用默认阈值
 *   node tools/build_grouping_review.cjs --threshold 0.5       # 放宽，候选更多
 *   node tools/build_grouping_review.cjs --limit-groups 40
 *
 * 产物：
 *   desktop/fixtures/grouping/review.csv            ← 复核台读写这一份
 *   desktop/fixtures/grouping/pending-review.md     ← 阅读用，按组排版
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('../desktop/paths.cjs');
const schema = require('../desktop/snapshot_schema.cjs');
const imageHash = require('../desktop/image_hash.cjs');

const OUT_DIR = path.join(PATHS.ROOT, 'desktop', 'fixtures', 'grouping');
const SEARCH_DIR = path.join(PATHS.DATA, 'searches');

function arg(name, fallback) {
  const i = process.argv.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = process.argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

/** 中文按二字组切，英文数字按词切；用于标题重合度 */
function titleTokens(title) {
  const s = String(title || '').toLowerCase().replace(/[\s\-_/|,，。·（）()【】\[\]「」]+/g, '');
  const set = new Set();
  for (let i = 0; i < s.length - 1; i += 1) set.add(s.slice(i, i + 2));
  const words = String(title || '').toLowerCase().match(/[a-z0-9]{2,}/g) || [];
  words.forEach((w) => set.add(w));
  return set;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  return inter / (a.size + b.size - inter);
}

/** 综合相似度：有图 hash 就用 hash（更可靠），否则退回标题 */
function similarityOf(a, b) {
  let img = 0;
  if (a.imageHash && b.imageHash) img = imageHash.similarity(a.imageHash, b.imageHash);
  const title = jaccard(titleTokens(a.title), titleTokens(b.title));
  if (a.imageHash && b.imageHash) return { score: img * 0.75 + title * 0.25, img, title };
  return { score: title * 0.95, img: 0, title };
}

/** 规格片段：500ml / 1.2L / 100抽 / 2件 / 30cm… —— 冲突就一定不是同款 */
function specTokens(title) {
  const m = String(title || '').toLowerCase().match(/\d+(?:\.\d+)?\s*(ml|l|g|kg|cm|mm|抽|卷|片|包|件|只|个|瓶|支|双|条|张|盒|袋|斤|克|寸|米)/g) || [];
  return new Set(m.map((x) => x.replace(/\s+/g, '')));
}

function loadItems() {
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(SEARCH_DIR).filter((f) => f.endsWith('.json') && f !== 'index.json');
  } catch (e) {
    console.error('找不到快照目录：' + SEARCH_DIR);
    process.exit(2);
  }
  const seen = new Set();
  for (const f of files.sort()) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(SEARCH_DIR, f), 'utf8'));
    } catch (e) {
      continue;
    }
    const snap = schema.normalizeSnapshot(payload);
    const keyword = String(snap.keyword || '').trim();
    if (!keyword) continue;
    for (const row of snap.results || []) {
      for (const it of row.items || []) {
        if (!it || !it.itemId || !it.title) continue;
        const key = `${row.platform}:${it.itemId}`;
        if (seen.has(key)) continue; // 同一商品只留第一次（快照按文件名排序 ≈ 时间序）
        seen.add(key);
        out.push({
          platform: row.platform,
          itemId: String(it.itemId),
          keyword,
          title: String(it.title),
          price: typeof it.comparablePrice === 'number' ? it.comparablePrice : null,
          priceRaw: it.priceRaw || null,
          imageHash: it.imageHash || null,
          image: it.image || null,
          url: it.url || null,
          seenAt: snap.observedAt || null,
        });
      }
    }
  }
  return out;
}

/** 贪心聚类：按相似度从高到低合并，一组的头是相似度最高的那对里的第一个 */
function cluster(items, threshold, maxSize = 4) {
  const parent = items.map((_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => {
    const ra = find(a), rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };
  const edges = [];
  for (let i = 0; i < items.length; i += 1) {
    for (let j = i + 1; j < items.length; j += 1) {
      const sim = similarityOf(items[i], items[j]);
      if (sim.score >= threshold) edges.push({ i, j, ...sim });
    }
  }
  edges.sort((a, b) => b.score - a.score);
  const size = items.map(() => 1);
  const rootSize = (i) => size[find(i)];
  for (const e of edges) {
    const ra = find(e.i), rb = find(e.j);
    if (ra === rb) continue;
    // 关键：只允许并入，不允许链式膨胀（A~B、B~C 不该把三件都算一组）
    if (rootSize(e.i) + rootSize(e.j) > maxSize) continue;
    union(e.i, e.j);
    const nr = find(e.i);
    size[nr] = size[ra] + size[rb];
  }

  const groups = new Map();
  items.forEach((it, i) => {
    const r = find(i);
    if (!groups.has(r)) groups.set(r, []);
    groups.get(r).push({ ...it, index: i });
  });
  return { groups: [...groups.values()], edges };
}

/** Windows 上文件被 Excel 打开时会 EBUSY：重试几次，还不行就换个名字写 */
function writeSafe(file, content) {
  const fsx = require('fs');
  for (let i = 0; i < 3; i += 1) {
    try {
      fsx.writeFileSync(file, content, 'utf8');
      return file;
    } catch (err) {
      if (err.code !== 'EBUSY' && err.code !== 'EPERM') throw err;
      const until = Date.now() + 300;
      while (Date.now() < until) {
        /* 短暂等待，给 Excel 松手的时间 */
      }
    }
  }
  const alt = file.replace(/\.csv$/, '.new.csv');
  fsx.writeFileSync(alt, content, 'utf8');
  console.warn('⚠ ' + file + ' 正在被其它程序占用，已写到 ' + alt);
  return alt;
}

function main() {
  const threshold = Number(arg('threshold', 0.55));
  const limitGroups = Number(arg('limit-groups', 36));
  const items = loadItems();
  console.log(`读到 ${items.length} 个商品（去重后），覆盖 ${new Set(items.map((i) => i.keyword)).size} 个关键词`);

  // 按关键词分别聚类：不同关键词的商品不太可能同款，混着聚会放大噪声
  const byKeyword = new Map();
  for (const it of items) {
    if (!byKeyword.has(it.keyword)) byKeyword.set(it.keyword, []);
    byKeyword.get(it.keyword).push(it);
  }

  const picked = [];
  for (const [keyword, list] of byKeyword) {
    // 单个关键词里商品太多时按价格取前 80 个，避免 O(n²) 爆掉
    const capped = list.slice(0, 80);
    const { groups } = cluster(capped, threshold);
    for (const g of groups) {
      if (g.length < 2) continue;
      const scored = g.map((it, idx) => ({ ...it, simToHead: idx === 0 ? 1 : similarityOf(g[0], it).score }));
      const avg = scored.reduce((n, s) => n + s.simToHead, 0) / scored.length;
      const platforms = [...new Set(scored.map((m) => m.platform))];
      picked.push({ keyword, members: scored, avg, platforms, cross: platforms.length });
    }
  }

  // 跨平台的组才有价值（同平台两条一样的标题，顺手就能对上，测不出东西）
  // 硬负例：标题很像但规格不同（500ml vs 1L）——用来压「误并」，人工判定预先填 0
  const negativePairs = [];
  for (const [keyword, list] of byKeyword) {
    for (let i = 0; i < list.length && negativePairs.length < 30; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i], b = list[j];
        if (a.platform === b.platform && a.itemId === b.itemId) continue;
        const sim = similarityOf(a, b);
        if (sim.score < 0.5) continue;
        const sa = specTokens(a.title), sb = specTokens(b.title);
        if (!sa.size || !sb.size) continue;
        const overlap = [...sa].some((x) => sb.has(x));
        if (overlap) continue; // 规格一致就不算负例
        negativePairs.push({ keyword, a, b, score: sim.score, sa: [...sa].slice(0, 2), sb: [...sb].slice(0, 2) });
      }
    }
  }
  negativePairs.sort((x, y) => y.score - x.score);
  const negatives = negativePairs.slice(0, 6);

  picked.sort((a, b) => b.cross - a.cross || b.avg - a.avg || b.members.length - a.members.length);
  const crossGroupCount = picked.filter((g) => g.cross >= 2).length;
  const finalGroups = [];
  let sameOnly = 0;
  for (const g of picked) {
    if (finalGroups.length >= limitGroups) break;
    if (g.cross < 2) {
      if (sameOnly >= 6) continue; // 同平台组最多留 6 组做对照
      sameOnly += 1;
    }
    finalGroups.push(g);
  }
  negatives.forEach((n) => {
    finalGroups.push({
      keyword: n.keyword,
      avg: n.score,
      cross: n.a.platform === n.b.platform ? 1 : 2,
      negative: true,
      members: [
        { ...n.a, simToHead: 1 },
        { ...n.b, simToHead: n.score },
      ],
    });
  });
  console.log(`跨平台候选组 ${crossGroupCount} 个（优先选用），同平台对照 ${sameOnly} 个，硬负例 ${negatives.length} 组`);

  fs.mkdirSync(OUT_DIR, { recursive: true });

  // CSV（人改 human 列：1=同款，0=不同款）
  const csv = ['group_id,keyword,platform,itemId,title,price,image,url,sim_to_head,length,human'];
  finalGroups.forEach((g, gi) => {
    const gid = `G${String(gi + 1).padStart(2, '0')}`;
    g.members.forEach((m) => {
      const t = `"${String(m.title).replace(/"/g, '""')}"`;
      const esc = (v) => (/[",]/.test(String(v || '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v || ''));
      csv.push(
        [
          gid,
          g.keyword,
          m.platform,
          m.itemId,
          t,
          m.price == null ? '' : m.price,
          esc(m.image || ''),
          esc(m.url || ''),
          m.simToHead.toFixed(3),
          g.members.length,
          g.negative ? '0' : '',
        ].join(',')
      );
    });
  });
  const csvPath = writeSafe(path.join(OUT_DIR, 'review.csv'), csv.join(String.fromCharCode(10)) + String.fromCharCode(10));

  // Markdown（阅读用）
  const md = [];
  md.push('# 同款分组 · 待复核清单', '');
  md.push(`生成时间：${new Date().toLocaleString()}　阈值：${threshold}　组数：${finalGroups.length}`, '');
  md.push('规则：**同一行组里，是否都属于「同一个东西」**（规格冲突要算不同款，例如 500ml vs 1L）。');
  md.push('只改 `pending-review.csv` 的 `human` 列：整组都对 → 全填 `1`；某个商品是不同款 → 它填 `0`，其余 `1`。', '');
  finalGroups.forEach((g, gi) => {
    const tag = g.negative ? '【硬负例 · 预先标为不同款：规格冲突】' : g.cross >= 2 ? `跨 ${g.cross} 平台` : '同平台';
    md.push(`## G${String(gi + 1).padStart(2, '0')} · ${g.keyword} · ${tag} · ${g.members.length} 个 · 平均相似度 ${g.avg.toFixed(2)}`);
    for (const m of g.members) {
      md.push(
        `- [${m.platform}] [${m.title}](${m.url || '#'})　${m.price == null ? '价格未知' : '¥' + m.price}　相似 ${m.simToHead.toFixed(2)}　\`${m.itemId}\``
      );
    }
    md.push('');
  });
  writeSafe(path.join(OUT_DIR, 'pending-review.md'), md.join(String.fromCharCode(10)));

  console.log(`已写出：`);
  console.log('  ' + csvPath);
  console.log('  ' + path.join(OUT_DIR, 'pending-review.md'));
  console.log(`组数 ${finalGroups.length}，商品 ${finalGroups.reduce((n, g) => n + g.members.length, 0)} 个`);
}

main();
