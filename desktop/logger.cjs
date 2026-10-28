/**
 * 结构化日志模块
 *
 * 设计要点：
 * - 单条日志为一行 JSON（NDJSON），便于 grep 与后续分析；
 * - 落盘到 data/logs/desktop-YYYY-MM-DD.ndjson，按天切分；
 * - 同时保留内存环形缓冲（最近 3000 条）供界面即时展示；
 * - 所有字段固定，避免出现「随手拼字符串」导致日志无法解析。
 *
 * 字段契约：
 *   ts         ISO 时间戳
 *   level      debug | info | warn | error
 *   scope      engine(拉取引擎) | session(会话/账号) | ipc | ui | app
 *   platform   平台标识，可为 null
 *   action     动作名，如 search / open-window / guard-fail
 *   message    给人看的一句话
 *   detail     结构化补充信息（对象或 null）
 *   durationMs 耗时毫秒，可为 null
 */
'use strict';

const fs = require('fs');
const path = require('path');

const LEVELS = ['debug', 'info', 'warn', 'error'];
const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
const MAX_MEMORY = 3000;

// 日志目录必须走 PATHS.LOG_DIR（%APPDATA%/wangfengqi-desktop/data/logs）。
// 早先这里是 path.resolve(__dirname, '..') + '/data/logs'，开发态没问题，
// 但安装后 __dirname 在 app.asar 里，实际写到了 <安装目录>/resources/data/logs ——
// 绕过了「运行时状态一律不写程序目录」的约定（装到 C:\Program Files 时直接写失败）。
const PATHS = require('./paths.cjs');
const LOG_DIR = PATHS.LOG_DIR;

let memory = [];
let listeners = [];
let currentDay = '';
let stream = null;

function dayKey(date = new Date()) {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 惰性开流；跨天时自动切换文件，避免单个文件无限增长 */
function ensureStream() {
  const day = dayKey();
  if (stream && day === currentDay) return stream;
  if (stream) {
    stream.end();
    stream = null;
  }
  fs.mkdirSync(LOG_DIR, { recursive: true });
  stream = fs.createWriteStream(path.join(LOG_DIR, `desktop-${day}.ndjson`), { flags: 'a' });
  currentDay = day;
  return stream;
}

/** 截断超长字符串，避免单条日志撑爆文件 */
function clamp(value, limit = 600) {
  if (value === null || value === undefined) return value;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (typeof text !== 'string') return value;
  return text.length > limit ? text.slice(0, limit) + `…(+${text.length - limit})` : value;
}

function write(level, scope, action, message, opts = {}) {
  const entry = {
    ts: new Date().toISOString(),
    level: LEVELS.includes(level) ? level : 'info',
    scope: scope || 'app',
    platform: opts.platform || null,
    action: action || 'unknown',
    message: message || '',
    detail: opts.detail === undefined ? null : clamp(opts.detail),
    durationMs: typeof opts.durationMs === 'number' ? Math.round(opts.durationMs) : null,
  };

  memory.push(entry);
  if (memory.length > MAX_MEMORY) memory = memory.slice(-MAX_MEMORY);

  try {
    ensureStream().write(JSON.stringify(entry) + '\n');
  } catch (err) {
    // 日志本身失败不能影响主流程
    console.error('[logger] 写盘失败:', err.message);
  }

  for (const fn of listeners) {
    try {
      fn(entry);
    } catch (err) {
      /* 忽略监听器异常 */
    }
  }

  const line = `[${entry.level.toUpperCase()}] [${entry.scope}]${entry.platform ? ` [${entry.platform}]` : ''} ${entry.action}: ${entry.message}`;
  if (entry.level === 'error') console.error(line);
  else if (entry.level === 'warn') console.warn(line);
  else console.log(line);

  return entry;
}

const logger = {
  debug: (scope, action, message, opts) => write('debug', scope, action, message, opts),
  info: (scope, action, message, opts) => write('info', scope, action, message, opts),
  warn: (scope, action, message, opts) => write('warn', scope, action, message, opts),
  error: (scope, action, message, opts) => write('error', scope, action, message, opts),

  /** 按条件读内存缓冲（界面用），最新在前 */
  query({ level = '', scope = '', platform = '', limit = 500 } = {}) {
    const minRank = level ? LEVEL_RANK[level] || 0 : 0;
    const rows = memory.filter(
      (e) =>
        (!minRank || LEVEL_RANK[e.level] >= minRank) &&
        (!scope || e.scope === scope) &&
        (!platform || e.platform === platform)
    );
    return rows.slice(-limit).reverse();
  },

  /** 从磁盘读历史（跨天回溯用），最多返回 limit 行 */
  queryDisk({ level = '', platform = '', limit = 500, day } = {}) {
    const dayFile = path.join(LOG_DIR, `desktop-${day || dayKey()}.ndjson`);
    if (!fs.existsSync(dayFile)) return [];
    const lines = fs.readFileSync(dayFile, 'utf8').split('\n').filter(Boolean);
    const minRank = level ? LEVEL_RANK[level] || 0 : 0;
    const rows = [];
    for (const line of lines) {
      try {
        const e = JSON.parse(line);
        if (minRank && (LEVEL_RANK[e.level] || 0) < minRank) continue;
        if (platform && e.platform !== platform) continue;
        rows.push(e);
      } catch {
        /* 跳过损坏行 */
      }
    }
    return rows.slice(-limit).reverse();
  },

  clear() {
    const removed = memory.length;
    memory = [];
    try {
      if (stream) {
        stream.end();
        stream = null;
        currentDay = '';
      }
    } catch {
      /* ignore */
    }
    return removed;
  },

  subscribe(fn) {
    listeners.push(fn);
    return () => {
      listeners = listeners.filter((x) => x !== fn);
    };
  },

  logDir: LOG_DIR,
  logFile: () => path.join(LOG_DIR, `desktop-${dayKey()}.ndjson`),
};

module.exports = logger;
