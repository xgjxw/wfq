/**
 * 用户设置（docs/32 §4 迭代2 第 7 条）
 *
 * 文件：PATHS.DATA/settings.json
 * 只放"用户可改、且跨重启保留"的开关；程序默认值在这里兜底，缺字段不会炸。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');

const SCHEMA_VERSION = 1;

const DEFAULTS = {
  schemaVersion: SCHEMA_VERSION,
  dailyRefresh: {
    enabled: false, // 默认关：计划 §0「默认人工触发」
    windowStart: '08:00',
    windowEnd: '23:00',
    lastRunAt: null, // ISO
  },
};

function file(dataDir) {
  return path.join(dataDir || PATHS.DATA, 'settings.json');
}

function deepMerge(base, patch) {
  const out = { ...base };
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v)) out[k] = deepMerge(base[k] || {}, v);
    else out[k] = v;
  }
  return out;
}

function read(dataDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(file(dataDir), 'utf8'));
    return deepMerge(DEFAULTS, raw);
  } catch (e) {
    return { ...DEFAULTS, dailyRefresh: { ...DEFAULTS.dailyRefresh } };
  }
}

function write(patch, dataDir) {
  const next = deepMerge(read(dataDir), patch || {});
  next.schemaVersion = SCHEMA_VERSION;
  const target = file(dataDir);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(next, null, 2), 'utf8');
  return next;
}

/** "08:00" → 分钟数 */
function hhmm(value, fallback) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return fallback;
  return Number(m[1]) * 60 + Number(m[2]);
}

/** 同一天（本地时区） */
function sameDay(a, b) {
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

/**
 * 该不该现在自动刷一次（纯函数，便于测试）
 *
 * 规则（计划 §4 迭代2 第 7 条）：
 *   开关打开 + 在生效时间窗内 + 今天还没刷过 + 没有任务在跑 → 才触发
 *   客户端没开就不刷，不注册系统计划任务
 */
function shouldRun(now, settings, ctx = {}) {
  const cfg = (settings && settings.dailyRefresh) || DEFAULTS.dailyRefresh;
  if (!cfg.enabled) return { run: false, reason: 'disabled' };

  const minutes = now.getHours() * 60 + now.getMinutes();
  const start = hhmm(cfg.windowStart, 8 * 60);
  const end = hhmm(cfg.windowEnd, 23 * 60);
  const inWindow = start <= end ? minutes >= start && minutes <= end : minutes >= start || minutes <= end;
  if (!inWindow) return { run: false, reason: 'outside-window' };

  if (ctx.busy) return { run: false, reason: 'busy' };

  if (cfg.lastRunAt) {
    const last = new Date(cfg.lastRunAt);
    if (!Number.isNaN(last.getTime()) && sameDay(last, now)) return { run: false, reason: 'already-ran-today' };
  }

  if (ctx.watchCount === 0) return { run: false, reason: 'no-watch-items' };

  return { run: true, reason: 'ok' };
}

module.exports = { SCHEMA_VERSION, DEFAULTS, file, read, write, shouldRun, hhmm };
