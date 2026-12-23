#!/usr/bin/env electron
/**
 * 望风起命令行（与桌面界面共用 core.cjs，不存在第二份逻辑）
 *
 * 用法（必须用 electron 运行，因为需要内置浏览器会话与指纹环境）：
 *   npx electron cli.cjs <command> [options]
 *   start_cli.bat <command> [options]
 *
 * 命令：
 *   platforms                     平台清单：哪些已接提取器、是否需登录
 *   login-state                   各平台登录态（Cookie 数、凭证）
 *   audit [--platform <id>]       指纹自检（隔离沙箱，不联网）
 *   fetch --keyword <词> [--platforms 1688,gwdang] [--limit 15] [--serial]
 *   lowest --keyword <词> [--platforms …] [--limit 15]     只看历史新低
 *   state --platform <id>         拉取状态（是否卡验证、冷却剩余）
 *   logs [--level warn] [--platform id] [--limit 50]
 *   open --platform <id>          打开内置视窗（登录 / 过验证）
 *
 * 通用：
 *   --format text|table|md|json   输出格式（fetch / lowest）
 *   --no-color                    关闭 ANSI 颜色（管道默认关）
 *   --save <path>                 同时落盘
 *   --json                        等价于 --format json
 *   --in-process                  不使用已运行客户端的 RPC，自己起核心
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { app } = require('electron');

// 统一 userData：必须与 main.cjs 一致，否则 CLI 与界面看到两套 Cookie
const PATHS = require('./paths.cjs');

// 老版本把状态写在程序目录里；打包后那地方只读，首次运行搬到用户目录
try {
  const migrated = PATHS.migrateLegacyData();
  if (migrated.migrated) console.error(`[wfq] 已迁移 ${migrated.copied} 个数据文件到 ${migrated.to}`);
} catch {
  /* 迁移失败不阻断启动 */
}
app.setPath('userData', PATHS.USER_DATA);

const render = require('./cli_render.cjs');
const matchStore = require('./matches.cjs');
const watchlist = require('./watchlist.cjs');
const sourceStore = require('./sources.cjs');
const exporters = require('./export.cjs');

const argv = process.argv.slice(2);

// 注意：不要用 --target —— Chromium 自己认这个开关，命令行里出现 `--target <值>`
// 之后的所有参数都会被它吃掉，Electron 连脚本都不加载（模块顶层都不执行）。
const VALUE_FLAGS = new Set(['source', 'tgt', 'item-id', 'note', 'reason', 'mode', 'out-dir', 'keyword', 'platforms', 'limit', 'level', 'platform', 'format', 'save', 'sort', 'top', 'id', 'detail-top', 'set']);

function flag(name, fallback = null) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function has(name) {
  return argv.includes('--' + name);
}

/**
 * 两段式命令：`watch list` → `watch-list`，`watch refresh` → `watch-refresh`。
 * 只对已知的两段式前缀生效，避免把其他命令的参数吃掉。
 */
const TWO_WORD = { watch: { list: 'watch-list', refresh: 'watch-refresh', estimate: 'watch-estimate' }, promo: { report: 'promo-report' } };

/** 取第一个非旗标、且不是旗标值的参数作为命令 */
function command() {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      if (VALUE_FLAGS.has(a.slice(2))) i++; // 跳过该旗标的值
      continue;
    }
    return a;
  }
  return 'help';
}

