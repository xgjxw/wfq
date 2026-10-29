'use strict';

/**
 * 找货实验 · 报告与决策（docs/37 §4「指标与决策」）
 *
 * 输入：
 *   data/sourcing/arm-keyword.json   ① 关键词（现状）
 *   data/sourcing/arm-image.json     ② 网页图搜（wfq capture-image-search 落的文件）
 *   data/sourcing/arm-rerank.json    ③ 本地模型重排（tools/sourcing_rerank.cjs）
 *   data/sourcing/labels.json        标准答案（标注台点的「真货源」）
 *
 * 输出：markdown 表格 + 按计划阈值给出的路线建议
 *
 * 阈值（计划原话）：
 *   ② 命中率@5 比 ① 高 20 个百分点以上        → 路线一：做「以图找货源」
 *   ③ 让首个命中排名平均提前 3 位以上        → 路线二：本地模型进入分组判定
 *   两条都不满足                              → 路线三：多关键词召回
 *
 * 用法：
 *   node tools/sourcing_report.cjs            # 打印
 *   node tools/sourcing_report.cjs --md out.md
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DATA_DIR = process.env.WFQ_DATA_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'wangfengqi-desktop', 'data');
const DIR = path.join(DATA_DIR, 'sourcing');

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return fallback;
}

function readJson(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
  } catch {
    return null;
  }
}

/** 把三种 arm 文件统一成 { sampleId: [ {itemId, rank, title, price} ] } */
function loadArms() {
  const arms = [];
  const kw = readJson('arm-keyword.json');
  if (kw && kw.samples) {
    const items = {};
    for (const [id, s] of Object.entries(kw.samples)) items[id] = (s.items || []).map((it, i) => ({ ...it, rank: it.rank || i + 1 }));
    arms.push({ key: 'keyword', name: '① 关键词（现状）', requestsPerSample: 1, mode: 'script', items });
  }

  const img = readJson('arm-image.json');
  if (img && img.samples) {
    const items = {};
    for (const [id, s] of Object.entries(img.samples)) items[id] = (s.items || []).map((it, i) => ({ ...it, rank: i + 1 }));
    arms.push({ key: 'image', name: '② 网页图搜', requestsPerSample: 1, mode: 'manual-upload', items });
  } else {
    // capture 是逐样本一个文件：S01-image-search.json
    const items = {};
    let found = 0;
    try {
      for (const f of fs.readdirSync(DIR)) {
        const m = /^(S\d+)-image-search\.json$/.exec(f);
        if (!m) continue;
        const payload = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
        items[m[1]] = (payload.items || []).map((it, i) => ({
          itemId: String(it.id || it.itemId || ''),
          title: it.title || '',
          price: null,
          rank: i + 1,
        }));
        found += 1;
      }
    } catch {
      /* 没有就是没有 */
    }
    if (found) arms.push({ key: 'image', name: `② 网页图搜（${found} 个样本）`, requestsPerSample: 1, mode: 'manual-upload', items });
  }

  const rr = readJson('arm-rerank.json');
  if (rr && rr.samples) {
    const items = {};
    for (const [id, s] of Object.entries(rr.samples)) items[id] = (s.items || []).map((it, i) => ({ ...it, rank: it.rerankRank || i + 1 }));
    arms.push({ key: 'rerank', name: '③ 本地模型重排', requestsPerSample: 0, mode: 'offline', items });
  }
  return arms;
}

function metricsFor(arm, labels) {
  let labelled = 0;
  let hit5 = 0;
  let firstSum = 0;
  let firstCount = 0;
  const missing = [];
  for (const [id, truthIds] of Object.entries(labels)) {
    const truth = (truthIds || []).map(String);
    if (!truth.length) continue;
    const list = arm.items[id];
    if (!list || !list.length) {
      missing.push(id);
      continue;
    }
    labelled += 1;
    const idx = list.findIndex((it) => truth.includes(String(it.itemId)));
    const rank = idx === -1 ? 16 : idx + 1; // 没找到记 16（计划口径）
    if (rank <= 5) hit5 += 1;
    firstSum += rank;
    firstCount += 1;
  }
  return {
    labelled,
    missing,
    hitRate5: labelled ? Number(((hit5 / labelled) * 100).toFixed(1)) : null,
    avgFirstRank: firstCount ? Number((firstSum / firstCount).toFixed(2)) : null,
  };
}

