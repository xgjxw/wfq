/**
 * 关注项刷新（docs/32 §4 迭代 1 第 7 条）
 *
 * 三条硬规则：
 *   1. **按 (platform, keyword) 归并**：一组只搜一次，再按 itemId 在结果里找。
 *      1688 配额按请求次数算，30 个关注项如果是 3 个词 × 1 平台，就只发 3 次请求。
 *   2. 刷新的原始批次写 `PATHS.DATA/refreshes/<时间>.json`，**不写进 searches/**，
 *      免得把「最近搜索」挤满（index.json 只保留 200 条）。
 *   3. 遇到验证页 / 登录失效 / 配额用完 **就停，不重试**，并把「停在哪个平台、为什么」报出来。
 *
 * 这一层不依赖 Electron：core 由调用方注入（main.cjs / cli.cjs / 测试）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');
const logger = require('./logger.cjs');
const watchlist = require('./watchlist.cjs');
const history = require('./price_history.cjs');
const guards = require('./guards.cjs');

const REFRESH_DIR = () => path.join(PATHS.DATA, 'refreshes');

function stampFile() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 把一次失败翻译成「能不能继续」
 *
 * 具体归类在 guards.cjs（唯一真相）：引擎返回 verification / needs-login / blank-page 等，
 * 以前这里比对的是 verify / login，两边从没对上过，导致"遇拦截就停"从没生效。
 */
function classifyFailure(result) {
  return guards.classifyFailure(result);
}

/**
 * 刷新前估算：要发多少次请求、每个平台还剩多少次。
 * 界面上的「约 N 分钟 · 1688 本小时剩 18 次」就用它。
 *
 * @param {{perRequestMs?:number}} opts
 */
function estimate(opts = {}) {
  const groups = watchlist.groupForRefresh(opts);
  const perRequestMs = Number(opts.perRequestMs) > 0 ? Number(opts.perRequestMs) : 12000;
  const byPlatform = {};
  for (const g of groups) {
    byPlatform[g.platform] = byPlatform[g.platform] || { requests: 0, items: 0 };
    byPlatform[g.platform].requests += 1;
    byPlatform[g.platform].items += g.itemIds.length;
  }
  let quota = null;
  try {
    if (opts.quota) quota = opts.quota;
    else quota = require('./quota.cjs');
  } catch (e) {
    quota = null;
  }
  const platforms = Object.entries(byPlatform).map(([platform, info]) => {
    let remaining = null;
    let resetInSeconds = 0;
    try {
      if (quota && typeof quota.check === 'function') {
        const c = quota.check(platform, 'search');
        // quota.check 返回的是 { allowed, used, limit, resetInSeconds }，没有 remaining
        remaining = c && typeof c.limit === 'number' ? Math.max(0, c.limit - (c.used || 0)) : null;
        resetInSeconds = (c && c.resetInSeconds) || 0;
      }
    } catch (e) {
      remaining = null;
    }
    return {
      platform,
      requests: info.requests,
      items: info.items,
      remaining,
      resetInSeconds,
      enough: remaining == null ? null : remaining >= info.requests,
    };
  });

  const ready = watchlist.refreshable(opts);
  return {
    groups: groups.length,
    items: ready.total,
    refreshable: ready.refreshable,
    missingKeyword: ready.missingKeyword,
    requests: groups.length,
    estMs: groups.length * perRequestMs,
    platforms,
  };
}

/**
 * 执行刷新。
 *
 * @param {{core:object, dataDir?:string, limit?:number, onProgress?:Function}} opts
 * @returns {Promise<object>} 结果摘要（界面/日志/CLI 共用）
 */
