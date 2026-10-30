'use strict';

/**
 * 热门商品监听 / 热点词提炼 · 命令行
 *
 * 三步：
 *   1. `--round`      用种子词抓一轮（慢慢买折扣频道 + 购物党），并入长期状态
 *   2. `--report`     出「最近的热门商品榜 + 自动提炼的热点词」
 *   3. `--emit-pack`  把热词写成词包，直接给找货流程用
 *
 * 为什么走本机 RPC 而不是自己起 electron：
 *   客户端持着 Chromium 的 Cookie 锁，另起进程会拿到空会话（见 desktop/local_api.cjs）。
 *   所以必须先打开「望风起」，这里只负责发指令和收结果。
 *
 * 配额：慢慢买 15 次/小时、购物党 20 次/小时（见 desktop/quota.cjs）。
 *   默认每轮最多 6 个词 × 2 个平台，撞到 verification / cooldown / quota 立刻停，
 *   绝不会重试着往下打 —— 越打越紧。
 *
 * 用法：
 *   node tools/hot_watch.cjs --report                    # 先看现有的（不需要客户端）
 *   node tools/hot_watch.cjs --round --limit-keywords 3   # 小跑一轮
 *   node tools/hot_watch.cjs --round                      # 按配置跑
 *   node tools/hot_watch.cjs --report --days 3
 *   node tools/hot_watch.cjs --emit-pack --id hot-1030    # 生成词包
 *   node tools/hot_watch.cjs --round --dry-run            # 只看会抓什么
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const hotWatch = require(path.join(ROOT, 'desktop', 'hot_watch.cjs'));
const keyword = require(path.join(ROOT, 'desktop', 'keyword.cjs'));

const DATA_DIR = process.env.WFQ_DATA_DIR ||
  path.join(process.env.APPDATA || path.join(require('os').homedir(), '.config'), 'wangfengqi-desktop', 'data');
const HOT_DIR = path.join(DATA_DIR, 'hot');
const ROUND_DIR = path.join(HOT_DIR, 'rounds');
const STATE_FILE = path.join(HOT_DIR, 'state.json');
const PORT_FILE = path.join(DATA_DIR, 'local_api.json');
const CONFIG_FILE = path.join(ROOT, 'config', 'hot-sources.json');
const PACK_DIR = path.join(ROOT, 'config', 'keyword-packs');

// ───────────────────────── 参数 ─────────────────────────

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return process.argv.includes(`--${name}`) ? true : fallback;
}

function loadConfig() {
  const raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
  return {
    platforms: raw.platforms || ['manmanbuy'],
    limitPerKeyword: raw.limitPerKeyword || 30,
    seedKeywords: raw.seedKeywords || [],
    report: raw.report || {},
    pack: raw.pack || {},
  };
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { version: hotWatch.STATE_VERSION, items: {}, rounds: [] };
  }
}

function writeState(state) {
  fs.mkdirSync(HOT_DIR, { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
}

// ───────────────────────── RPC ─────────────────────────

function rpc(action, params = {}, timeoutMs = 180000) {
  let endpoint;
  try {
    endpoint = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8'));
  } catch {
    throw new Error('桌面客户端没在运行（找不到 data/local_api.json）—— 先打开「望风起」再跑 --round');
  }
  const body = JSON.stringify({ action, params });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: endpoint.port,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFQ-Token': String(endpoint.token) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!payload || payload.ok !== true) reject(new Error((payload && payload.error) || 'RPC 失败'));
            else resolve(payload.result);
          } catch (e) {
            reject(new Error(`RPC 返回了非 JSON：${e.message}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('RPC 超时')));
    req.write(body);
    req.end();
  });
}

// ───────────────────────── 一轮抓取 ─────────────────────────

const STOP_GUARDS = new Set(['verification', 'cooldown', 'quota', 'throttled']);

/**
 * 客户端自己会定时刷新关注清单，这时提交抓取会报「已有任务在执行」。
 * 这是暂时忙，不是失败 —— 等一会儿重试，别把它当成错误终止整轮。
 */
