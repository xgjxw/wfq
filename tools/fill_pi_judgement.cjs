#!/usr/bin/env node
/**
 * 把我（pi）的判定写进待复核清单的 `pi` 列
 *
 * 目的是让人的工作量减半：人只需要看「我判 0 的行」和「我判 1 但你觉得不对的行」。
 * 人的最终判定写在 `human` 列；`freeze_grouping_fixture.cjs` 优先用 human，其次 pi。
 *
 * 判定口径（写在 README 里）：
 *   - 整组确实是同一个东西 → 1
 *   - 组里第 idx 个是不同款 → 该行 0，其余 1
 *   - 一个组只认「一个基准」：如果整组是误并（多品牌/手压 vs 电动），只保留基准 1，其余 0
 *   - 尺码（S/M/L/2XL）不同算同款；容量 / 件数 / 包装数量不同算不同款
 *
 * 用法：node tools/fill_pi_judgement.cjs
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('../desktop/paths.cjs');

const FILE = path.join(PATHS.ROOT, 'desktop', 'fixtures', 'grouping', 'pending-review.csv');

/** 组号 → 判为 0 的成员下标（0 基），以及补充说明 */
const VERDICTS = {
  G01: { zero: [2], note: '第 3 条是「扫把 + 拖把」套装，和迷你桌扫不是同一件' },
  G02: { zero: [3], note: '第 4 条是电动折叠款，其余是手压式' },
  G03: { zero: [1, 3], note: '标了「魔术扫把」，是刮水硅胶款，不是桌扫' },
  G04: { zero: [], note: '标题完全一致' },
  G05: { zero: [], note: '电动抽水器同款，价格差 3 倍正是要比的' },
  G06: { zero: [], note: '骆驼 A7W217127 同型号（J 后缀为渠道型号）' },
  G07: { zero: [], note: '磁力拼图同款' },
  G08: { zero: [1, 2], note: '乐乐鱼 53 块 vs Hape E9858，品牌型号都不同' },
  G09: { zero: [], note: 'Hape E9861 同型号' },
  G10: { zero: [], note: '同类电动抽水器，标题高度重合（无品牌可核，保守算同款）' },
  G11: { zero: [], note: '桌扫套装同款' },
  G12: { zero: [], note: '同款不同尺码，尺码不算规格冲突' },
  G13: { zero: [], note: '洁比世同品牌同品' },
  G14: { zero: [1, 2, 3], note: '四个不同品牌（小浪/志高/京严/首力手压），整组是误并' },
  G15: { zero: [1], note: '第 2 条是手压式，第 1 条是充电电动' },
  G16: { zero: [1], note: '切切乐玩具和磁力拼图不是一类' },
  G17: { zero: [1], note: '京冇 vs 小熊 YSJ-D05U2，品牌型号不同' },
  G18: { zero: [1, 2], note: '志高 / KKD 代发 / 双泵，型号不同' },
  G19: { zero: [], note: '手压式同款（含 *1 个 / *2 个 包装差异，见 G33-38）' },
  G20: { zero: [1, 2, 3], note: '3 条 1688 同款 + 苏泊尔，品牌不同' },
  G21: { zero: [1, 2, 3], note: '第 1 条手压式，其余 3 条电动' },
  G22: { zero: [1, 2, 3], note: '1688 无牌 vs 榄茵 / 美厨，品牌不同' },
  G23: { zero: [], note: '桌扫套装同款（都是 1 套）' },
  G24: { zero: [1, 3], note: '「小黄鸭加厚垃圾铲」vs「可爱款」两种不同模具' },
  G25: { zero: [0], note: '第 1 条是笼统的「磁力片积木批发」，另两条是彩窗补充装' },
  G26: { zero: [1, 2], note: '第 1、4 条是「扫帚 + 拖把」套装，第 2、3 条只是桌扫' },
  G27: { zero: [], note: '同平台同标题' },
  G28: { zero: [], note: '同平台同标题' },
  G29: { zero: [3], note: '欣格 vs 泰迪拾光，品牌不同' },
  G30: { zero: [], note: '同平台同标题' },
  G31: { zero: [], note: '同平台同标题' },
  G32: { zero: [], note: '同平台同标题' },
  G33: { zero: [0, 1], note: '*1 个 vs *2 个，包装数量不同（硬负例）' },
  G34: { zero: [0, 1], note: '*1 个 vs *2 个，包装数量不同（硬负例）' },
  G35: { zero: [0, 1], note: '*1 个 vs *2 个，包装数量不同（硬负例）' },
  G36: { zero: [0, 1], note: '*1 个 vs *2 个，包装数量不同（硬负例）' },
  G37: { zero: [0, 1], note: '*1 个 vs *2 个，包装数量不同（硬负例）' },
  G38: { zero: [0, 1], note: '*1 个 vs *2 个，包装数量不同（硬负例）' },
};

/** 极简 CSV 解析：title 里可能有逗号，用「引号内不切」的规则 */
function parseCsvLine(line) {
  const out = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
      continue;
    }
    if (ch === ',' && !quoted) {
      out.push(cur);
      cur = '';
      continue;
    }
    cur += ch;
  }
  out.push(cur);
  return out;
}

function main() {
  const raw = fs.readFileSync(FILE, 'utf8').trim().split(/\r?\n/);
  const header = parseCsvLine(raw[0]);
  const hasPi = header.includes('pi');
  const cols = hasPi ? header : [...header, 'pi'];
  const piIdx = cols.indexOf('pi');
  const noteIdx = cols.indexOf('pi_note');
  const finalCols = noteIdx >= 0 ? cols : [...cols, 'pi_note'];
  const finalNoteIdx = finalCols.indexOf('pi_note');

  const idxOf = (name) => finalCols.indexOf(name);
  const gi = idxOf('group_id');

  const rows = raw.slice(1).map(parseCsvLine);
  const counters = {};
  let filled = 0;
  let zero = 0;

  const out = [finalCols.join(',')];
  for (const r of rows) {
    while (r.length < finalCols.length) r.push('');
    const gid = r[gi];
    counters[gid] = (counters[gid] || 0) + 1;
    const localIdx = counters[gid] - 1;
    const v = VERDICTS[gid];
    const verdict = v ? (v.zero.includes(localIdx) ? '0' : '1') : '';
    r[piIdx] = verdict;
    if (verdict) filled += 1;
    if (verdict === '0') zero += 1;
    if (v && v.note) r[finalNoteIdx] = v.note;
    out.push(
      r
        .map((cell, i) => {
          const s = String(cell == null ? '' : cell);
          return s.includes(',') || s.includes('"') ? `"${s.replace(/"/g, '""')}"` : s;
        })
        .join(',')
    );
  }

  fs.writeFileSync(FILE, out.join('\n') + '\n', 'utf8');
  console.log(`已填 pi 列：${filled} 行（其中判 0 的 ${zero} 行），涉及 ${Object.keys(counters).length} 组`);
  console.log('人工只需在 human 列写你自己的判定；留空则冻结时用 pi 的值。');
}

main();