async function refresh(opts = {}) {
  const core = opts.core;
  if (!core || typeof core.fetchMany !== 'function') throw new Error('刷新需要注入 core.fetchMany');

  const startedAt = new Date().toISOString();
  const groups = watchlist.groupForRefresh(opts);
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 30;
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : () => {};

  // 整段刷新占一个任务槽：组与组之间不再让别的任务插进来（V3.1-2）
  const runBody = async () => {
  const stoppedPlatforms = {}; // platform -> { reason, text }
  const results = [];
  let updated = 0;
  let missing = 0;
  let requests = 0;

  for (const group of groups) {
    if (stoppedPlatforms[group.platform]) {
      results.push({ platform: group.platform, keyword: group.keyword, skipped: 'platform-stopped' });
      continue;
    }

    onProgress({ phase: 'fetch', platform: group.platform, keyword: group.keyword, items: group.itemIds.length });
    let payload = null;
    try {
      // record:false —— 刷新不写 searches/，避免挤掉「最近搜索」
      // internal:true —— 槽已经由 withJobSlot 占住了，子调用不要再抢
      // role: 'background' —— 这是定时任务，不能把 1688 的额度吃光，
      // 否则用户手动点「找货源」时会撞上「配额已用完」（2026-10-30 实测）
      payload = await core.fetchMany([group.platform], group.keyword, limit, {
        record: false,
        internal: true,
        role: 'background',
      });
      requests += 1;
    } catch (err) {
      const c = classifyFailure({ error: err.message });
      if (c.stop) stoppedPlatforms[group.platform] = { reason: c.reason, text: c.text };
      results.push({ platform: group.platform, keyword: group.keyword, ok: false, error: err.message });
      continue;
    }

    const row = (payload.results || [])[0] || {};
    if (row.ok === false) {
      const c = classifyFailure(row);
      if (c.stop) stoppedPlatforms[group.platform] = { reason: c.reason, text: c.text };
      results.push({ platform: group.platform, keyword: group.keyword, ok: false, error: c.text });
      continue;
    }

    const shaped = row.shaped && row.shaped.length ? row.shaped : row.items || [];
    const byId = new Map(shaped.map((it) => [String(it.itemId != null ? it.itemId : it.id), it]));
    const observedAt = payload.observedAt || new Date().toISOString();
    const snapshotId = `refresh-${stampFile()}-${group.platform}`;

    for (const itemId of group.itemIds) {
      const hit = byId.get(String(itemId));
      if (hit) {
        updated += 1;
        history.appendPoint(
          {
            platform: group.platform,
            itemId,
            observedAt,
            source: 'watch-refresh',
            snapshotId,
            inResults: true,
            priceBasis: hit.comparablePrice != null ? 'plain' : hit.finalPrice != null ? 'conditional' : hit.priceBasis || 'unknown',
            comparablePrice: hit.comparablePrice,
            finalPrice: hit.finalPrice,
            listPrice: hit.listPrice,
            conditions: hit.conditions || [],
            priceRaw: hit.priceRaw || null,
            url: hit.url || null,
            title: hit.title || null,
          },
          { dataDir: opts.dataDir }
        );
      } else {
        missing += 1;
        // 没出现在结果里：价格字段全空，绝不沿用上一次
        history.appendPoint({ platform: group.platform, itemId, observedAt, source: 'watch-refresh', snapshotId, inResults: false }, { dataDir: opts.dataDir });
      }
    }

    results.push({ platform: group.platform, keyword: group.keyword, ok: true, found: group.itemIds.length - (group.itemIds.length - shaped.length > 0 ? 0 : 0), items: group.itemIds.length });
  }

  return {
    stoppedPlatforms,
    results,
    updated,
    missing,
    requests,
    groups,
  };
  };

  let outcome;
  try {
    outcome = typeof core.withJobSlot === 'function'
      ? await core.withJobSlot('watch-refresh', '刷新关注', runBody)
      : await runBody();
  } catch (err) {
    // 正在跑别的任务：交给调用方提示「已有任务」
    logger.warn('app', 'watch-refresh-busy', `刷新未能开始：${err.message}`);
    throw err;
  }
  const { stoppedPlatforms, results, updated, missing, requests } = outcome;

  const summary = {
    startedAt,
    finishedAt: new Date().toISOString(),
    groups: groups.length,
    requests,
    items: groups.reduce((n, g) => n + g.itemIds.length, 0),
    updated,
    missing,
    stoppedPlatforms,
    results,
  };

  // 原始批次单独存：refreshes/<时间>.json（不进 searches/）
  try {
    const dir = path.join(opts.dataDir || PATHS.DATA, 'refreshes');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, stampFile() + '.json'), JSON.stringify(summary, null, 2), 'utf8');
  } catch (err) {
    logger.warn('app', 'refresh-save-fail', `刷新结果保存失败：${err.message}`);
  }

  // 记下「上次刷新时间」到 settings.json：健康提示条与今日页都读它（不再只存前端 localStorage）
  try {
    const cfg = require('./settings.cjs');
    cfg.write({ watch: { lastRefreshAt: summary.finishedAt } }, opts.dataDir);
  } catch (err) {
    logger.warn('app', 'watch-refresh-settings-fail', `写入刷新时间失败：${err.message}`);
  }

  logger.info('app', 'watch-refresh', `刷新完成：${summary.groups} 组 / ${summary.requests} 次请求 / 更新 ${updated} / 未出现 ${missing}`);
  return summary;
}

module.exports = { REFRESH_DIR, estimate, refresh, classifyFailure };
