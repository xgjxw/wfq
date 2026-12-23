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

const STORE_PATH = path.join(PATHS.DATA, 'quota.json');
// 用户在设置页调过的上限；只存和默认值不同的项
const LIMITS_PATH = path.join(PATHS.DATA, 'quota-limits.json');
const HOUR = 60 * 60 * 1000;
const LIMIT_MIN = 1;
const LIMIT_MAX = 200;

/**
 * 每小时上限。依据 docs/27 的实测（2026-10-27 二次修正）：
 *
 *  1688 的两次实测结论完全不同，原因是工具：
 *   - 裸导航探测器：30~60 秒间隔第 2~3 次就被要验证（假象，不代表真实路径）
 *   - 真实引擎路径：20s/15s/10s 各 6 次全部通过；30s×5、60s×4 也全通过
 *  → 结论修正：1688 对**可见窗口 + 拟人行为**的容忍度很高，间隔不是主要矛盾
 *
 *  真正的天花板是**累计量**：本次会话累计约 30 次请求（20 分钟）后，
 *  开始返回**空页**（silent throttle，不是验证码），且持续 3 分钟以上不恢复。
 *
 * 所以配额按「每小时总量」给，留足余量：
 */
const LIMITS = {
  // 一次比价 ≈ 1 次搜索 + 1 次详情。15/10 够一小时跑 7~10 次比价
  '1688': { search: 15, detail: 10 },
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

/**
 * 被拦后的「余悸期」。
 *
 * 实测：1688 触发验证/空页后约 10~12 分钟恢复，但**恢复后并不等于回到干净状态** ——
 * 恢复后只发 2 次请求就又被拦。所以挨过打之后要把预算收紧一段时间。
 */
const AFTER_BLOCK_MS = 30 * 60 * 1000;
const AFTER_BLOCK_FACTOR = 0.4;

/**
 * 后台任务能用的配额比例。
 *
 * 为什么需要：关注清单每 6–7 分钟自动刷一次（每轮约 7 次请求），
 * 它和「热门监听 / 用户手动找货源」抢同一个 1688 池子（15 次/小时）。
 * 实测 2026-10-30：用户点「找货源」时 1688 已经 15/15 打满，
 * 只能报「配额已用完」——主动动作被后台动作挤掉了。
 *
 * 所以后台只能吃 40%（15 → 6），剩下 9 次留给用户主动发起的搜索。
 */
const BACKGROUND_SHARE = 0.4;

function blockKey(platform) {
  return `__block:${platform}`;
}

/** 记一次「被打」：之后 30 分钟内预算打折 */
function recordBlock(platform) {
  const store = read();
  store[blockKey(platform)] = Date.now();
  write(store);
  return { platform, until: new Date(Date.now() + AFTER_BLOCK_MS).toISOString() };
}

/** 余悸系数：1 = 正常，<1 = 刚被打过要收紧 */
function budgetFactor(platform) {
  const store = read();
  const at = Number(store[blockKey(platform)]);
  if (!Number.isFinite(at)) return { factor: 1, remainingMs: 0 };
  const left = at + AFTER_BLOCK_MS - Date.now();
  if (left <= 0) return { factor: 1, remainingMs: 0 };
  return { factor: AFTER_BLOCK_FACTOR, remainingMs: left };
}

/** 清掉 1 小时前的记录 */
function prune(list, now) {
  return (Array.isArray(list) ? list : []).filter((t) => Number.isFinite(t) && now - t < HOUR);
}

function readOverrides() {
  try {
    const data = JSON.parse(fs.readFileSync(LIMITS_PATH, 'utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
    const out = {};
    for (const [platform, kinds] of Object.entries(data)) {
      if (!LIMITS[platform] || !kinds || typeof kinds !== 'object') continue;
      for (const [kind, value] of Object.entries(kinds)) {
        const n = Number(value);
        if (!(kind in LIMITS[platform]) || !Number.isInteger(n) || n < LIMIT_MIN || n > LIMIT_MAX) continue;
        (out[platform] ||= {})[kind] = n;
      }
    }
    return out;
  } catch {
    return {};
  }
}

function limitOf(platform, kind) {
  const row = LIMITS[platform];
  if (!row) return null;
  const custom = readOverrides()[platform]?.[kind];
  const value = custom ?? row[kind];
  return Number.isFinite(value) ? value : null;
}

/** 默认上限、用户改过的项、当前生效值（设置页 / CLI 用） */
function getLimits() {
  const overrides = readOverrides();
  const effective = {};
  for (const [platform, kinds] of Object.entries(LIMITS)) {
    effective[platform] = {};
    for (const kind of Object.keys(kinds)) effective[platform][kind] = overrides[platform]?.[kind] ?? kinds[kind];
  }
  return { defaults: LIMITS, overrides, effective, min: LIMIT_MIN, max: LIMIT_MAX, backgroundShare: BACKGROUND_SHARE };
}

/**
 * 改每小时上限。patch 形如 { '1688': { search: 20, detail: null } }，null 表示恢复默认。
 * 校验不过直接抛错，不做「改一半」。
 */
function setLimits(patch) {
  if (!patch || typeof patch !== 'object') throw new Error('参数格式不对');
  const next = readOverrides();
  for (const [platform, kinds] of Object.entries(patch)) {
    if (!LIMITS[platform]) throw new Error(`不认识的平台：${platform}`);
    for (const [kind, value] of Object.entries(kinds || {})) {
      if (!(kind in LIMITS[platform])) throw new Error(`不认识的配额类型：${platform}.${kind}`);
      if (value == null || value === '') {
        if (next[platform]) delete next[platform][kind];
        continue;
      }
      const n = Number(value);
      if (!Number.isInteger(n) || n < LIMIT_MIN || n > LIMIT_MAX) {
        throw new Error(`${platform}.${kind} 要在 ${LIMIT_MIN}~${LIMIT_MAX} 之间的整数`);
      }
      if (n === LIMITS[platform][kind]) {
        if (next[platform]) delete next[platform][kind];
      } else {
        (next[platform] ||= {})[kind] = n;
      }
    }
    if (next[platform] && !Object.keys(next[platform]).length) delete next[platform];
  }
  fs.mkdirSync(path.dirname(LIMITS_PATH), { recursive: true });
  fs.writeFileSync(LIMITS_PATH, JSON.stringify(next, null, 2), 'utf8');
  logger.info('quota', 'limits-set', '每小时配额上限已调整', { detail: next });
  return getLimits();
}

function resetLimits() {
  try {
    fs.rmSync(LIMITS_PATH, { force: true });
  } catch {
    /* ignore */
  }
  logger.info('quota', 'limits-reset', '每小时配额上限已恢复默认');
  return getLimits();
}

/**
 * 用完之后还要等多久。两条路取先到的：
 *  - 窗口里最早的几次过期，数量降到上限以下
 *  - 被拦后的收紧期结束，上限回到正常值（且正常上限已经够用）
 */
function waitSeconds(list, eff, now) {
  if (eff.limit == null || list.length < eff.limit) return 0;
  const sorted = [...list].sort((a, b) => a - b);
  let ms = sorted[list.length - eff.limit] + HOUR - now;
  if (eff.degraded && eff.degradedForSeconds > 0) {
    const share = eff.roleShare ?? 1;
    const normal = share < 1 ? Math.max(1, Math.floor(eff.base * share)) : eff.base;
    if (list.length < normal) ms = Math.min(ms, eff.degradedForSeconds * 1000);
  }
  return Math.max(1, Math.ceil(ms / 1000));
}

/**
 * 这一小时真正能发几次。
 *
 * ⚠️ 这里必须和 check() 共用一套算法。以前 snapshot() 用的是**基础上限**，
 * 而 check() 用的是打过折的上限 —— 结果是挨过验证的 30 分钟里，
 * 界面显示「还剩 8 次、0 秒后恢复」，实际每次都被拒（2026-10-30 实测对不上）。
 */
function effectiveLimit(platform, kind = 'search', role = 'interactive') {
  const base = limitOf(platform, kind);
  if (base == null) return { limit: null, base, degraded: false, degradedForSeconds: 0, role };
  const { factor: degradedFactor, remainingMs } = budgetFactor(platform);
  const roleShare = role === 'background' ? BACKGROUND_SHARE : 1;
  // 取更严的那个：后台份额 × 惩罚系数，谁小听谁的
  const factor = Math.min(roleShare, degradedFactor);
  return {
    limit: factor < 1 ? Math.max(1, Math.floor(base * factor)) : base,
    base,
    degraded: factor < 1,
    degradedForSeconds: Math.ceil(remainingMs / 1000),
    role,
    roleShare,
  };
}

/**
 * 能不能再发一次？
 * @returns {{allowed:boolean, used:number, limit:number|null, resetInSeconds:number}}
 */
function check(platform, kind = 'search', opts = {}) {
  const store = read();
  const now = Date.now();
  const list = prune(store[key(platform, kind)], now);
  const eff = effectiveLimit(platform, kind, opts.role);
  const { limit, base, degraded, degradedForSeconds, role } = eff;

  if (limit == null) return { allowed: true, used: list.length, limit: null, resetInSeconds: 0 };

  const allowed = list.length < limit;
  return {
    allowed,
    used: list.length,
    limit,
    baseLimit: base,
    degraded,
    degradedForSeconds,
    role: role || 'interactive',
    resetInSeconds: allowed ? 0 : waitSeconds(list, eff, now),
  };
}

/** 记一次请求（在真正发请求之前调用） */
function consume(platform, kind = 'search', opts = {}) {
  const store = read();
  const now = Date.now();
  const k = key(platform, kind);
  store[k] = [...prune(store[k], now), now];
  write(store);
  return check(platform, kind, opts);
}

/** 全部平台剩余额度（界面/CLI 展示用） */
function snapshot() {
  const store = read();
  const now = Date.now();
  const out = {};
  for (const [platform, kinds] of Object.entries(LIMITS)) {
    out[platform] = {};
    for (const kind of Object.keys(kinds)) {
      const list = prune(store[key(platform, kind)], now);
      // 和 check() 同一套口径：挨过验证时上限要按打折后的算
      const eff = effectiveLimit(platform, kind);
      const cap = eff.limit;
      out[platform][kind] = {
        used: list.length,
        limit: cap,
        baseLimit: eff.base,
        degraded: eff.degraded,
        degradedForSeconds: eff.degradedForSeconds,
        remaining: Math.max(0, cap - list.length),
        resetInSeconds: waitSeconds(list, eff, now),
      };
    }
  }
  return out;
}

module.exports = {
  LIMITS,
  BACKGROUND_SHARE,
  check,
  consume,
  snapshot,
  recordBlock,
  budgetFactor,
  effectiveLimit,
  getLimits,
  setLimits,
  resetLimits,
  STORE_PATH,
  LIMITS_PATH,
};