/** 客户端没开时，直接在本进程跑核心 */
async function invokeLocal(core, action, params = {}) {
  switch (action) {
    case 'ping':
      return { ok: true, chromium: core.chromiumVersion() };
    case 'platform-list':
      return core.listPlatforms();
    case 'login-state':
      return core.loginState();
    case 'env-audit':
      return core.envAudit(params.platform || null);
    case 'fetch':
      return core.fetchMany(params.platforms || [], params.keyword, params.limit || 15, {
        serial: Boolean(params.serial),
        sort: params.sort,
        top: params.top,
      });
    case 'lowest':
      return core.fetchLowest(params.platforms || [], params.keyword, params.limit || 15, {
        sort: params.sort,
        top: params.top,
      });
    case 'capture-image-search':
      return core.captureImageSearch(params.platform || '1688');
    case 'dropship-get':
      return core.getDropship(params.offerId);
    case 'dropship-refresh':
      return core.fetchDropship(params.offerId, { force: true });
    case 'fetch-state':
      return core.fetchState(params.platform);
    case 'logs':
      return core.logs.query({
        level: params.level || '',
        platform: params.platform || '',
        limit: params.limit || 100,
      });
    case 'compare':
      return core.compareProducts({
        platforms: params.platforms || [],
        keyword: params.keyword,
        limit: params.limit,
        detailTop: params.detailTop,
        assumptions: params.assumptions,
      });
    case 'history-list':
      return core.listSearches({ limit: params.limit, keyword: params.keyword });
    case 'history-get':
      return core.getSearch(params.id);
    case 'history-delete':
      return core.deleteSearch(params.id);
    case 'logs-path':
      return core.logs.path();
    case 'promo-report': {
      const promo = require('./promo.cjs');
      const history = require('./price_history.cjs');
      const watch = require('./watchlist.cjs');
      const loaded = promo.loadRules();
      const now = new Date();
      const active = promo.activeRules(loaded.rules, now.toISOString());
      const rows = [];
      for (const it of watch.list().items) {
        const points = history.series(it.platform, it.itemId);
        const st = history.seriesStats(it.platform, it.itemId);
        const priced = points.filter((p) => typeof p.comparablePrice === 'number');
        const cur = priced.length ? priced[priced.length - 1].comparablePrice : null;
        const position = typeof st.min === 'number' && typeof st.max === 'number' && cur != null && st.max > st.min ? (cur - st.min) / (st.max - st.min) : null;
        const estimate = promo.applyRules(cur, promo.activeRules(loaded.rules, now.toISOString(), it.platform));
        const score = promo.scoreCandidate({
          pricePosition: position,
          sampleDays: st.days,
          daysSinceSample: st.lastAt ? Math.round((now.getTime() - new Date(st.lastAt).getTime()) / 86400000) : null,
        });
        rows.push({
          key: it.key,
          title: it.title,
          platform: it.platform,
          current: cur,
          days: st.days,
          estimated: estimate.finalPrice,
          breakdown: estimate.breakdown,
          score,
        });
      }
      rows.sort((a, b) => b.score.score - a.score.score);
      return {
        view: 'promo-report',
        generatedAt: now.toISOString(),
        rulesFile: loaded.path,
        rulesCount: loaded.rules.length,
        activeRules: active.map((r) => ({ id: r.id, name: r.name, type: r.type })),
        candidates: rows,
      };
    }
    case 'watch-list':
      return { view: 'watch-list', ...watchlist.list() };
    case 'watch-refresh': {
      const mod = require('./watch_refresh.cjs');
      const res = await mod.refresh({
        core,
        limit: params.limit,
        onProgress: (p) => console.error(`[wfq] ${p.platform} · ${p.keyword} · ${p.items} 个关注项`),
      });
      return { view: 'watch-refresh', ...res };
    }
    case 'watch-estimate': {
      const mod = require('./watch_refresh.cjs');
      return { view: 'watch-estimate', ...mod.estimate() };
    }
    default:
      throw new Error('未知动作：' + action);
  }
}

function usage() {
  const lines = [
    '望风起 CLI（与桌面界面共用同一核心）',
    '',
    '  npx electron cli.cjs platforms',
    '  npx electron cli.cjs login-state',
    '  npx electron cli.cjs audit [--platform 1688] [--verbose]',
    '  npx electron cli.cjs fetch --keyword 保温杯 [--platforms 1688,gwdang] [--limit 15]',
    '      --sort price-asc|price-desc|sales|default   --top 10   （按平台各自排序，默认价格升序）',
    '',
    '  ── 智能比价（三步，顺序固定）──',
    '  ⚠ 推荐用 Python 入口：python -m wangfengqi platform <子命令>',
    '    （-m wangfengqi 与下面的 npx electron cli.cjs 是同一套核心；Python 侧已处理',
    '      Electron 会吃掉某些参数的问题，参数随便排都不会失效）',
    '  npx electron cli.cjs collect --keyword 抽水器 [--platforms 1688,jd] [--limit 12] [--detail-top 3]',
    '  npx electron cli.cjs collect --id <历史id>            （复用搜索历史，不重新拉列表）',
    '      第 1 步：只拉候选，不做任何同款判断（结果落盘，供第 3 步复用）',
    '  npx electron cli.cjs sources',
    '  npx electron cli.cjs mark   --platform 1688 --item-id 1069730314007',
    '  npx electron cli.cjs mark   --platform taobao --item-id 123 --mode stock   # 零售当进货（仅自备货）',
    '  npx electron cli.cjs unmark --platform 1688 --item-id 1069730314007',
    '  npx electron cli.cjs dropship --item-id 1069730314007 [--refresh]   # 代发口径（代发价/包邮/重量尺寸）',
    '  npx electron cli.cjs capture-image-search --sample S01   # 只读：抓当前 1688 图搜结果页（要人先手动上传图）',
    '      第 2 步：人工指定货源（可以是任意平台，含另一个 1688 offer）',
    '  npx electron cli.cjs matches',
    '      第 2 步：勾选同款对比项 / 否决；确认过的会记住，下次同 SKU 自动命中',
    '',
    '  ── 以下两个是内部接口，不建议直接调用 ──',
    '  npx electron cli.cjs confirm --source 1688:1069730314007 --tgt jd:100281711627',
    '  npx electron cli.cjs reject  --source 1688:1069730314007 --tgt jd:100281711627',
    '      为什么：Electron/Chromium 会吃掉部分开关后的参数。实测命令行里出现',
    '      `--target <值>` 之后的所有参数会消失，主进程连脚本都不加载（exit 127 无输出）。',
    '      所以这组旗标改成了 --tgt，且只保证最短形式可用。',
    '      请改用：python -m wangfengqi platform confirm --source 1688:1069... --target jd:1002...',
    '  npx electron cli.cjs compare-confirmed [--mode dropship|stock] [--format text|table|json] [--export] [--out-dir DIR]',
    '      第 3 步：只对人工确认过的配对核算（未核对的不参与）',
    '',
    '  ── 快速看行情（自动分组，不涉及人工确认）──',
    '  npx electron cli.cjs compare --keyword 抽水器 [--platforms …] [--detail-top 3] [--format text|table|share|md|json]',
    '  npx electron cli.cjs lowest --keyword 保温杯 [--platforms 1688,gwdang]',
    '  npx electron cli.cjs history [--limit 30] [--keyword 保温杯]',
    '  npx electron cli.cjs show --id <历史id> [--refetch] [--lowest]',
    '  npx electron cli.cjs quota                 # 各平台本小时剩余配额',
    '  npx electron cli.cjs quota --set 1688.search=20,jd.detail=default   # 改每小时上限',
    '  npx electron cli.cjs quota --reset         # 上限全部恢复默认',
    '  npx electron cli.cjs window-diag           # 内置视窗是否可见/被压/最小化',
    '  npx electron cli.cjs state --platform gwdang',
    '  npx electron cli.cjs logs [--level warn] [--platform gwdang] [--limit 50]',
    '  npx electron cli.cjs open --platform 1688',
    '',
    '输出格式：--format text|table|md|share|json   颜色：--no-color   落盘：--save out.md',
    '复制到剪贴板：--copy（可直接分享给他人）',
    '退出码：0 有推荐 / 2 只有可行 / 3 全没空间 / 4 没归组或没候选 / 6 已有任务在跑',
  ];
  console.log(lines.join('\n'));
}

