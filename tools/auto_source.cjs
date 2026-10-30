'use strict';

/**
 * 自动化找货 · 端到端
 *
 *   热门商品 / 热词  →  自动生成查询  →  1688 搜  →  打分  →  货源候选盘
 *
 * 这是「监听热点 → 自动提炼热词」之后缺的那一环。
 *
 * 三条边界（照 docs/36 §0 的结论来）：
 *   - **未核同款**：输出的「疑似同款」只是标题+规格的粗筛，人要看过才能进 matches.json；
 *   - **不碰批量图搜**：只走关键词，图搜（②组）仍然要人手动上传；
 *   - **配额优先**：1688 每小时 15 次，撞过验证降到 6 次。撞到 verification / quota
 *     立刻停，已抓到的落盘，重跑同一条命令续上。
 *
 * 用法：
 *   node tools/auto_source.cjs --from-hot --top 3 --dry-run      # 只看计划和要花的配额
 *   node tools/auto_source.cjs --from-hot --top 3                 # 真跑 3 个锚点
 *   node tools/auto_source.cjs --keywords 抱枕,腰靠 --top 2        # 直接从词找
 *   node tools/auto_source.cjs --report                           # 看上次的货盘
 *   node tools/auto_source.cjs --from-hot --top 5 --queries 2      # 每个锚点排 2 条查询（路线三）
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const hotWatch = require(path.join(ROOT, 'desktop', 'hot_watch.cjs'));
const sourcePlan = require(path.join(ROOT, 'desktop', 'source_plan.cjs'));

const DATA_DIR = process.env.WFQ_DATA_DIR ||
  path.join(process.env.APPDATA || path.join(require('os').homedir(), '.config'), 'wangfengqi-desktop', 'data');
const HOT_STATE = path.join(DATA_DIR, 'hot', 'state.json');
const OUT_DIR = path.join(DATA_DIR, 'sourcing');
const OUT_FILE = path.join(OUT_DIR, 'auto-source.json');
const ARM_FILE = path.join(OUT_DIR, 'arm-keyword.json');
const ARM_OUT = path.join(OUT_DIR, 'auto-source-arm.json');
const PORT_FILE = path.join(DATA_DIR, 'local_api.json');

// ───────────────────────── 参数 ─────────────────────────

function arg(name, fallback = null) {
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return process.argv.includes(`--${name}`) ? true : fallback;
}

const STOP_GUARDS = new Set(['verification', 'cooldown', 'quota', 'throttled']);
const BUSY_HINT = /已有任务在执行|排队中/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ───────────────────────── RPC ─────────────────────────

function rpc(action, params = {}, timeoutMs = 180000) {
  let endpoint;
  try {
    endpoint = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8'));
  } catch {
    throw new Error('桌面客户端没在运行（找不到 data/local_api.json）—— 先打开「望风起」再跑');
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

/** 客户端后台刷新会占队列，撞上就等一会儿重试 */
async function fetchWithBusyRetry(params, tries = 6, waitMs = 15000) {
  let lastErr = null;
  for (let i = 0; i < tries; i += 1) {
    try {
      return await rpc('fetch', params);
    } catch (err) {
      lastErr = err;
      if (!BUSY_HINT.test(err.message) || i === tries - 1) throw err;
      process.stdout.write(`\n    客户端忙，${Math.round(waitMs / 1000)} 秒后重试 … `);
      await sleep(waitMs);
    }
  }
  throw lastErr;
}

// ───────────────────────── 锚点 ─────────────────────────

function anchorsFromHot(top) {
  let state;
  try {
    state = JSON.parse(fs.readFileSync(HOT_STATE, 'utf8'));
  } catch {
    throw new Error('还没有热门商品数据 —— 先跑 node tools/hot_watch.cjs --round');
  }
  const rep = hotWatch.buildReport(state, { days: 14, minDocFreq: 2, limit: 200 });
  const anchors = sourcePlan.pickAnchors(rep.hot, { maxAnchors: top });
  if (!anchors.length) throw new Error('热门榜是空的 —— 先跑 node tools/hot_watch.cjs --round');
  return anchors;
}

// ───────────────────────── 离线回放 ①组的已有候选 ─────────────────────────