const BUSY_HINT = /已有任务在执行|排队中/;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchWithBusyRetry(params, opts = {}) {
  const tries = opts.tries == null ? 6 : opts.tries;
  const waitMs = opts.waitMs == null ? 15000 : opts.waitMs;
  let lastErr = null;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await rpc('fetch', params);
    } catch (err) {
      lastErr = err;
      if (!BUSY_HINT.test(err.message)) throw err;
      if (i === tries - 1) break;
      process.stdout.write(`\n    客户端忙（${err.message.slice(0, 24)}…），${Math.round(waitMs / 1000)} 秒后重试 … `);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

async function runRound(cfg, opts = {}) {
  const limitKeywords = Number(opts.limitKeywords) || cfg.seedKeywords.length;
  const seeds = cfg.seedKeywords.slice(0, limitKeywords);
  const platforms = opts.platforms && opts.platforms.length ? opts.platforms : cfg.platforms;

  if (opts.dryRun) {
    console.log(`会抓 ${platforms.length} 个平台 × ${seeds.length} 个种子词：`);
    for (const p of platforms) console.log(`  ${p}: ${seeds.map((s) => `「${s}」`).join(' ')}`);
    console.log(`每词限 ${cfg.limitPerKeyword} 条；撞到验证/冷却/配额会立刻停。`);
    return { stopped: 'dry-run' };
  }

  let state = readState();
  fs.mkdirSync(ROUND_DIR, { recursive: true });
  const summary = { at: new Date().toISOString(), rounds: 0, newItems: 0, priceDrops: 0, stopped: null };

  for (const keywordText of seeds) {
    for (const platform of platforms) {
      process.stdout.write(`  ${platform} 「${keywordText}」 … `);
      let result;
      try {
        result = await fetchWithBusyRetry({ platforms: [platform], keyword: keywordText, limit: cfg.limitPerKeyword });
      } catch (err) {
        console.log(`失败：${err.message}`);
        summary.stopped = 'rpc-error';
        return summary;
      }

      const row = (result && result.results && result.results[0]) || {};
      const items = row.items || [];
      const guard = row.guard && row.guard !== 'passed' ? row.guard : null;

      if (!items.length) {
        console.log(`0 条${guard ? `（${guard}）` : ''}`);
        // 单条失败不覆盖好数据；但撞到风控守卫就别继续打了
        if (guard && STOP_GUARDS.has(guard)) {
          console.log(`\n停在 ${platform}：${guard}${row.message ? ` —— ${row.message}` : ''}`);
          summary.stopped = guard;
          return summary;
        }
        continue;
      }

      const applied = hotWatch.applyRound(state, {
        at: new Date().toISOString(),
        platform,
        keyword: keywordText,
        items,
      });
      state = applied.state;
      summary.rounds += 1;
      summary.newItems += applied.newItems.length;
      summary.priceDrops += applied.priceDrops.length;
      console.log(`${items.length} 条，新 ${applied.newItems.length}，降价 ${applied.priceDrops.length}`);

      // 每轮落盘，中途被打断也不丢
      writeState(state);
      fs.writeFileSync(
        path.join(ROUND_DIR, `${new Date().toISOString().replace(/[:.]/g, '-')}-${platform}.json`),
        JSON.stringify({ platform, keyword: keywordText, at: new Date().toISOString(), items }, null, 2),
        'utf8'
      );
    }
  }

  writeState(state);
  return summary;
}

// ───────────────────────── 重放历史轮次 ─────────────────────────

/**
 * 用已经落盘的轮次重建状态。
 *
 * 为什么需要：清洗规则（推荐位过滤、价格口径、折扣判定）会变，
 * 一变就得重新 ingest。重放本地文件不用再花一次配额，也不会让 1688/慢慢买多挨一轮风控。
 */
function rebuildFromRounds() {
  if (!fs.existsSync(ROUND_DIR)) {
    console.log('没有 rounds 目录，无从重放。');
    return null;
  }
  const files = fs.readdirSync(ROUND_DIR).filter((f) => f.endsWith('.json')).sort();
  let state = null;
  let applied = 0;
  for (const f of files) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(ROUND_DIR, f), 'utf8'));
    } catch {
      console.log(`  跳过（读不动）：${f}`);
      continue;
    }
    state = hotWatch.applyRound(state, {
      at: payload.at,
      platform: payload.platform,
      keyword: payload.keyword,
      items: payload.items || [],
    }).state;
    applied += 1;
  }
  writeState(state || { version: hotWatch.STATE_VERSION, items: {}, rounds: [] });
  console.log(`重放 ${applied} 个轮次文件 → 状态库 ${Object.keys((state && state.items) || {}).length} 条商品`);
  return state;
}

// ───────────────────────── 报告 ─────────────────────────

