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

const { app } = require('electron');

// 统一 userData：必须与 main.cjs 一致，否则 CLI 与界面看到两套 Cookie
const PATHS = require('./paths.cjs');
app.setPath('userData', PATHS.USER_DATA);

const render = require('./cli_render.cjs');

const argv = process.argv.slice(2);

const VALUE_FLAGS = new Set(['keyword', 'platforms', 'limit', 'level', 'platform', 'format', 'save', 'sort', 'top', 'id', 'detail-top']);

function flag(name, fallback = null) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function has(name) {
  return argv.includes('--' + name);
}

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
    '  npx electron cli.cjs compare --keyword 抽水器 [--platforms …] [--detail-top 3] [--format text|table|share|md|json]',
    '  npx electron cli.cjs lowest --keyword 保温杯 [--platforms 1688,gwdang]',
    '  npx electron cli.cjs history [--limit 30] [--keyword 保温杯]',
    '  npx electron cli.cjs show --id <历史id> [--refetch] [--lowest]',
    '  npx electron cli.cjs state --platform gwdang',
    '  npx electron cli.cjs logs [--level warn] [--platform gwdang] [--limit 50]',
    '  npx electron cli.cjs open --platform 1688',
    '',
    '输出格式：--format text|table|md|share|json   颜色：--no-color   落盘：--save out.md',
    '复制到剪贴板：--copy（可直接分享给他人）',
    '退出码：0 全部成功 / 2 部分失败 / 3 全部失败',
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

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const core = require('./core.cjs');
  const localApi = require('./local_api.cjs');
  const cmd = command();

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
      const keyword = flag('keyword');
      if (!keyword || keyword === true) throw new Error('缺少 --keyword');
      const raw = flag('platforms');
      const platforms = raw && raw !== true ? String(raw).split(',').map((x) => x.trim()).filter(Boolean) : [];
      const limit = Number(flag('limit', 20)) || 20;
      const detailTop = Number(flag('detail-top', 3)) || 3;
      const format = String(flag('format', 'text'));

      const payload = await call('compare', { platforms, keyword: String(keyword), limit, detailTop });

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

  core.closeAllWindows();
  app.quit();
});