/** 平台/登录态/审计/日志这类纯文本输出 */
function printPlatforms(rows) {
  console.log('平台清单：');
  for (const p of rows) {
    const tag = p.hasExtractor ? '可拉取' : '未接提取器';
    const need = p.needLogin ? '需登录' : '公开源';
    console.log(`  ${p.id.padEnd(10)} ${String(p.name).padEnd(12)} ${tag.padEnd(10)} ${need}`);
  }
}

function printLogin(rows) {
  console.log('平台登录态：');
  for (const p of rows) {
    const flagText = p.loggedIn === null ? '—' : p.loggedIn ? '已登录' : '未登录';
    const hits = (p.loginHits || []).join(', ') || '-';
    console.log(
      `  ${String(p.name).padEnd(12)} Cookie ${String(p.cookieCount).padStart(3)}  ${flagText.padEnd(6)}  ${hits}`
    );
  }
}

// ───────────────────────── 单实例锁 + 强制退出 ─────────────────────────

/**
 * CLI 锁。
 *
 * 每次 CLI 都会起一个独立 Electron 进程。多个进程同时抓同一批平台，
 * 既会撞浏览器会话目录的文件锁（表现为「卡住」），又会让请求密度翻倍触发限频。
 * 这里用 pid 文件做互斥：已有任务时直接报错，而不是默默排队。
 */
const CLI_LOCK_PATH = path.join(PATHS.DATA, 'cli.lock');

