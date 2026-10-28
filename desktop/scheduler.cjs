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
  // 启动 1 分钟后先跑一次（别和启动流程抢资源），之后每 30 分钟
  const first = setTimeout(() => void run(), 60 * 1000);
  const timer = setInterval(() => void run(), CHECK_INTERVAL_MS);
  return () => {
    stopped = true;
    clearTimeout(first);
    clearInterval(timer);
  };
}

module.exports = { CHECK_INTERVAL_MS, tick, start };
