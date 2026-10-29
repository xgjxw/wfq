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
  /**
   * 默认收货地（省份）：只用来估算运费。
   * 1688 的运费必须选收货地才算得出，所以这里存一个默认值，
   * 测算页会显示「运费按 XX 估算」，用户能改。
   */
  cost: {
    defaultProvince: '广东',
  },
  dailyRefresh: {
    enabled: false, // 默认关：计划 §0「默认人工触发」
    windowStart: '08:00',
    windowEnd: '23:00',
    lastRunAt: null, // ISO
  },
  /**
   * 定时刷新（任务形式）：一天里挑几个时间点自动刷关注清单。
   * 只在客户端运行时生效；**不注册系统计划任务**（客户端关着就不刷）。
   */
  watchSchedule: {
    enabled: false,
    times: ['09:00'], // 每天这些时间点各刷一次
    lastRuns: {}, // { '2026-10-28|09:00': ISO } 记录每个时间点今天跑过没有
  },
  /** 上次手动/自动刷新关注清单的时间（健康提示条与今日页都用它） */
  watch: {
    lastRefreshAt: null,
    /** 最近一次刷新的结果（含停在哪个平台），健康条用它提示 */
    lastOutcome: null,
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

/** "09:00" → 当天该时间点的 Date */
function slotDate(now, hhmmText) {
  const minutes = hhmm(hhmmText, null);
  if (minutes == null) return null;
  const d = new Date(now);
  d.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0);
  return d;
}

function dayKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 定时任务判定：现在该不该刷
 *
 * 规则：
 *   - 开关打开
 *   - 今天有某个时间点已经到点（now >= slot），且这个时间点今天还没跑过
 *   - 没有任务在跑
 *   - 关注数 > 0
 * 一个时间点一天只跑一次（记录在 lastRuns[dayKey|HH:MM]）。
 */
function shouldRunSchedule(now, settingsInput, ctx = {}) {
  const cfg = (settingsInput && settingsInput.watchSchedule) || DEFAULTS.watchSchedule;
  if (!cfg.enabled) return { run: false, reason: 'disabled' };
  if (ctx.busy) return { run: false, reason: 'busy' };
  if (ctx.watchCount === 0) return { run: false, reason: 'no-watch-items' };

  const times = (cfg.times || []).filter((t) => hhmm(t, null) != null).sort();
  if (!times.length) return { run: false, reason: 'no-times' };

  const key = dayKey(now);
  for (const t of times) {
    const slot = slotDate(now, t);
    if (!slot || slot > now) continue; // 还没到点
    const runKey = `${key}|${t}`;
    if (cfg.lastRuns && cfg.lastRuns[runKey]) continue; // 今天这个点跑过了
    return { run: true, reason: 'due', slot: t, runKey };
  }
  return { run: false, reason: 'nothing-due' };
}

/** 下一个计划时间点（给界面显示「下次 09:00」） */
function nextScheduleAt(now, settingsInput) {
  const cfg = (settingsInput && settingsInput.watchSchedule) || DEFAULTS.watchSchedule;
  if (!cfg.enabled) return null;
  const times = (cfg.times || []).filter((t) => hhmm(t, null) != null).sort();
  if (!times.length) return null;
  // 「下次」只给未来的时间点；今天已过但没跑的时间点不在这里体现（那是 tick 的事）
  for (const t of times) {
    const slot = slotDate(now, t);
    if (slot && slot > now) return slot.toISOString();
  }
  const tomorrow = new Date(now.getTime() + 86400000);
  const first = slotDate(tomorrow, times[0]);
  return first ? first.toISOString() : null;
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

module.exports = {
  SCHEMA_VERSION,
  DEFAULTS,
  file,
  read,
  write,
  shouldRun,
  shouldRunSchedule,
  nextScheduleAt,
  slotDate,
  dayKey,
  hhmm,
};