function readLock() {
  try {
    const raw = JSON.parse(fs.readFileSync(CLI_LOCK_PATH, 'utf8'));
    return raw && raw.pid ? raw : null;
  } catch {
    return null;
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function acquireLock(command) {
  const existing = readLock();
  if (existing && existing.pid !== process.pid && isAlive(existing.pid)) {
    const age = Math.round((Date.now() - (existing.startedAt || 0)) / 1000);
    const who = existing.command ? '（' + existing.command + '，已 ' + age + ' 秒）' : '';
    const err = new Error(
      '已有 CLI 任务在运行' + who + '，pid ' + existing.pid + '。请等它结束，或结束该进程后重试。'
    );
    err.code = 'WFQ_CLI_BUSY';
    throw err;
  }
  try {
    fs.mkdirSync(path.dirname(CLI_LOCK_PATH), { recursive: true });
    fs.writeFileSync(
      CLI_LOCK_PATH,
      JSON.stringify({ pid: process.pid, startedAt: Date.now(), command }, null, 2),
      'utf8'
    );
  } catch {
    /* 锁写不进去不阻断主流程 */
  }
}

function releaseLock() {
  const existing = readLock();
  if (existing && existing.pid === process.pid) {
    try {
      fs.unlinkSync(CLI_LOCK_PATH);
    } catch {
      /* ignore */
    }
  }
}

/**
 * 强制退出。
 *
 * 只设 process.exitCode 不够：Electron 主进程有自己的事件循环（隐藏窗口、定时器），
 * 不会自己结束 —— 之前几次中断就留下了一堆僵尸进程在后台继续抓页面。
 */
let exiting = false;
function hardExit(code) {
  if (exiting) return;
  exiting = true;
  process.exitCode = code;
  releaseLock();
  // 不要先调 app.quit()：它会立刻以 0 退出，抢在定时器前面把真实退出码吃掉。
  // 留一点时间给 stdout flush，再用 app.exit(码) 带码退出。
  setTimeout(() => {
    try {
      app.exit(code);
    } catch {
      process.exit(code);
    }
  }, 150);
}

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const core = require('./core.cjs');
  const localApi = require('./local_api.cjs');
  const cmd = command();

  try {
    acquireLock(argv.join(' '));
  } catch (err) {
    console.error('错误：', err.message);
    process.exit(6);
  }

  if (has('verbose')) console.log('userData:', app.getPath('userData'));

  // 客户端在跑的时候优先走本机 RPC：用的是同一份已登录会话
  const viaRpc = !has('in-process') && (await localApi.isAvailable());
  if (has('verbose')) console.log('会话来源:', viaRpc ? '本机 RPC（客户端在运行）' : '本进程内启动');

  const call = (action, params) => (viaRpc ? localApi.call(action, params) : invokeLocal(core, action, params));

  const format = String(flag('format', has('json') ? 'json' : 'text'));
  const color = !has('no-color') && !process.env.NO_COLOR && process.stdout.isTTY === true;

  const emitPayload = (payload, { exitCodes = true } = {}) => {
    const output = render.render(payload, { format, color });
    const savePath = flag('save');
    if (savePath && savePath !== true) {
      require('fs').writeFileSync(String(savePath), output, 'utf8');
      process.stderr.write('已保存到 ' + savePath + '\n');
    }
    process.stdout.write(output + '\n');
    if (!exitCodes) return;
    const results = payload.results || [];
    const okCount = results.filter((r) => r.ok).length;
    process.exitCode = okCount === results.length ? 0 : okCount === 0 ? 3 : 2;
  };

  try {
    if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
      usage();
      core.closeAllWindows();
      return app.quit();
    }

    if (cmd === 'platforms') {
      printPlatforms(await call('platform-list'));
    } else if (cmd === 'login-state') {
      printLogin(await call('login-state'));
    } else if (cmd === 'audit') {
      const platformId = flag('platform') === true ? null : flag('platform');
      const r = await call('env-audit', { platform: platformId });
      if (format === 'json') {
        console.log(JSON.stringify(r, null, 2));
      } else {
        const issues = r.issues || [];
        console.log(`环境自检（Chromium ${r.chromium}，来源 ${r.source}）`);
        if (issues.length) {
          console.log(`  发现 ${issues.length} 处差异：`);
          for (const item of issues) console.log('   -', item);
        } else {
          console.log('  通过：未发现 Electron 痕迹');
        }
        if (has('verbose')) console.log(JSON.stringify(r.probe || {}, null, 2));
      }
    } else if (cmd === 'fetch' || cmd === 'lowest') {
      const keyword = flag('keyword');
      if (!keyword || keyword === true) throw new Error('缺少 --keyword');
      const raw = flag('platforms');
      const platforms =
        raw && raw !== true ? String(raw).split(',').map((x) => x.trim()).filter(Boolean) : [];
      const limit = Number(flag('limit', 15)) || 15;

      // 默认按价格从低到高（与界面一致）
      const sort = flag('sort') && flag('sort') !== true ? String(flag('sort')) : 'price-asc';
      const top = Number(flag('top', 0)) || 0;
      const payload =
        cmd === 'lowest'
          ? await call('lowest', { platforms, keyword: String(keyword), limit, sort, top })
          : await call('fetch', { platforms, keyword: String(keyword), limit, serial: has('serial'), sort, top });

      if (cmd === 'lowest') {
        // 新低视图：一条都没搜到也算失败，方便脚本判断
        const hit = (payload.results || []).reduce((n, r) => n + ((r.shaped || []).length), 0);
        emitPayload(payload, { exitCodes: false });
        process.exitCode = hit > 0 ? 0 : 3;
      } else {
        emitPayload(payload);
      }
    } else if (cmd === 'history') {
      const rows = await call('history-list', {
        limit: Number(flag('limit', 30)) || 30,
        keyword: flag('keyword') && flag('keyword') !== true ? String(flag('keyword')) : '',
      });
      if (format === 'json') {
        console.log(JSON.stringify(rows, null, 2));
      } else if (!rows.length) {
        console.log('还没有搜索历史。跑一次 fetch 就会记录下来。');
      } else {
        console.log('最近搜索：');
        const head = ['时间', '关键词', '平台', '条数', 'id'];
        for (const r of rows) {
          const t = new Date(r.observedAt).toLocaleString('zh-CN', { hour12: false });
          const plat = (r.platforms || []).join(',');
          const mode = r.mode === 'lowest' ? '（新低）' : '';
          console.log(`  ${t}  ${String(r.keyword).padEnd(14)} ${plat.padEnd(28)} ${String(r.totalCount).padStart(4)} 条${mode}  ${r.id}`);
        }
        console.log('\n回看某次结果：cli.cjs show --id <id>');
        console.log('一键重搜：    cli.cjs show --id <id> --refetch');
      }
    } else if (cmd === 'show') {
      const id = flag('id');
      if (!id || id === true) throw new Error('缺少 --id（先用 history 看列表）');
      const payload = await call('history-get', { id: String(id) });

      if (has('refetch')) {
        const sort = flag('sort') && flag('sort') !== true ? String(flag('sort')) : 'price-asc';
        const top = Number(flag('top', 0)) || 0;
        const key = has('lowest') ? 'lowest' : 'fetch';
        const fresh = await call(key, {
          platforms: payload.platforms || [],
          keyword: payload.keyword,
          limit: 15,
          sort,
          top,
        });
        emitPayload(fresh);
      } else {
        emitPayload(payload);
      }
    } else if (cmd === 'compare') {
      const rawKeyword = flag('keyword');
      const historyFlag = flag('id') && flag('id') !== true ? String(flag('id')) : null;
      if ((!rawKeyword || rawKeyword === true) && !historyFlag) {
        throw new Error('缺少 --keyword（或用 --id <历史记录> 复用一次搜索）');
      }
      const keyword = rawKeyword && rawKeyword !== true ? rawKeyword : historyFlag;
      const raw = flag('platforms');
      const platforms = raw && raw !== true ? String(raw).split(',').map((x) => x.trim()).filter(Boolean) : [];
      const limit = Number(flag('limit', 20)) || 20;
      const detailTop = Number(flag('detail-top', 3)) || 3;
      const format = String(flag('format', 'text'));
      // 默认按一件代发算（本产品的主要业务形态）；要囤货口径传 --mode stock
      const mode = flag('mode') && flag('mode') !== true ? String(flag('mode')) : 'dropship';

      // 比价可能在等 1688 的 20 秒间隔，进度打到 stderr，避免用户以为卡死
      process.stderr.write('开始比价（货源会逐条取详情，每条可能要等 20 秒）…\n');
      let progressTimer = null;
      let lastMessage = '';
      if (viaRpc) {
        progressTimer = setInterval(async () => {
          try {
            const p = await localApi.call('compare-progress', {}, 5000);
            if (p && p.message && p.message !== lastMessage) {
              lastMessage = p.message;
              process.stderr.write('  · ' + p.message + '\n');
            }
          } catch { /* ignore */ }
        }, 1500);
      }

      let payload;
      try {
        payload = await call('compare', {
          platforms,
          keyword: String(keyword),
          limit,
          detailTop,
          historyId: historyFlag,
          mode,
        });
      } finally {
        if (progressTimer) clearInterval(progressTimer);
      }

      const color = !has('no-color') && !process.env.NO_COLOR && process.stdout.isTTY === true;
      const output = render.render(payload, { format, color });
      const savePath = flag('save');
      if (savePath && savePath !== true) {
        require('fs').writeFileSync(String(savePath), output, 'utf8');
        process.stderr.write('已保存到 ' + savePath + '\n');
      }
      process.stdout.write(output + '\n');

      // 退出码：0 有推荐 / 2 只有可行 / 3 全没空间 / 4 没归到同款组
      const sm = payload.summary || {};
      if (!sm.groupCount) process.exitCode = 4;
      else if (sm.recommendedCount > 0) process.exitCode = 0;
      else if (sm.possibleCount > 0) process.exitCode = 2;
      else process.exitCode = 3;
      return;
    } else if (cmd === 'collect') {
      // 第 1 步：只拉候选，不猜同款
      const rawKw = flag('keyword');
      const histId = flag('id') && flag('id') !== true ? String(flag('id')) : null;
      if ((!rawKw || rawKw === true) && !histId) throw new Error('缺少 --keyword（或用 --id <历史记录> 复用一次搜索）');
      const keyword = rawKw && rawKw !== true ? rawKw : histId;
      const raw = flag('platforms');
      const platforms = raw && raw !== true ? String(raw).split(',').map((x) => x.trim()).filter(Boolean) : [];
      const limit = Number(flag('limit', 12)) || 12;
      const detailTop = Number(flag('detail-top', 3));
      const progress = setInterval(async () => {
        try {
          const p = await localApi.call('compare-progress', {}, 5000);
          if (p && p.message) process.stderr.write('  · ' + p.message + '\n');
        } catch { /* ignore */ }
      }, 1500);
      let payload;
      try {
        // 走 RPC：直接用 core 会另起一个 Electron 进程，跟界面抢会话目录锁，
        // 而且本进程的日志会混进 stdout，把渲染结果冲掉
        payload = await call('collect', {
          platforms,
          keyword: String(keyword),
          limit,
          detailTop: Number.isFinite(detailTop) ? detailTop : 3,
          historyId: histId,
        });
      } finally {
        clearInterval(progress);
      }
      const fmt = String(flag('format', 'text'));
      process.stdout.write(render.renderCandidates(payload, { format: fmt, color }) + '\n');
      process.exitCode = payload.candidates.sources.length ? 0 : 3;
      return;

    } else if (cmd === 'sources') {
      const rows = sourceStore.list();
      if (format === 'json') { console.log(JSON.stringify(rows, null, 2)); return; }
      if (!rows.length) {
        console.log('还没有标货源。用 collect 拉候选，再 mark --platform <id> --item-id <id> 标一个。');
        return;
      }
      console.log(`已标货源 ${rows.length} 个：`);
      for (const r of rows) {
        const n = matchStore.linksForSource(r.platform, r.itemId).confirmed.size;
        console.log(`  ${r.platform}:${r.itemId}  对比项 ${n}   ${String(r.title || '').slice(0, 44)}`);
      }
      return;

    } else if (cmd === 'capture-image-search') {
      // 只读：人在内置 1688 窗口手动上传主图后，抓当前结果页
      const sample = flag('sample');
      // 客户端在跑时窗口在那边 —— 必须走 RPC，直接调 core 会去看本进程（没有窗口）
      const r = await call('capture-image-search', { platform: '1688' });
      if (!r.ok) {
        console.error(r.message || '抓取失败');
        process.exitCode = 1;
        return;
      }
      const outDir = path.join(PATHS.DATA, 'sourcing');
      fs.mkdirSync(outDir, { recursive: true });
      const name = sample && sample !== true ? String(sample) : `adhoc-${Date.now()}`;
      const file = path.join(outDir, `${name}-image-search.json`);
      fs.writeFileSync(file, JSON.stringify(r, null, 2), 'utf8');
      console.log(`已抓 ${r.count} 条（${r.title || ''}）`);
      console.log(`落在：${file}`);
      return;
    } else if (cmd === 'dropship') {
      const itemId = flag('item-id');
      if (!itemId || itemId === true) throw new Error('缺少 --item-id');
      const refresh = flag('refresh') === true || flag('refresh') === '1';
      const r = refresh
        ? await call('dropship-refresh', { offerId: String(itemId) })
        : await call('dropship-get', { offerId: String(itemId) });
      if (!r.ok) {
        console.log(`没拿到代发口径：${r.message || '未知原因'}`);
        process.exitCode = 1;
        return;
      }
      const rec = r.record;
      const d = rec.dropship || {};
      console.log(`1688 ${rec.offerId}  ${rec.title ? rec.title.slice(0, 40) : ''}`);
      console.log(`  抓取时间：${rec.fetchedAt}${r.cached ? '（缓存）' : typeof r.ageDays === 'number' ? `（${r.ageDays} 天前）` : ''}`);
      console.log(`  代发结算价：${rec.priceLow != null ? '¥' + rec.priceLow : '未知'}${rec.priceHigh != null && rec.priceHigh !== rec.priceLow ? '~¥' + rec.priceHigh : ''}  起批 ${rec.moq == null ? '未知' : rec.moq}`);
      console.log(`  支持代发：${d.supportsDropship ? '是' : '否/未标'}   包邮：${d.freePostage ? '是' : '否/未标'}`);
      console.log(`  运费模板：${d.hasFreightTemplate ? '有（' + (d.freightMode || '?') + '），需按收货地计算' : '无'}`);
      console.log(`  发货地：${d.shipFrom || '未知'}   重量：${d.unitWeightKg != null ? d.unitWeightKg + 'kg' : '未知'}`);
      console.log(`  尺寸：${d.dims ? d.dims.length + '×' + d.dims.width + '×' + d.dims.height + 'cm' : '未填'}`);
      console.log(`  退货标签：${(d.protections || []).join(' / ') || '无'}`);
      if (d.dims) {
        const vol = require('./freight.cjs').volumetricWeight(d.dims);
        console.log(`  体积重：${vol}kg（÷8000），计费重取实重与体积重的较大值`);
      }
      console.log(`  核对链接：${rec.offerUrl}`);
      return;
    } else if (cmd === 'mark' || cmd === 'unmark') {
      const platform = flag('platform');
      const itemId = flag('item-id');
      if (!platform || platform === true || !itemId || itemId === true) {
        throw new Error('缺少 --platform 与 --item-id');
      }
      if (cmd === 'mark') {
        const cache = core.readCandidateCache();
        const hit = cache && (cache.candidates.sources || []).find(
          (c) => c.platform === String(platform) && String(c.itemId) === String(itemId)
        );
        const modeFlag = flag('mode');
        const channelFlag = flag('channel');
        const r = sourceStore.mark(
          { platform: String(platform), itemId: String(itemId), title: hit ? hit.title : '', url: hit ? hit.url : '', image: hit ? hit.image : '' },
          String(flag('note') || ''),
          {
            mode: modeFlag && modeFlag !== true ? String(modeFlag) : undefined,
            channel: channelFlag && channelFlag !== true ? String(channelFlag) : undefined,
          }
        );
        if (!r.ok) {
          console.error(`没有标成货源：${r.reason}`);
          if (r.code === 'need-explicit-mode') {
            console.error('  例：npx electron cli.cjs mark --platform taobao --item-id 123 --mode stock');
          }
          process.exitCode = 2;
          return;
        }
        const saved = r.store && r.store[r.key];
        console.log(
          `已标为货源：${r.key}${hit ? '  ' + String(hit.title).slice(0, 40) : ''}` +
            (saved ? `  [${sourceStore.CHANNEL_LABEL[saved.channel] || saved.channel} · ${saved.mode === 'dropship' ? '一件代发' : '自备货'}]` : '')
        );
      } else {
        const r = sourceStore.unmark(String(platform), String(itemId));
        const m = matchStore.removeBySource(String(platform), String(itemId));
        console.log(r.removed ? `已取消货源 ${r.key}，清掉配对 ${m.removed} 条` : `本来就没标：${r.key}`);
      }
      return;

    } else if (cmd === 'matches') {
      const store = matchStore.load();
      const rows = Object.values(store);
      if (format === 'json') { console.log(JSON.stringify(rows, null, 2)); return; }
      if (!rows.length) { console.log('还没有人工确认记录。'); return; }
      const confirmed = rows.filter((r) => r.status === 'confirmed');
      const rejected = rows.filter((r) => r.status === 'rejected');
      console.log(`人工确认 ${confirmed.length} 条，否决 ${rejected.length} 条：`);
      for (const r of rows) {
        const tag = r.status === 'confirmed' ? '同款' : '否决';
        console.log(
          `  [${tag}] ${r.source_platform}:${r.source_item_id} → ${r.target_platform}:${r.target_item_id}` +
            `   ${String(r.target_title || '').slice(0, 34)}`
        );
      }
      return;

    } else if (cmd === 'confirm' || cmd === 'reject') {
      // 这是内部接口：Electron 会吃掉某些开关后的参数，只有最短形式可靠。
      // 提示走 stderr，不污染 stdout，管道处理不受影响。
      process.stderr.write('提示：confirm/reject 是内部接口，建议改用 '
        + 'python -m wangfengqi platform ' + cmd + ' --source <平台:id> --target <平台:id>\n');
      const src = String(flag('source') || '');
      const tgt = String(flag('tgt') || '');
      if (!src.includes(':') || !tgt.includes(':')) {
        throw new Error('格式：--source 1688:1069730314007 --tgt jd:100281711627');
      }
      const [sp, si] = src.split(':');
      const [tp, ti] = tgt.split(':');
      if (sp === tp && si === ti) throw new Error('货源和对比项不能是同一条');

      // 货源没标过就顺手标上，否则第三步不会统计它
      if (!sourceStore.has(sp, si)) {
        const cache = core.readCandidateCache();
        const hit = cache && (cache.candidates.sources || []).find(
          (c) => c.platform === sp && String(c.itemId) === String(si)
        );
        sourceStore.mark({ platform: sp, itemId: si, title: hit ? hit.title : '', url: hit ? hit.url : '' });
        console.log(`提示：${sp}:${si} 之前没标货源，已自动标上`);
      }

      const cache = core.readCandidateCache();
      const tHit = cache && (cache.candidates.retails || []).concat(cache.candidates.sources || []).find(
        (c) => c.platform === tp && String(c.itemId) === String(ti)
      );
      matchStore.setPairs([{
        sourcePlatform: sp, sourceItemId: si,
        targetPlatform: tp, targetItemId: ti,
        status: cmd === 'confirm' ? 'confirmed' : 'rejected',
        reason: String(flag('reason') || ''),
        targetTitle: tHit ? tHit.title : '',
      }]);
      const n = matchStore.linksForSource(sp, si).confirmed.size;
      console.log(
        `${cmd === 'confirm' ? '已确认同款' : '已否决'}：${sp}:${si} → ${tp}:${ti}` +
          `（该货源现有 ${n} 个对比项）`
      );
      return;

    } else if (cmd === 'compare-confirmed') {
      // 第 3 步：只对人工确认过的配对比价（候选读快照）
      const mode = flag('mode') && flag('mode') !== true ? String(flag('mode')) : 'dropship';
      const assumptions = { mode };
      const payload = await call('compare-confirmed', {
        keyword: String(flag('keyword') || ''),
        mode,
        assumptions,
      });
      const fmt = String(flag('format', 'text'));
      process.stdout.write(render.render(payload, { format: fmt, color }) + '\n');

      // --export：Markdown + Excel，由 Python 侧生成（Node 不引 xlsx 依赖）
      if (has('export')) {
        const outDir = flag('out-dir') && flag('out-dir') !== true ? String(flag('out-dir')) : null;
        const r = exporters.exportCompare(payload, { outDir });
        if (r.ok) {
          process.stdout.write(`\n已导出：\n  ${r.markdown}\n  ${r.xlsx}\n`);
        } else {
          process.stderr.write(`\n导出失败：${r.message}\n`);
        }
      }

      const sm = payload.summary || {};
      process.exitCode = !sm.groupCount ? 4 : sm.recommendedCount > 0 ? 0 : sm.conservativePositiveCount > 0 ? 2 : 3;
      return;

    } else if (cmd === 'quota') {
      const setArg = flag('set');
      if (has('reset') || typeof setArg === 'string') {
        let limits;
        if (has('reset')) {
          limits = await call('quota-reset-limits', {});
        } else {
          const patch = {};
          for (const part of setArg.split(',').map((s) => s.trim()).filter(Boolean)) {
            const m = part.match(/^([\w-]+)\.(search|detail)=(\d+|default)$/);
            if (!m) throw new Error(`--set 格式不对：${part}（应为 平台.search=次数 或 平台.detail=default）`);
            (patch[m[1]] ||= {})[m[2]] = m[3] === 'default' ? null : Number(m[3]);
          }
          limits = await call('quota-set-limits', { patch });
        }
        if (format === 'json') { console.log(JSON.stringify(limits, null, 2)); return; }
        console.log('每小时上限（* 为自定义）：');
        for (const [id, row] of Object.entries(limits.effective || {})) {
          const mark = (k) => (limits.overrides?.[id]?.[k] != null ? '*' : ' ');
          console.log(`  ${render.platformName(id).padEnd(8)} 搜索 ${String(row.search).padStart(3)}${mark('search')}  详情 ${String(row.detail).padStart(3)}${mark('detail')}`);
        }
        return;
      }
      const snap = await call('quota', {});
      if (format === 'json') { console.log(JSON.stringify(snap, null, 2)); return; }
      console.log('本小时配额（按次数限流，加大间隔无效）：');
      for (const [id, q] of Object.entries(snap || {})) {
        const sq = q.search || {};
        const dq = q.detail || {};
        const mark = (r) => (r == null ? '' : r <= 1 ? '  ← 快用完' : '');
        console.log(
          `  ${render.platformName(id).padEnd(8)} 搜索 ${String(sq.used ?? '-').padStart(2)}/${String(sq.limit ?? '-').padStart(2)}` +
            `   详情 ${String(dq.used ?? '-').padStart(2)}/${String(dq.limit ?? '-').padStart(2)}` +
            mark(sq.remaining) + mark(dq.remaining)
        );
      }
      return;

    } else if (cmd === 'window-diag') {
      const d = await call('window-diag', {});
      if (format === 'json') { console.log(JSON.stringify(d, null, 2)); return; }
      const ws = (d && d.windows) || [];
      if (!ws.length) { console.log('当前没有打开的平台内置视窗。'); return; }
      for (const w of ws) {
        console.log(
          `  ${String(w.platform).padEnd(8)} 可见=${w.visible ? '是' : '否'} 最小化=${w.minimized ? '是' : '否'}` +
            ` 置顶=${w.alwaysOnTop ? '是' : '否'} 焦点=${w.focused ? '是' : '否'}  ` +
            `${w.bounds ? `${w.bounds.x},${w.bounds.y} ${w.bounds.width}x${w.bounds.height}` : ''}  ${w.title || ''}`
        );
      }
      console.log('提示：可见=否 或 最小化=是 时，用户点不到窗口，用 open --platform <id> 重新置前。');
      return;

    } else if (cmd === 'state') {
      const platformId = flag('platform');
      if (!platformId || platformId === true) throw new Error('缺少 --platform');
      console.log(JSON.stringify(await call('fetch-state', { platform: String(platformId) }), null, 2));
    } else if (cmd === 'logs') {
      const filter = {
        level: flag('level') && flag('level') !== true ? String(flag('level')) : '',
        platform: flag('platform') && flag('platform') !== true ? String(flag('platform')) : '',
        limit: Number(flag('limit', 50)) || 50,
      };
      const entries = await call('logs', filter);
      const path = await call('logs-path');
      if (format === 'json') {
        console.log(JSON.stringify(entries, null, 2));
      } else {
        for (const e of entries) {
          console.log(`[${e.level}] ${e.ts.slice(11, 19)} ${e.scope}${e.platform ? '/' + e.platform : ''} ${e.action}: ${e.message}`);
        }
        console.log(`\n共 ${entries.length} 条 · ${path.file}`);
      }
    } else if (cmd === 'watch') {
      const sub = String(argv[argv.indexOf('watch') + 1] || 'list');
      const map = { list: 'watch-list', refresh: 'watch-refresh', estimate: 'watch-estimate' };
      const action = map[sub];
      if (!action) throw new Error('watch 只支持 list / refresh / estimate');
      const limit = Number(flag('limit', 0)) || undefined;
      emitPayload(await call(action, { limit }), { exitCodes: false });
    } else if (cmd === 'open') {
      const platformId = flag('platform');
      if (!platformId || platformId === true) throw new Error('缺少 --platform');
      console.log('正在打开 ' + platformId + ' 内置视窗…（请在该窗口里完成登录 / 验证）');
      const r = await call('ping', {});
      if (viaRpc) {
        // 走 RPC 时窗口属于客户端进程，CLI 只需提示；真正打开用 core 在本进程做不了
        console.log('提示：请直接在客户端里点【打开内置视窗】，或先关闭客户端再运行本命令。');
        console.log('核心版本：' + (r && r.chromium));
      } else {
        const opened = await core.openPlatformWindow(String(platformId), null);
        console.log(opened.message);
        console.log('\n视窗已打开，完成登录/验证后关闭窗口或按 Ctrl+C 结束。');
        return;
      }
    } else {
      usage();
    }
  } catch (err) {
    if (format === 'json') {
      process.stdout.write(JSON.stringify({ ok: false, error: err.message }, null, 2) + '\n');
    } else {
      console.error('错误：', err.message);
    }
    process.exitCode = 2;
  }

  // 注意：各分支里大量 return，这里不能直接收尾；
  // 真正的退出交给下面的 .then() 兜底，否则 return 会跳过收尾导致进程挂着不退出。
})
  .then(() => hardExit(process.exitCode || 0))
  .catch((err) => {
    console.error('错误：', err && err.message ? err.message : err);
    hardExit(2);
  });

// 被中断时必须清掉锁，否则下次启动会误判「已有任务」
process.on('SIGINT', () => hardExit(130));
process.on('SIGTERM', () => hardExit(143));
process.on('uncaughtException', (err) => {
  console.error('错误：', err && err.message ? err.message : err);
  hardExit(2);
});
