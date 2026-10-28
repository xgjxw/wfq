#!/usr/bin/env node
/**
 * 把人工复核过的 pending-review.csv 冻成机器可读样本
 *
 * 规则：
 *   - human 列优先；留空则用 pi 列（我预填的判断）
 *   - 两组都空的整行丢掉（不进样本）
 *   - 每组的第一个「1」当基准，其余行按「与基准是否同款」转换成 case
 *
 * 产物：desktop/fixtures/grouping/cases.json
 *   [{ id, keyword, head: {platform,itemId,title,price}, members: [{..., expectSame}], source: 'human'|'pi' }]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('../desktop/paths.cjs');

const DIR = path.join(PATHS.ROOT, 'desktop', 'fixtures', 'grouping');
const OUT = path.join(DIR, 'cases.json');
const JUDGE = path.join(DIR, 'judgments.json');

/** 取最新一份复核清单（CSV 被 Excel 占用时脚本会写 .new.csv） */
function pickCsv() {
  const candidates = ['review.csv', 'pending-review.new.csv', 'review.csv']
    .map((f) => path.join(DIR, f))
    .filter((f) => fs.existsSync(f))
    .sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs);
  return candidates[0] || null;
}

function readJudgments() {
  try {
    return JSON.parse(fs.readFileSync(JUDGE, 'utf8'));
  } catch (e) {
    return {};
  }
}

function parseCsv(text) {
  const rows = [];
  let cur = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = !quoted;
      continue;
    }
    if (ch === ',' && !quoted) {
      cur.push(cell);
      cell = '';
      continue;
    }
    if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      cur.push(cell);
      if (cur.some((c) => c !== '')) rows.push(cur);
      cur = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  if (cell || cur.length) {
    cur.push(cell);
    if (cur.some((c) => c !== '')) rows.push(cur);
  }
  return rows;
}

function main() {
  const CSV = pickCsv();
  if (!CSV) {
    console.error('找不到 pending-review.csv，先跑 node tools/build_grouping_review.cjs');
    process.exit(2);
  }
  const judgments = readJudgments();
  const rows = parseCsv(fs.readFileSync(CSV, 'utf8').trim());
  const header = rows.shift();
  const col = (name) => header.indexOf(name);
  const iGroup = col('group_id');
  const iKw = col('keyword');
  const iPlat = col('platform');
  const iId = col('itemId');
  const iTitle = col('title');
  const iPrice = col('price');
  const iHuman = col('human');
  const iPi = col('pi');

  const groups = new Map();
  for (const r of rows) {
    const gid = r[iGroup];
    if (!gid) continue;
    const human = String(r[iHuman] || '').trim();
    const pi = iPi >= 0 ? String(r[iPi] || '').trim() : '';
    const fromUi = judgments[`${gid}|${r[iId]}`] || '';
    const verdict = fromUi || human || pi;
    if (verdict !== '0' && verdict !== '1') continue; // 没标注的丢掉
    if (!groups.has(gid)) groups.set(gid, { id: gid, keyword: r[iKw], rows: [], source: fromUi ? 'review-ui' : human ? 'human' : 'pi' });
    const g = groups.get(gid);
    if (fromUi) g.source = 'review-ui';
    else if (human) g.source = 'human';
    g.rows.push({
      platform: r[iPlat],
      itemId: r[iId],
      title: r[iTitle],
      price: r[iPrice] === '' ? null : Number(r[iPrice]),
      same: verdict === '1',
    });
  }

  const cases = [];
  for (const g of groups.values()) {
    const head = g.rows.find((r) => r.same) || g.rows[0];
    const members = g.rows.filter((r) => r !== head);
    if (!members.length) continue;
    cases.push({
      id: g.id,
      keyword: g.keyword,
      source: g.source,
      head: { platform: head.platform, itemId: head.itemId, title: head.title, price: head.price },
      members: members.map((m) => ({ platform: m.platform, itemId: m.itemId, title: m.title, price: m.price, expectSame: m.same })),
    });
  }

  fs.writeFileSync(OUT, JSON.stringify({ generatedAt: new Date().toISOString(), cases }, null, 2), 'utf8');
  const pos = cases.reduce((n, c) => n + c.members.filter((m) => m.expectSame).length, 0);
  const neg = cases.reduce((n, c) => n + c.members.filter((m) => !m.expectSame).length, 0);
  console.log(`已写出 ${OUT}`);
  console.log(`样本组 ${cases.length} 个 · 正例 ${pos} 对 · 负例 ${neg} 对 · 来源 ${[...new Set(cases.map((c) => c.source))].join('/')}`);
  console.log(`清单：${CSV}`);
  console.log(`复核台判定 ${Object.keys(readJudgments()).length} 条（judgments.json 优先，其次 human 列，最后 pi 列）`);
}

main();
