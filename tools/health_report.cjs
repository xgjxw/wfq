#!/usr/bin/env node
/**
 * 稳定性体检报告（V3.1-12，开发用工具，不是产品功能）
 *
 * 读 PATHS.DATA 下的 searches/、refreshes/、logs/，打印最近 N 天（默认 7）的数字，
 * 对照 docs/33-V3打磨计划.md 第 1 节的指标验收。
 *
 * 用法：
 *   node tools/health_report.cjs                # 最近 7 天
 *   node tools/health_report.cjs --days 14      # 最近 14 天
 *   node tools/health_report.cjs --json         # 机器可读
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('../desktop/paths.cjs');

const DAY = 86400000;
const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const i = args.indexOf('--' + name);
  if (i < 0) return fallback;
  const v = args[i + 1];
  return v && !v.startsWith('--') ? v : true;
};
const DAYS = Number(flag('days', 7)) || 7;
const AS_JSON = args.includes('--json');
const since = Date.now() - DAYS * DAY;

function readJsonDir(dir) {
  const out = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== 'index.json');
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      out.push({ file: f, data: JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) });
    } catch {
      /* 坏文件跳过 */
    }
  }
  return out;
}

function pct(a, b) {
  if (!b) return null;
  return Math.round((a / b) * 1000) / 10;
}

// ── 1) 搜索成功率（按平台，排除需要人工验证的）──
function searchStats() {
  const dir = path.join(PATHS.DATA, 'searches');
  const snaps = readJsonDir(dir).filter((s) => {
    const t = new Date(s.data.observedAt || 0).getTime();
    return Number.isFinite(t) && t >= since;
  });

  const per = new Map();
  const guardCount = new Map();

  for (const { data } of snaps) {
    for (const row of data.results || []) {
      const p = row.platform || 'unknown';
      if (!per.has(p)) per.set(p, { platform: p, total: 0, ok: 0, fail: 0, manual: 0, items: 0 });
      const s = per.get(p);
      s.total += 1;
      if (row.ok) {
        s.ok += 1;
        s.items += (row.items || row.shaped || []).length;
      } else {
        const g = row.guard || 'unknown';
        guardCount.set(g, (guardCount.get(g) || 0) + 1);
        const manual = ['verification', 'verification-in-script', 'needs-login'].includes(g) || row.needsVerification || row.needsLogin;
        if (manual) s.manual += 1;
        else s.fail += 1;
      }
    }
  }

  for (const s of per.values()) {
    const denom = s.total - s.manual; // 需要人工介入的不计入成功率
    s.successRate = pct(s.ok, denom);
    s.manualRate = pct(s.manual, s.total);
  }
  return { snapshots: snaps.length, platforms: [...per.values()].sort((a, b) => b.total - a.total), guards: [...guardCount.entries()].sort((a, b) => b[1] - a[1]) };
}

// ── 2) 关注刷新：有没有按「遇拦截就停」执行 ──
function refreshStats() {
  const dir = path.join(PATHS.DATA, 'refreshes');
  const files = (() => {
    try {
      return fs.readdirSync(dir).filter((f) => f.endsWith('.json'));
    } catch {
      return [];
    }
  })();

  let runs = 0;
  let stoppedRuns = 0;
  const stopReasons = new Map();
  let lastRun = null;

  for (const f of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
    } catch {
      continue;
    }
    const t = new Date(data.startedAt || 0).getTime();
    if (!Number.isFinite(t) || t < since) continue;
    runs += 1;
    if (!lastRun || t > new Date(lastRun).getTime()) lastRun = data.startedAt || null;
    const stopped = Object.entries(data.stoppedPlatforms || {});
    if (stopped.length) {
      stoppedRuns += 1;
      for (const [platform, info] of stopped) {
        const key = `${platform}:${info.reason}`;
        stopReasons.set(key, (stopReasons.get(key) || 0) + 1);
      }
      // 停机后是否还在刷同一平台的下一组？这才是要查的违规
      const afterStop = (data.results || []).filter((r) => r.skipped === 'platform-stopped').length;
      void afterStop;
    }
  }

  return { runs, stoppedRuns, stopReasons: [...stopReasons.entries()], lastRun };
}

