'use strict';

/**
 * 请求配额
 *
 * 实测（docs/27）：1688 不看间隔，只看次数 —— 30 秒间隔连发 3 次就触发验证，
 * 触发后粘住，恢复要 10 分钟级或人工滑。所以调 MIN_INTERVAL_SECONDS 对它无效，
 * 必须限总量。
 *
 * 设计：
 *  - 滑动窗口计数（按小时），落盘 data/quota.json，重启不重置
 *  - 分 kind 计数：search（列表）/ detail（详情），详情更贵
 *  - 超限时**直接拒绝**并说清「还能什么时候用」，不要静默失败
 */

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');
const logger = require('./logger.cjs');

const STORE_PATH = path.join(PATHS.ROOT, 'data', 'quota.json');
const HOUR = 60 * 60 * 1000;

/**
 * 每小时上限。数值依据 docs/27 实测 + 保守余量：
 *  1688 —— 90 秒内 3 次就会拦，所以搜索/详情各给 4 次/小时，尽量摊开
 *  淘宝、京东 —— 间隔敏感型（京东 ≈3s 才软拦），给宽松额度即可
 */
const LIMITS = {
  '1688': { search: 4, detail: 4 },
  taobao: { search: 30, detail: 20 },
  jd: { search: 30, detail: 20 },
  gwdang: { search: 40, detail: 20 },
  manmanbuy: { search: 40, detail: 20 },
};

function read() {
  try {
    const data = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function write(store) {
  try {
    fs.mkdirSync(path.dirname(STORE_PATH), { recursive: true });
    fs.writeFileSync(STORE_PATH, JSON.stringify(store), 'utf8');
  } catch (err) {
    logger.warn('quota', 'write-fail', `配额记录写入失败：${err.message}`);
  }
}

function key(platform, kind) {
  return `${platform}:${kind}`;
}

/** 清掉 1 小时前的记录 */
function prune(list, now) {
  return (Array.isArray(list) ? list : []).filter((t) => Number.isFinite(t) && now - t < HOUR);
}

function limitOf(platform, kind) {
  const row = LIMITS[platform];
  if (!row) return null;
  const value = row[kind];
  return Number.isFinite(value) ? value : null;
}

/**
 * 能不能再发一次？
 * @returns {{allowed:boolean, used:number, limit:number|null, resetInSeconds:number}}
 */
function check(platform, kind = 'search') {
  const limit = limitOf(platform, kind);
  const store = read();
  const now = Date.now();
  const list = prune(store[key(platform, kind)], now);

  if (limit == null) return { allowed: true, used: list.length, limit: null, resetInSeconds: 0 };

  const allowed = list.length < limit;
  const oldest = list.length ? Math.min(...list) : now;
  return {
    allowed,
    used: list.length,
    limit,
    resetInSeconds: allowed ? 0 : Math.max(1, Math.ceil((oldest + HOUR - now) / 1000)),
  };
}

/** 记一次请求（在真正发请求之前调用） */
function consume(platform, kind = 'search') {
  const store = read();
  const now = Date.now();
  const k = key(platform, kind);
  store[k] = [...prune(store[k], now), now];
  write(store);
  return check(platform, kind);
}

/** 全部平台剩余额度（界面/CLI 展示用） */
function snapshot() {
  const store = read();
  const now = Date.now();
  const out = {};
  for (const [platform, kinds] of Object.entries(LIMITS)) {
    out[platform] = {};
    for (const [kind, limit] of Object.entries(kinds)) {
      const list = prune(store[key(platform, kind)], now);
      out[platform][kind] = {
        used: list.length,
        limit,
        remaining: Math.max(0, limit - list.length),
        resetInSeconds: list.length >= limit && list.length
          ? Math.max(1, Math.ceil((Math.min(...list) + HOUR - now) / 1000))
          : 0,
      };
    }
  }
  return out;
}

module.exports = { LIMITS, check, consume, snapshot, STORE_PATH };
