/**
 * 热门商品监听 · 服务层（读状态 / 跑一轮）
 *
 * `hot_watch.cjs` 是纯逻辑（不碰文件、不碰网络），这里负责：
 *   - 读写 `PATHS.DATA/hot/state.json`
 *   - 借主进程已经有的 fetchMany 跑一轮抓取（复用配额、守卫、限频，不另开通道）
 *
 * 为什么放在主进程：渲染进程没有文件系统权限，也不该自己起浏览器会话
 * （客户端持着 Chromium 的 Cookie 锁，另起进程会拿到空会话）。
 */
'use strict';

const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');
const hotWatch = require('./hot_watch.cjs');
const keywordLib = require('./keyword.cjs');
const logger = require('./logger.cjs');

const HOT_DIR = path.join(PATHS.DATA, 'hot');
const STATE_FILE = path.join(HOT_DIR, 'state.json');

/** 界面上默认抓哪些平台：都是公开站点，不需要登录 */
const DEFAULT_PLATFORMS = ['manmanbuy', 'gwdang'];

/** 一轮最多抓几个词（每词每平台 1 次请求） */
const MAX_KEYWORDS_PER_ROUND = 6;

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { version: hotWatch.STATE_VERSION, items: {}, rounds: [] };
  }
}

function writeState(state) {
  try {
    fs.mkdirSync(HOT_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    logger.warn('hot', 'write-fail', `热门监听状态写入失败：${err.message}`);
  }
}

/**
 * 出报告。days 默认 7 天。
 * 不联网、不花配额，界面每次进来都能刷。
 */
function report(opts = {}) {
  const state = readState();
  const rep = hotWatch.buildReport(state, {
    days: Number(opts.days) || 7,
    minDocFreq: opts.minDocFreq == null ? 2 : opts.minDocFreq,
    limit: Number(opts.limit) || 40,
    termLimit: Number(opts.termLimit) || 20,
    onlyLow: Boolean(opts.onlyLow),
  });
  // 给界面用：每条热门商品附带「去 1688 该怎么搜」
  //   ——不是原标题整段丢进去，而是品牌/品类/规格改写后的查询（见 docs/38 §4.4）
  // 同时把历史数据里的懒加载占位图清掉（旧数据是在修提取器之前抓的）
  const PLACEHOLDER = /gwdang\.com\/template\/|\/loading_|spacer|blank\.(?:gif|png)/i;
  rep.hot = (rep.hot || []).map((x) => {
    const q = keywordLib.queryOf(x.title, '');
    const image = x.image && !PLACEHOLDER.test(x.image) ? x.image : '';
    return { ...x, image, sourceQuery: q.query, sourceNoun: q.noun, sourceBrand: q.brand || null };
  });
  return rep;
}

/** 从热词报告里取种子词（没有就退回默认的常用词） */
function seedsFromReport(rep, limit) {
  const dict = (rep.terms || []).filter((t) => t.kind === 'dict' || t.docFreq >= 3);
  const words = dict.map((t) => t.term).slice(0, limit);
  return words.length ? words : ['毛绒公仔', '抱枕靠垫', '车载靠枕'];
}

/**
 * 跑一轮抓取。
 *
 * @param {object} opts { keywords?:string[], platforms?:string[], limit?:number, days?:number }
 * @param {(platforms:string[], keyword:string, limit:number)=>Promise<object>} fetchMany 主进程的 core.fetchMany
 * @param {(p:object)=>void} [onProgress]
 */
async function round(opts, fetchMany, onProgress) {
  if (typeof fetchMany !== 'function') throw new Error('缺少 fetchMany');

  const platforms = (opts.platforms && opts.platforms.length ? opts.platforms : DEFAULT_PLATFORMS).filter((p) =>
    DEFAULT_PLATFORMS.includes(p)
  );
  const limit = Number(opts.limit) || 30;

  let keywords = (opts.keywords || []).filter(Boolean);
  if (!keywords.length) {
    // 用上一轮提炼出来的热词继续深挖：这就是「自己会找词」的循环
    keywords = seedsFromReport(report({ days: Number(opts.days) || 14 }), MAX_KEYWORDS_PER_ROUND);
  }
  keywords = keywords.slice(0, MAX_KEYWORDS_PER_ROUND);

  let state = readState();
  const summary = { at: new Date().toISOString(), requests: 0, newItems: 0, priceDrops: 0, ok: 0, stopped: null, keywords };

  for (const kw of keywords) {
    for (const platform of platforms) {
      let result;
      try {
        result = await fetchMany([platform], kw, limit);
      } catch (err) {
        logger.warn('hot', 'fetch-fail', `热门监听抓取失败：${err.message}`, { platform, detail: { keyword: kw } });
        summary.stopped = 'error';
        summary.error = err.message;
        return summary;
      }
      const row = (result && result.results && result.results[0]) || {};
      const guard = row.guard && row.guard !== 'passed' ? row.guard : null;
      const applied = hotWatch.applyRound(state, {
        at: new Date().toISOString(),
        platform,
        keyword: kw,
        items: row.items || [],
      });
      state = applied.state;
      writeState(state);
      summary.requests += 1;
      summary.newItems += applied.newItems.length;
      summary.priceDrops += applied.priceDrops.length;
      if ((row.items || []).length) summary.ok += 1;
      if (onProgress) {
        onProgress({ keyword: kw, platform, count: (row.items || []).length, guard, newItems: applied.newItems.length });
      }

      // 撞风控就停：越打越紧，剩下的留到下一轮
      if (guard && ['verification', 'cooldown', 'quota', 'throttled'].includes(guard)) {
        summary.stopped = guard;
        summary.message = row.message || '';
        return summary;
      }
    }
  }

  return summary;
}

module.exports = { report, round, readState, STATE_FILE, DEFAULT_PLATFORMS, MAX_KEYWORDS_PER_ROUND };