/**
 * 把 G2 ①组已经抓好的候选（arm-keyword.json）直接喂进打分器。
 *
 * 用途：不花一次配额就能看「三档分布」和「被否掉的原因」，
 * 在人工标注命中率之前，这是唯一能量化的读数。走同一条打分路径，
 * 所以它也是打分器改动后的回归手段。
 */
function replayArm() {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(ARM_FILE, 'utf8'));
  } catch {
    throw new Error(`找不到 ${ARM_FILE} —— 先跑 node tools/sourcing_experiment.cjs --arm keyword`);
  }
  const results = [];
  const anchors = [];
  for (const [id, s] of Object.entries(data.samples || {})) {
    const items = (s.items || []).filter((x) => x && x.title);
    const anchor = {
      id,
      platform: s.platform,
      itemId: s.itemId,
      title: s.title,
      price: null, // 样本表没记零售价，价格倍数会显示 —
      url: '',
      mall: '',
    };
    anchors.push({ ...anchor, queries: [s.keyword || ''] });
    results.push({ plan: { ...anchor, queryUsed: s.keyword || '' }, candidates: items });
  }
  const report = sourcePlan.summarize(results);
  report.mode = 'arm-replay';
  report.disclaimer = '未核同款：这里是把 G2 ①组已抓到的候选重放一遍打分结果，不是新抓的数据，也不是真同款标注。';
  fs.mkdirSync(OUT_DIR, { recursive: true });
  fs.writeFileSync(ARM_OUT, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

// ───────────────────────── 抓取 + 打分 ─────────────────────────

/** RPC 返回的是原始条目（id/title/price_text/url/image_url），这里自己归一 */
function normalizeCandidate(it, index) {
  const priceText = String(it.price_text || it.priceText || '');
  const m = priceText.match(/(\d+(?:\.\d+)?)/);
  return {
    platform: '1688',
    itemId: String(it.id == null ? '' : it.id),
    title: String(it.title || '').replace(/\s+/g, ' ').trim(),
    price: m ? Number(m[1]) : null,
    priceText,
    url: it.url || '',
    image: it.image_url || it.imageUrl || '',
    moq: it.moq || null,
    rankRaw: index + 1,
  };
}

function yuan(v) {
  return v == null ? '—' : `¥${v}`;
}

function printBoard(report, opts = {}) {
  const t = report.totals;
  console.log(`\n=== 货源候选盘（未核同款，非利润）===`);
  console.log(`${report.generatedAt} · 锚点 ${t.anchors} 个 · 疑似同款 ${t.likely} · 同类可替代 ${t.comparable} · 没找到 ${t.none} · 给出货源 ${t.sourcesOffered} 条`);
  const limit = opts.limit == null ? 10 : opts.limit;
  for (const row of report.rows.slice(0, limit)) {
    const a = row.anchor;
    console.log(`\n▸ [${row.tier}] "${a.title.slice(0, 40)}" ${yuan(a.price)} · 查询「${row.queryUsed}」· 候选 ${row.candidateCount}`);
    if (!row.sources.length) {
      console.log(`    没找到可信货源`);
      if (row.rejectedSample.length) {
        for (const r of row.rejectedSample) console.log(`    否掉：「${r.title.slice(0, 30)}」← ${r.conflicts.join('；')}`);
      }
      continue;
    }
    for (const s of row.sources) {
      const flags = [];
      if (s.needsImageCheck) flags.push('缺图证据');
      if (s.priceMultiple != null) flags.push(`${s.priceMultiple}倍`);
      console.log(
        `    ${yuan(s.price).padEnd(9)} 相似 ${(s.titleSim * 100).toFixed(0)}%  ${flags.join(' ').padEnd(14)} ${s.title.slice(0, 34)}`
      );
      if (s.url) console.log(`         ${s.url.slice(0, 96)}`);
    }
  }
  console.log(`\n${report.disclaimer}`);
}

async function runPlan(plan, opts = {}) {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const limit = Number(opts.limit) || 15;
  const groups = sourcePlan.groupByQuery(plan);
  const results = [];
  const stoppedReasons = [];
  // 每个查询的候选原文都留下来：没有它就没法复盘「为什么没找到」，
  // 也没法把同一批候选喂给人工核对台。
  const queriesLog = [];

  for (const group of groups) {
    process.stdout.write(`  「${group.query}」（${group.anchors.length} 个锚点）… `);
    let result;
    try {
      result = await fetchWithBusyRetry({ platforms: ['1688'], keyword: group.query, limit });
    } catch (err) {
      console.log(`失败：${err.message}`);
      stoppedReasons.push(`${group.query}:rpc-error`);
      for (const a of group.anchors) results.push({ plan: { ...a, queryUsed: group.query }, candidates: [] });
      break;
    }
    const row = (result && result.results && result.results[0]) || {};
    const raw = row.items || [];
    const guard = row.guard && row.guard !== 'passed' ? row.guard : null;
    const candidates = raw.map(normalizeCandidate).filter((c) => c.itemId && c.title);

    if (!candidates.length) {
      console.log(`0 条${guard ? `（${guard}）` : ''}`);
      for (const a of group.anchors) results.push({ plan: { ...a, queryUsed: group.query }, candidates: [] });
      if (guard && STOP_GUARDS.has(guard)) {
        stoppedReasons.push(`${group.query}:${guard}`);
        console.log(`
停下：${guard}${row.message ? ` —— ${row.message}` : ''}`);
        break;
      }
      continue;
    }

    // 一个查询的候选，给这一组里所有锚点各自打分
    console.log(`${candidates.length} 条`);
    queriesLog.push({ query: group.query, anchors: group.anchors.map((a) => a.id), candidates });
    for (const a of group.anchors) results.push({ plan: { ...a, queryUsed: group.query }, candidates });
  }

  // 按原始 plan 的顺序还原，报告读起来才顺
  const order = new Map(plan.map((p, i) => [p.id, i]));
  results.sort((a, b) => (order.get(a.plan.id) ?? 0) - (order.get(b.plan.id) ?? 0));

  const report = sourcePlan.summarize(results);
  report.stopped = stoppedReasons;
  report.requests = groups.length;
  report.queries = queriesLog;
  report.plan = plan.map((p) => ({ id: p.id, title: p.title, queries: p.queries }));
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
  return report;
}

// ───────────────────────── main ─────────────────────────

function readReport() {
  try {
    return JSON.parse(fs.readFileSync(OUT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

async function main() {
  const dry = Boolean(arg('dry-run', false));
  const doReport = Boolean(arg('report', false));
  const top = Number(arg('top', 0)) || 3;
  const queriesPerAnchor = Number(arg('queries', 0)) || 1;
  const keywordsArg = arg('keywords', null);

  if (arg('from-arm', false)) {
    const rep = replayArm();
    printBoard(rep, { limit: Number(arg('limit', 0)) || 25 });
    console.log(`
落在：${ARM_OUT}`);
    return;
  }

  if (doReport) {
    const rep = readReport();
    if (!rep) {
      console.error(`还没有货盘：${OUT_FILE} 不存在。先跑 node tools/auto_source.cjs --from-hot --top 3`);
      process.exit(2);
    }
    printBoard(rep, { limit: Number(arg('limit', 0)) || 10 });
    return;
  }

  let plan;
  if (keywordsArg && keywordsArg !== true) {
    const words = String(keywordsArg).split(',').map((s) => s.trim()).filter(Boolean).slice(0, top);
    plan = sourcePlan.planFromKeywords(words);
  } else {
    const anchors = anchorsFromHot(top);
    plan = sourcePlan.buildPlan(anchors, { queriesPerAnchor });
  }

  const groups = sourcePlan.groupByQuery(plan);
  console.log(
    `锚点 ${plan.length} 个 · 去重后 ${groups.length} 个查询 → ${groups.length} 次 1688 搜索（每小时 15 次，撞过验证降到 6 次）`
  );
  for (const g of groups) {
    console.log(`  「${g.query}」  ← ${g.anchors.length} 个锚点：${g.anchors.map((a) => a.title.slice(0, 18)).join(' / ')}`);
  }

  if (dry) {
    console.log('\nDryRun：没发请求。去掉 --dry-run 就真跑。');
    return;
  }

  const report = await runPlan(plan, { queriesPerAnchor, limit: Number(arg('limit-per-query', 0)) || 15 });
  printBoard(report);
  console.log(`\n落在：${OUT_FILE}`);
  if (report.stopped && report.stopped.length) {
    console.log(`本轮中止：${report.stopped.join(', ')}`);
  }
  console.log('下一步：人工核对（node tools/review_grouping_server.cjs --mode sourcing），确认过的会写进 matches.json');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