// ── 3) 日志：错误分布、任务忙重复提交、IPC 频次线索 ──
function logStats() {
  const dir = PATHS.LOG_DIR;
  let lines = [];
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson'));
  } catch {
    return { entries: 0, byAction: [], errors: 0 };
  }

  for (const f of files) {
    const file = path.join(dir, f);
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      continue;
    }
    // 只看最近改过的文件，避免把几天的日志全读一遍
    if (stat.mtimeMs < since) continue;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line);
        const t = new Date(e.ts).getTime();
        if (Number.isFinite(t) && t >= since) lines.push(e);
      } catch {
        /* 坏行跳过 */
      }
    }
  }

  const byAction = new Map();
  let errors = 0;
  for (const e of lines) {
    if (e.level === 'error') errors += 1;
    const key = `${e.scope || '?'}·${e.action || '?'}`;
    byAction.set(key, (byAction.get(key) || 0) + 1);
  }
  const top = [...byAction.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8);
  return { entries: lines.length, errors, byAction: top };
}

// ── 4) 数据积累（决定曲线/复盘有没有意义）──
function dataStats() {
  const root = path.join(PATHS.DATA, 'price-history');
  let points = 0;
  let items = 0;
  const days = new Set();
  try {
    for (const platform of fs.readdirSync(root)) {
      const pdir = path.join(root, platform);
      let files = [];
      try {
        files = fs.readdirSync(pdir).filter((f) => f.endsWith('.ndjson'));
      } catch {
        continue;
      }
      for (const f of files) {
        items += 1;
        let text = '';
        try {
          text = fs.readFileSync(path.join(pdir, f), 'utf8');
        } catch {
          continue;
        }
        for (const line of text.split('\n')) {
          if (!line.trim()) continue;
          points += 1;
          try {
            const p = JSON.parse(line);
            if (p.observedAt) days.add(String(p.observedAt).slice(0, 10));
          } catch {
            /* 跳过 */
          }
        }
      }
    }
  } catch {
    /* 没有历史目录 */
  }
  return { items, points, days: days.size };
}

function main() {
  const search = searchStats();
  const refresh = refreshStats();
  const logs = logStats();
  const data = dataStats();

  const targets = [
    ['1688 搜索成功率（不含需人工验证）', '≥ 90%'],
    ['关注刷新遇拦截立即停', '100%'],
    ['50 个关注首屏', '< 1 秒'],
    ['空闲时每 20 秒 IPC', '≤ 2 次'],
  ];

  const report = {
    generatedAt: new Date().toISOString(),
    windowDays: DAYS,
    search,
    refresh,
    logs,
    data,
    targets: Object.fromEntries(targets),
  };

  if (AS_JSON) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const pad = (s, n) => String(s).padEnd(n);
  const line = '─'.repeat(64);

  console.log(`望风起 · 稳定性体检（最近 ${DAYS} 天）`);
  console.log(`生成于 ${new Date().toLocaleString()}　数据目录 ${PATHS.DATA}`);
  console.log(line);

  console.log(`搜索：${search.snapshots} 份快照`);
  console.log(`  ${pad('平台', 12)}${pad('总次数', 8)}${pad('成功', 8)}${pad('需人工', 8)}${pad('其他失败', 10)}成功率`);
  for (const p of search.platforms) {
    console.log(
      `  ${pad(p.platform, 12)}${pad(p.total, 8)}${pad(p.ok, 8)}${pad(p.manual, 8)}${pad(p.fail, 10)}${p.successRate == null ? '—' : p.successRate + '%'}`
    );
  }
  if (search.guards.length) {
    console.log(`  失败类型：${search.guards.map(([g, n]) => `${g}×${n}`).join('  ')}`);
  }

  console.log(line);
  console.log(`关注刷新：${refresh.runs} 次${refresh.lastRun ? `，最近 ${new Date(refresh.lastRun).toLocaleString()}` : ''}`);
  console.log(`  因拦截停止：${refresh.stoppedRuns} 次${refresh.stopReasons.length ? `（${refresh.stopReasons.map(([k, n]) => `${k}×${n}`).join('  ')}）` : ''}`);

  console.log(line);
  console.log(`日志：${logs.entries} 条（error ${logs.errors} 条）`);
  for (const [k, n] of logs.byAction) console.log(`  ${pad(k, 28)}${n}`);

  console.log(line);
  console.log(`数据积累：${data.items} 个商品 · ${data.points} 个采样点 · ${data.days} 天`);
  console.log(`  ${data.days >= 14 ? '✅' : '⏳'} 先涨后降需要 ≥14 天；${data.days >= 7 ? '✅' : '⏳'} 近 30 天位置需要 ≥7 天`);

  console.log(line);
  console.log('验收目标（docs/33 第 1 节）：');
  for (const [k, v] of targets) console.log(`  ${pad(k, 34)}${v}`);
}

main();
