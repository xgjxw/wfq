/**
 * 每日刷新调度（docs/32 §4 迭代2 第 7 条）
 *
 * 设计取舍：**不注册系统计划任务**，只在客户端运行时检查。
 * 每 30 分钟看一次：开关打开 + 在时间窗内 + 今天没刷过 + 没有任务在跑 → 刷一次关注清单。
 */
'use strict';

const logger = require('./logger.cjs');
const settings = require('./settings.cjs');
const watchlist = require('./watchlist.cjs');
const watchRefresh = require('./watch_refresh.cjs');

const CHECK_INTERVAL_MS = 30 * 60 * 1000;
/** 定时任务（时间点）检查频率：5 分钟粒度就够了，不需要每秒盯 */
const SCHEDULE_TICK_MS = 5 * 60 * 1000;

/**
 * 跑一次检查（可被测试直接调用）
 * @param {{core:object, dataDir?:string, busy?:boolean, now?:Date, onDone?:Function}} opts
 */
async function tick(opts = {}) {
  const now = opts.now || new Date();
  const cfg = settings.read(opts.dataDir);
  const watch = watchlist.list({ dataDir: opts.dataDir });
  const decision = settings.shouldRun(now, cfg, { busy: Boolean(opts.busy), watchCount: watch.count });

  if (!decision.run) {
    logger.debug('app', 'daily-refresh-skip', `每日刷新跳过：${decision.reason}`);
    return { ran: false, reason: decision.reason };
  }

  logger.info('app', 'daily-refresh-start', `每日刷新开始（关注 ${watch.count} 个）`);
  try {
    const res = await watchRefresh.refresh({ core: opts.core, dataDir: opts.dataDir, limit: 30 });
    settings.write({ dailyRefresh: { lastRunAt: new Date().toISOString() } }, opts.dataDir);
    logger.info('app', 'daily-refresh-done', `每日刷新完成：${res.requests} 次请求 / 命中 ${res.updated} / 未出现 ${res.missing}`);
    if (typeof opts.onDone === 'function') opts.onDone(res);
    return { ran: true, result: res };
  } catch (err) {
    // 失败不写 lastRunAt，下一轮还会再试（但不会爆量：30 分钟一次）
    logger.warn('app', 'daily-refresh-fail', `每日刷新失败：${err.message}`);
    return { ran: false, reason: 'error', error: err.message };
  }
}

/**
 * 定时任务：到点就刷一次关注清单（任务形式）
 *
 * 只在**客户端运行中**生效，不注册系统计划任务。
 * @param {{core:object, dataDir?:string, busy?:boolean, now?:Date, onDone?:Function}} opts
 */
async function tickSchedule(opts = {}) {
  const now = opts.now || new Date();
  const cfg = settings.read(opts.dataDir);
  const watch = watchlist.list({ dataDir: opts.dataDir });
  const decision = settings.shouldRunSchedule(now, cfg, { busy: Boolean(opts.busy), watchCount: watch.count });

  if (!decision.run) return { ran: false, reason: decision.reason };

  logger.info('app', 'schedule-refresh-start', `定时刷新开始（${decision.slot}，关注 ${watch.count} 个）`);
  try {
    const res = await watchRefresh.refresh({ core: opts.core, dataDir: opts.dataDir, limit: 30 });
    const lastRuns = { ...(cfg.watchSchedule.lastRuns || {}), [decision.runKey]: new Date().toISOString() };
    // 记录这次的结果：全部成功 / 停在哪个平台（V3.1-8，健康条据此提示）
    const stopped = Object.entries(res.stoppedPlatforms || {});
    settings.write(
      {
        watchSchedule: { lastRuns },
        watch: {
          lastRefreshAt: new Date().toISOString(),
          lastOutcome: {
            at: new Date().toISOString(),
            auto: true,
            requests: res.requests,
            updated: res.updated,
            missing: res.missing,
            stoppedPlatforms: Object.fromEntries(stopped),
          },
        },
      },
      opts.dataDir
    );
    logger.info('app', 'schedule-refresh-done', `定时刷新完成：${res.requests} 次请求 / 命中 ${res.updated} / 未出现 ${res.missing}`);
    if (typeof opts.onDone === 'function') opts.onDone({ ...res, auto: true, slot: decision.slot });
    return { ran: true, slot: decision.slot, result: res };
  } catch (err) {
    // 失败不记 lastRuns，下一轮还会再试（5 分钟一次，不会爆量）
    logger.warn('app', 'schedule-refresh-fail', `定时刷新失败：${err.message}`);
    return { ran: false, reason: 'error', error: err.message };
  }
}

/**
 * 启动定时检查。返回 stop()
 * @param {{core:object, busy?:() => boolean, onDone?:Function}} opts
 */
function start(opts = {}) {
  let stopped = false;
  const run = async () => {
    if (stopped) return;
    try {
      await tick({ core: opts.core, busy: opts.busy ? opts.busy() : false, onDone: opts.onDone });
    } catch (err) {
      logger.warn('app', 'daily-refresh-tick-fail', `每日刷新检查异常：${err.message}`);
    }
  };
  // 定时任务（时间点）：每 5 分钟看一次，到点就刷
  const runSchedule = async () => {
    if (stopped) return;
    try {
      await tickSchedule({ core: opts.core, busy: opts.busy ? opts.busy() : false, onDone: opts.onDone });
    } catch (err) {
      logger.warn('app', 'schedule-tick-fail', `定时刷新检查异常：${err.message}`);
    }
  };

  // 启动 1 分钟后先跑一次（别和启动流程抢资源），之后每 30 分钟
  const first = setTimeout(() => void run(), 60 * 1000);
  const timer = setInterval(() => void run(), CHECK_INTERVAL_MS);
  const firstSchedule = setTimeout(() => void runSchedule(), 90 * 1000);
  const scheduleTimer = setInterval(() => void runSchedule(), SCHEDULE_TICK_MS);
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
    clearTimeout(firstSchedule);
    clearInterval(scheduleTimer);
  };
}

module.exports = { CHECK_INTERVAL_MS, SCHEDULE_TICK_MS, tick, tickSchedule, start };