function main() {
  const labels = readJson('labels.json') || {};
  const arms = loadArms();
  const labelledSamples = Object.values(labels).filter((v) => (v || []).length).length;

  if (!arms.length) {
    console.log('还没有任何一组的实验数据。先跑 tools/sourcing_experiment.cjs --arm keyword');
    process.exit(1);
  }

  const rows = arms.map((a) => ({ arm: a, ...metricsFor(a, labels) }));
  const lines = [];
  lines.push('# 找货实验报告（自动生成）');
  lines.push('');
  lines.push(`- 生成时间：${new Date().toLocaleString('zh-CN', { hour12: false })}`);
  lines.push(`- 已标标准答案的样本：**${labelledSamples} / 20**`);
  if (labelledSamples < 10) lines.push('- ⚠️ 样本还不到 10 个，结论只能当方向参考，别当定论');
  lines.push('');
  lines.push('| 组 | 有数据的样本 | 命中率@5 | 首个命中排名均值 | 单样本请求 | 谁来做 |');
  lines.push('|---|---|---|---|---|---|');
  for (const r of rows) {
    lines.push(
      `| ${r.arm.name} | ${r.labelled}${r.missing.length ? `（缺 ${r.missing.length}）` : ''} | ${
        r.hitRate5 == null ? '—' : r.hitRate5 + '%'
      } | ${r.avgFirstRank == null ? '—' : r.avgFirstRank} | ${r.arm.requestsPerSample} | ${r.arm.mode} |`
    );
  }
  lines.push('');

  // 决策
  const get = (k) => rows.find((r) => r.arm.key === k);
  const kw = get('keyword');
  const img = get('image');
  const rr = get('rerank');
  const decisions = [];
  if (kw && img && kw.hitRate5 != null && img.hitRate5 != null) {
    const delta = Number((img.hitRate5 - kw.hitRate5).toFixed(1));
    decisions.push(`② 比 ① 命中率@5 ${delta >= 0 ? '+' : ''}${delta} 个百分点 → ${delta >= 20 ? '**达到路线一门槛（≥20pp）**' : '未达到路线一门槛（需 ≥20pp）'}`);
  } else {
    decisions.push('② 还没有可比数据（图搜样本没抓全，或还没标答案）');
  }
  if (kw && rr && kw.avgFirstRank != null && rr.avgFirstRank != null) {
    const gain = Number((kw.avgFirstRank - rr.avgFirstRank).toFixed(2));
    decisions.push(`③ 首个命中平均提前 ${gain >= 0 ? gain : `-${Math.abs(gain)}`} 位 → ${gain >= 3 ? '**达到路线二门槛（≥3 位）**' : '未达到路线二门槛（需 ≥3 位）'}`);
  } else {
    decisions.push('③ 还没有重排数据（未安装 CLIP 或未跑 tools/sourcing_rerank.cjs）');
  }

  lines.push('## 判断');
  for (const d of decisions) lines.push(`- ${d}`);
  const routeOne = /达到路线一门槛/.test(decisions[0] || '');
  const routeTwo = /达到路线二门槛/.test(decisions[1] || '');
  lines.push('');
  if (labelledSamples < 10) {
    lines.push('**建议**：数据不足，先补齐样本与标注（至少 10 个样本、② 和 ① 都有数据）再判断路线');
  } else if (routeOne || routeTwo) {
    lines.push(`**建议**：${[routeOne ? '路线一（以图找货源）' : '', routeTwo ? '路线二（本地模型进分组）' : ''].filter(Boolean).join(' + ')}`);
  } else {
    lines.push('**建议**：路线三（多关键词召回）—— 两条增强都没过门槛，先把「同一个零售标题拆 2–3 个关键词搜 1688」做出来');
  }

  const text = lines.join('\n');
  console.log(text);

  const md = arg('md', null);
  if (md) {
    fs.writeFileSync(String(md), text + '\n', 'utf8');
    console.log(`\n已写入：${md}`);
  }
}

main();