function printReport(cfg, overrides = {}) {
  const state = readState();
  const rep = hotWatch.buildReport(state, {
    days: Number(overrides.days) || cfg.report.days || 7,
    minDocFreq: cfg.report.minDocFreq == null ? 2 : cfg.report.minDocFreq,
    limit: Number(overrides.limit) || cfg.report.limit || 40,
    termLimit: cfg.report.termLimit || 20,
    onlyLow: Boolean(overrides.onlyLow),
  });

  const pct = (v) => (v == null ? '—' : `${(v * 100).toFixed(0)}%`);
  const yuan = (v) => (v == null ? '—' : `¥${v}`);
  const compact = (n) => (n >= 1e4 ? `${(n / 1e4).toFixed(0)}万` : String(n));

  console.log(`\n=== 最近 ${rep.windowDays} 天的热门商品 ===`);
  console.log(`收录 ${rep.totals.items} 条 / 窗口内 ${rep.totals.recent} 条 / 其中新出现 ${rep.totals.newInWindow} 条 / 抓取轮次 ${rep.totals.rounds}`);
  if (!rep.hot.length) {
    console.log('（还没有数据：先打开客户端跑一次 --round）');
  } else {
    console.log('');
    console.log('热度   新 信号 评论    平台        标价      到手      商城          标题');
    for (const x of rep.hot.slice(0, 20)) {
      const tags = [];
      if (x.historicalLow) tags.push('新低');
      if (x.discount != null) tags.push(pct(x.discount));
      if ((x.keywordHits || 1) > 1) tags.push(`${x.keywordHits}词`);
      console.log(
        [
          String(x.hotScore).padEnd(5),
          x.isNew ? '★' : ' ',
          (tags.join('/') || '—').padEnd(5),
          (x.reviewCount == null ? '—' : compact(x.reviewCount)).padEnd(6),
          String(x.platform).padEnd(10),
          yuan(x.price).padEnd(9),
          yuan(x.handPrice).padEnd(9),
          String(x.mall || '—').slice(0, 12).padEnd(13),
          x.title.slice(0, 32),
        ].join(' ')
      );
    }
  }

  console.log(`\n=== 自动提炼的热点词（覆盖 ≥${cfg.report.minDocFreq || 2} 条商品）===`);
  if (!rep.terms.length) console.log('（暂无）');
  for (const t of rep.terms) {
    console.log(`  ${String(t.term).padEnd(10)} 覆盖 ${String(t.docFreq).padEnd(3)} 分 ${String(t.score).padEnd(5)} ${t.kind === 'dict' ? '词表' : '后缀'}  例：${t.examples[0] || ''}`);
  }

  if (rep.attributes.length) {
    console.log('\n=== 场景 / 材质标签 ===');
    console.log('  ' + rep.attributes.map((a) => `${a.term}(${a.docFreq})`).join('  '));
  }

  return rep;
}

// ───────────────────────── 词包 ─────────────────────────

function emitPack(cfg, rep, opts = {}) {
  const id = opts.id && opts.id !== true ? String(opts.id) : `hot-${new Date(rep.generatedAt).toISOString().slice(0, 10)}`;
  const pack = hotWatch.packFromReport(rep, {
    id,
    theme: opts.theme && opts.theme !== true ? String(opts.theme) : undefined,
    minDocFreq: cfg.pack.minDocFreq == null ? 2 : cfg.pack.minDocFreq,
    maxKeywords: cfg.pack.maxKeywords || 20,
    minGroups: cfg.pack.minGroups || 10,
  });
  if (!pack.keywords.length) {
    console.log('\n词包没生成：热词表是空的。先跑 --round 攒点数据。');
    return null;
  }
  fs.mkdirSync(PACK_DIR, { recursive: true });
  const target = path.join(PACK_DIR, `${pack.id}.json`);
  if (fs.existsSync(target) && !opts.force) {
    console.log(`\n${target} 已存在，没覆盖（要覆盖加 --force）`);
    return null;
  }
  fs.writeFileSync(target, JSON.stringify(pack, null, 2) + '\n', 'utf8');
  console.log(`\n词包已写入：${target}`);
  console.log(`  ${pack.keywords.length} 个词：${pack.keywords.join('、')}`);
  console.log(`  下一步：把它作为词包跑找货（或先 node tools/sourcing_experiment.cjs --dry-keywords 看查询）`);
  return pack;
}

// ───────────────────────── main ─────────────────────────

async function main() {
  const cfg = loadConfig();
  const doRound = Boolean(arg('round', false));
  const doReport = Boolean(arg('report', false)) || !doRound;
  const doPack = Boolean(arg('emit-pack', false));
  const doRebuild = Boolean(arg('rebuild', false));

  if (!cfg.seedKeywords.length) {
    console.error('config/hot-sources.json 里没有 seedKeywords，先填几个种子词。');
    process.exit(2);
  }

  console.log(`种子词 ${cfg.seedKeywords.length} 个 · 平台 ${cfg.platforms.join('/')} · 数据目录 ${HOT_DIR}`);
  console.log(`热词表共 ${keyword.ALL_NOUNS.length} 个品类词（含这轮补的抱枕/靠垫/腰靠/头枕）`);

  if (doRebuild) rebuildFromRounds();

  let rep = null;
  if (doRound) {
    const summary = await runRound(cfg, {
      dryRun: Boolean(arg('dry-run', false)),
      limitKeywords: arg('limit-keywords', 0),
      platforms: arg('platforms') ? String(arg('platforms')).split(',').map((s) => s.trim()) : null,
    });
    if (summary && summary.stopped && summary.stopped !== 'dry-run') {
      console.log(`\n本轮中止：${summary.stopped}。已抓到的都落盘了，处理完再跑一次上面的命令续上。`);
    }
    if (arg('dry-run', false)) return;
    console.log(`\n本轮完成：${summary.rounds} 次抓取，新 ${summary.newItems}，降价 ${summary.priceDrops}`);
  }

  if (doReport || doPack) {
    rep = printReport(cfg, {
      days: arg('days', null),
      limit: arg('limit', null),
      onlyLow: Boolean(arg('only-low', false)),
    });
  }
  if (doPack && rep) emitPack(cfg, rep, { id: arg('id', null), theme: arg('theme', null), force: Boolean(arg('force', false)) });
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
