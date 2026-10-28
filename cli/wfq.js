#!/usr/bin/env node
/**
 * 望风起 CLI（npx 版）
 *
 * 设计取舍：**不打包 Electron**。
 * 抓取必须跑在带真 Chromium + 登录态的桌面客户端里，CLI 只是它的远程控制台 ——
 * 所以这个包是纯 Node，体积几十 KB，而不是拖一个 100MB+ 的 Electron 下来。
 *
 * 代价：必须先启动桌面客户端（`npx wangfengqi-cli` 会提示）。
 *
 * 与桌面端共用同一份渲染（vendor/cli_render.cjs 由 scripts/sync-render.js 生成），
 * 不重写排版。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const os = require('os');

const render = require('./vendor/cli_render.cjs');

// ───────────────────────── 端点定位 ─────────────────────────

function dataDir() {
  if (process.env.WFQ_DATA_DIR) return process.env.WFQ_DATA_DIR;
  const base = process.env.APPDATA || path.join(os.homedir(), '.config');
  return path.join(base, 'wangfengqi-desktop', 'data');
}

function endpoint() {
  const file = path.join(dataDir(), 'local_api.json');
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return raw && raw.port ? raw : null;
  } catch {
    return null;
  }
}

// ───────────────────────── RPC ─────────────────────────

function rpc(action, params = {}, timeoutMs = 180000) {
  const ep = endpoint();
  if (!ep) {
    const err = new Error('桌面客户端没有在运行。请先启动：\n  Windows: 双击「望风起」快捷方式，或运行 D:/望风起/start_desktop.bat');
    err.code = 'WFQ_NO_CLIENT';
    throw err;
  }

  const body = JSON.stringify({ action, params });
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ep.port,
        path: '/rpc',
        method: 'POST',
        agent: false,
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'X-WFQ-Token': ep.token,
          'Content-Length': Buffer.byteLength(body),
        },
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          chunks.push(c);
          bytes += c.length;
        });
        res.on('aborted', () => reject(new Error('RPC 连接被中断')));
        res.on('end', () => {
          if (!bytes) return reject(new Error('RPC 返回空响应'));
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!payload.ok) return reject(new Error(payload.error || 'RPC 调用失败'));
            resolve(payload.result);
          } catch (err) {
            reject(new Error(`RPC 响应解析失败：${err.message}`));
          }
        });
      }
    );
    req.on('timeout', () => req.destroy(new Error(`RPC 超时（${Math.round((Date.now() - startedAt) / 1000)}s）`)));
    req.on('error', (err) => {
      if (err.code === 'ECONNREFUSED') {
        return reject(new Error('客户端进程在但没有响应（可能刚退出）。请重新启动「望风起」。'));
      }
      reject(err);
    });
    req.end(body);
  });
}

// ───────────────────────── 参数解析 ─────────────────────────

const argv = process.argv.slice(2);
const VALUE_FLAGS = new Set([
  'keyword', 'platforms', 'limit', 'top', 'sort', 'format', 'level', 'platform',
  'id', 'item-id', 'detail-top', 'mode', 'source', 'target', 'reason', 'out-dir', 'save',
]);

function flag(name, fallback = null) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return fallback;
  const v = argv[i + 1];
  return v && !v.startsWith('--') ? v : true;
}

function has(name) {
  return argv.includes('--' + name);
}

function command() {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      if (VALUE_FLAGS.has(a.slice(2))) i++;
      continue;
    }
    return a;
  }
  return 'help';
}

function splitList(v) {
  return v && v !== true ? String(v).split(',').map((x) => x.trim()).filter(Boolean) : [];
}

// ───────────────────────── 输出 ─────────────────────────

const fmt = String(flag('format', has('json') ? 'json' : 'text'));
const color = !has('no-color') && !process.env.NO_COLOR && process.stdout.isTTY === true;

function emit(payload) {
  // 分派顺序很重要：比价结果里**也带** candidates（第 3 步要把候选带回来复用），
  // 所以先看有没有 groups，再退回 candidates 渲染器。
  const out = payload && Array.isArray(payload.groups)
    ? render.render(payload, { format: fmt, color })
    : payload && payload.candidates
      ? render.renderCandidates(payload, { format: fmt, color })
      : render.render(payload, { format: fmt, color });
  const savePath = flag('save');
  if (savePath && savePath !== true) {
    fs.writeFileSync(String(savePath), out, 'utf8');
    process.stderr.write('已保存到 ' + savePath + '\n');
  }
  process.stdout.write(out + '\n');
}

function usage() {
  console.log(`望风起 CLI ${require('./package.json').version}（纯 Node，控制已运行的桌面客户端）

先启动桌面客户端，再用本命令。抓取全部在客户端里跑（真 Chromium + 登录态）。

  三步比价（顺序固定）:
    wfq collect --keyword 保温杯 [--platforms 1688,taobao] [--limit 12] [--detail-top 1]
    wfq sources | mark --platform 1688 --item-id 776302574703 | unmark ...
    wfq matches | confirm --source 1688:776... --target taobao:973... | reject ...
    wfq compare-confirmed [--mode dropship|stock] [--format text|table|share|json]

  查价:
    wfq fetch --keyword 保温杯 [--platforms ...] [--limit 15] [--top 10] [--sort price-asc]
    wfq lowest --keyword 保温杯 [--platforms 1688,gwdang]
    wfq detail --platform 1688 --item-id 776302574703

  历史:
    wfq history [--limit 30] | show --id <历史id> [--refetch] [--lowest]

  平台与排障:
    wfq platforms | login-state | audit [--platform 1688]
    wfq state --platform 1688 | quota | window-diag | logs [--level warn]
    wfq open --platform 1688

  前端热更新（改的是 resources/frontend 那套静态文件，不重装）:
    wfq update           看当前版本与有没有新版
    wfq update --check   强制查一次更新源
    wfq update --apply   下载 + 校验 + 切换 + 重载窗口

  输出: --format text|table|md|share|json   --no-color   --save out.md
  退出码: 0 有推荐 / 2 只有可行 / 3 全没空间 / 4 没归组或没候选 / 6 已有任务在跑`);
}

// ───────────────────────── 命令实现 ─────────────────────────

async function main() {
  const cmd = command();

  switch (cmd) {
    case 'help':
    case '--help':
    case '-h':
      usage();
      return 0;

    case 'platforms': {
      const rows = await rpc('platform-list');
      if (fmt === 'json') { console.log(JSON.stringify(rows, null, 2)); return 0; }
      console.log('平台清单：');
      for (const r of rows) {
        console.log(`  ${String(r.id).padEnd(10)} ${String(r.name).padEnd(12)} ${r.hasExtractor ? '可拉取' : '未接提取器'}  ${r.needLogin ? '需登录' : '公开源'}`);
      }
      return 0;
    }

    case 'login-state': {
      const rows = await rpc('login-state');
      if (fmt === 'json') { console.log(JSON.stringify(rows, null, 2)); return 0; }
      console.log('平台登录态：');
      for (const r of rows) {
        const logged = r.loggedIn;
        const flagText = logged === null || logged === undefined ? '—' : logged ? '已登录' : '未登录';
        console.log(`  ${String(r.name).padEnd(12)} Cookie ${String(r.cookieCount).padStart(3)}  ${flagText}`);
      }
      return 0;
    }

    case 'audit': {
      const platform = flag('platform') === true ? null : flag('platform');
      const r = await rpc('env-audit', { platform });
      const issues = r.issues || [];
      console.log(`环境自检（Chromium ${r.chromium}，来源 ${r.source}）`);
      console.log(issues.length ? `  发现 ${issues.length} 处差异：\n   - ${issues.join('\n   - ')}` : '  通过：未发现 Electron 痕迹');
      return 0;
    }

    case 'fetch':
    case 'lowest': {
      const keyword = flag('keyword');
      if (!keyword || keyword === true) throw new Error('缺少 --keyword');
      const platformList = splitList(flag('platforms'));
      const payload = await rpc(cmd, {
        platforms: platformList,
        keyword: String(keyword),
        limit: Number(flag('limit', 15)) || 15,
        top: Number(flag('top', 10)) || 0,
        sort: flag('sort') && flag('sort') !== true ? String(flag('sort')) : 'price-asc',
      });
      emit(payload);
      if (cmd === 'lowest') {
        const hit = (payload.results || []).reduce((n, r) => n + ((r.shaped || []).length), 0);
        return hit > 0 ? 0 : 3;
      }
      const ok = (payload.results || []).filter((r) => r.ok).length;
      return ok === (payload.results || []).length ? 0 : ok === 0 ? 3 : 2;
    }

    case 'detail': {
      const platform = String(flag('platform', '1688'));
      const itemId = flag('item-id');
      if (!itemId || itemId === true) throw new Error('缺少 --item-id');
      const d = await rpc('detail', { platform, itemId: String(itemId) });
      if (fmt === 'json') { console.log(JSON.stringify(d, null, 2)); return 0; }
      if (!d.ok) { console.error('详情拉取失败：' + (d.message || d.guard || '')); return 2; }
      console.log(d.title || '');
      console.log(`  offer: ${d.offerId}   起批: ${d.moq} 件`);
      if (d.attractionPrice) console.log(`  ⚠ ${d.attractionLabel || '活动价'} ¥${d.attractionPrice}（诱导价，不是商品价）`);
      console.log(`  真实价格区间：¥${d.priceLow} ~ ¥${d.priceHigh}`);
      for (const s of d.skus || []) console.log(`    - ${String(s.spec).padEnd(28)} ¥${String(s.price).padEnd(8)} 库存 ${s.stock}`);
      return 0;
    }

    case 'history': {
      const rows = await rpc('history-list', { limit: Number(flag('limit', 30)) || 30, keyword: flag('keyword') && flag('keyword') !== true ? String(flag('keyword')) : '' });
      if (fmt === 'json') { console.log(JSON.stringify(rows, null, 2)); return 0; }
      if (!rows.length) { console.log('还没有搜索历史。跑一次 fetch 就会记录。'); return 0; }
      console.log('最近搜索：');
      for (const r of rows) {
        console.log(`  ${new Date(r.observedAt).toLocaleString('zh-CN', { hour12: false })}  ${String(r.keyword).padEnd(16)} ${(r.platforms || []).length} 平台  ${r.totalCount} 条  ${r.id}`);
      }
      return 0;
    }

    case 'show': {
      const id = flag('id');
      if (!id || id === true) throw new Error('缺少 --id');
      const lowest = has('lowest');
      const payload = has('refetch')
        ? await rpc(lowest ? 'lowest' : 'fetch', {
          platforms: splitList(flag('platforms')),
          keyword: String(flag('keyword', '')),
          limit: Number(flag('limit', 15)) || 15,
          top: Number(flag('top', 0)) || 0,
        })
        : await rpc('history-get', { id: String(id) });
      emit(payload);
      return 0;
    }

    case 'collect': {
      const keyword = flag('keyword');
      const histId = flag('id') && flag('id') !== true ? String(flag('id')) : null;
      if ((!keyword || keyword === true) && !histId) throw new Error('缺少 --keyword（或用 --id <历史id>）');
      process.stderr.write('开始拉候选（货源会按需取详情，每条约 20 秒并消耗配额）…\n');
      const payload = await rpc('collect', {
        platforms: splitList(flag('platforms')),
        keyword: keyword && keyword !== true ? String(keyword) : undefined,
        limit: Number(flag('limit', 12)) || 12,
        detailTop: Number(flag('detail-top', 1)),
        historyId: histId,
      });
      emit(payload);
      return (payload.candidates && payload.candidates.sources.length) ? 0 : 3;
    }

    case 'sources': {
      const data = await rpc('source-list', {});
      const items = data.items || [];
      if (fmt === 'json') { console.log(JSON.stringify(items, null, 2)); return 0; }
      if (!items.length) { console.log('还没有标货源。先 collect 拉候选，再 mark 标一个。'); return 0; }
      const store = (await rpc('match-list', {})).store || {};
      console.log(`已标货源 ${items.length} 个：`);
      for (const it of items) {
        const n = Object.values(store).filter((r) => String(r.source_item_id) === String(it.itemId) && r.status === 'confirmed').length;
        console.log(`  ${it.platform}:${it.itemId}  对比项 ${n}   ${String(it.title || '').slice(0, 44)}`);
      }
      return 0;
    }

    case 'mark':
    case 'unmark': {
      const platform = flag('platform');
      const itemId = flag('item-id');
      if (!platform || platform === true || !itemId || itemId === true) throw new Error('缺少 --platform 与 --item-id');
      if (cmd === 'mark') {
        const r = await rpc('source-mark', { item: { platform: String(platform), itemId: String(itemId) }, note: String(flag('note') || '') });
        console.log(`已标为货源：${r.key}`);
      } else {
        const r = await rpc('source-unmark', { platform: String(platform), itemId: String(itemId) });
        console.log(`已取消货源：${platform}:${itemId}，清掉配对 ${r.removedPairs || 0} 条`);
      }
      return 0;
    }

    case 'matches': {
      const store = (await rpc('match-list', {})).store || {};
      const rows = Object.values(store);
      if (fmt === 'json') { console.log(JSON.stringify(rows, null, 2)); return 0; }
      if (!rows.length) { console.log('还没有人工确认记录。'); return 0; }
      const conf = rows.filter((r) => r.status === 'confirmed');
      console.log(`人工确认 ${conf.length} 条，否决 ${rows.length - conf.length} 条：`);
      for (const r of rows) {
        console.log(`  [${r.status === 'confirmed' ? '同款' : '否决'}] ${r.source_platform}:${r.source_item_id} → ${r.target_platform}:${r.target_item_id}   ${String(r.target_title || '').slice(0, 34)}`);
      }
      return 0;
    }

    case 'confirm':
    case 'reject': {
      const src = String(flag('source') || '');
      const tgt = String(flag('target') || '');
      if (!src.includes(':') || !tgt.includes(':')) throw new Error('格式：--source 1688:1069730314007 --target jd:100281711627');
      const [sp, si] = src.split(':');
      const [tp, ti] = tgt.split(':');
      const marks = (await rpc('source-list', {})).items || [];
      if (!marks.some((m) => m.platform === sp && String(m.itemId) === si)) {
        await rpc('source-mark', { item: { platform: sp, itemId: si } });
        console.log(`提示：${sp}:${si} 之前没标货源，已自动标上`);
      }
      await rpc('match-save', {
        pairs: [{
          sourcePlatform: sp, sourceItemId: si, targetPlatform: tp, targetItemId: ti,
          status: cmd === 'confirm' ? 'confirmed' : 'rejected',
          reason: String(flag('reason') || ''),
        }],
      });
      const store = (await rpc('match-list', {})).store || {};
      const n = Object.values(store).filter((r) => String(r.source_item_id) === si && r.status === 'confirmed').length;
      console.log(`${cmd === 'confirm' ? '已确认同款' : '已否决'}：${sp}:${si} → ${tp}:${ti}（该货源现有 ${n} 个对比项）`);
      return 0;
    }

    case 'compare-confirmed': {
      const payload = await rpc('compare-confirmed', {
        keyword: String(flag('keyword', '')),
        mode: flag('mode') && flag('mode') !== true ? String(flag('mode')) : 'dropship',
      });
      emit(payload);
      if (has('export')) {
        const r = await rpc('compare-export', { outDir: flag('out-dir') && flag('out-dir') !== true ? String(flag('out-dir')) : undefined });
        if (r && r.ok) console.log(`\n已导出：\n  ${r.markdown}\n  ${r.xlsx}`);
        else process.stderr.write(`\n导出失败：${(r && r.message) || '未知原因'}\n`);
      }
      const sm = payload.summary || {};
      return !sm.groupCount ? 4 : sm.recommendedCount > 0 ? 0 : sm.conservativePositiveCount > 0 ? 2 : 3;
    }

    case 'update': {
      if (has('apply')) {
        const r = await rpc('update-apply', {});
        if (fmt === 'json') { console.log(JSON.stringify(r, null, 2)); return r.ok ? 0 : 7; }
        console.log(r.ok ? `✓ ${r.message}` : `✗ ${r.message}`);
        if (r.applied) {
          console.log(`  已切换到 ${r.applied.version || '（无版本号）'} · ${r.applied.builtAt} · ${r.applied.bundle || ''}`);
          console.log('  窗口已重新加载，不需要重启进程');
        }
        return r.ok ? 0 : 7;
      }
      // 先拿状态（本机是哪一版），配了源再顺手查一次，省得敲两遍
      const status = await rpc('update-status', {});
      const r = status.configured ? await rpc('update-check', {}) : status;
      r.local = r.local || status.local;
      if (fmt === 'json') { console.log(JSON.stringify(r, null, 2)); return 0; }
      if (!r.configured) {
        console.log('未配置更新源。');
        console.log(`  在 ${r.configPath} 里写：{ "source": "https://你的地址/releases" }`);
        console.log('  source 也可以填局域网目录，例如 \\nas\\share\\wfq-releases');
        return 5;
      }
      const local = r.local || (r.local === null ? null : null);
      const localLine = local ? `${local.version || '（无版本号）'} · ${local.builtAt} · ${local.bundle || ''}` : '（读不到）';
      console.log(`更新源 ${r.source}`);
      console.log(`本机   ${localLine}`);
      if (r.remote) console.log(`远端   ${r.remote.version || '（无版本号）'} · ${r.remote.builtAt || ''} · ${r.remote.bundle || ''}`);
      console.log(r.message || (r.available ? '发现新构建' : '已是最新'));
      if (r.available) console.log('\n执行 wfq update --apply 立即更新（不重启进程）');
      return r.available ? 2 : 0;
    }

    case 'quota': {
      const snap = await rpc('quota', {});
      if (fmt === 'json') { console.log(JSON.stringify(snap, null, 2)); return 0; }
      console.log('本小时配额（按次数限流，加大间隔无效）：');
      for (const [id, q] of Object.entries(snap || {})) {
        const sq = q.search || {};
        const dq = q.detail || {};
        console.log(`  ${render.platformName(id).padEnd(8)} 搜索 ${String(sq.used ?? '-').padStart(2)}/${String(sq.limit ?? '-').padStart(2)}   详情 ${String(dq.used ?? '-').padStart(2)}/${String(dq.limit ?? '-').padStart(2)}`);
      }
      return 0;
    }

    case 'window-diag': {
      const d = await rpc('window-diag', {});
      const ws = (d && d.windows) || [];
      if (fmt === 'json') { console.log(JSON.stringify(d, null, 2)); return 0; }
      if (!ws.length) { console.log('当前没有打开的平台内置视窗。'); return 0; }
      for (const w of ws) {
        console.log(`  ${String(w.platform).padEnd(8)} 可见=${w.visible ? '是' : '否'} 最小化=${w.minimized ? '是' : '否'} 置顶=${w.alwaysOnTop ? '是' : '否'} ${w.title || ''}`);
      }
      return 0;
    }

    case 'state': {
      const platform = flag('platform');
      if (!platform || platform === true) throw new Error('缺少 --platform');
      console.log(JSON.stringify(await rpc('fetch-state', { platform: String(platform) }), null, 2));
      return 0;
    }

    case 'logs': {
      const entries = await rpc('logs', {
        level: flag('level') && flag('level') !== true ? String(flag('level')) : '',
        platform: flag('platform') && flag('platform') !== true ? String(flag('platform')) : '',
        limit: Number(flag('limit', 50)) || 50,
      });
      for (const e of entries) {
        console.log(`${e.ts}  ${e.level.padEnd(5)} ${(e.scope || '').padEnd(8)} ${e.message}`);
      }
      return 0;
    }

    case 'open': {
      const platform = flag('platform');
      if (!platform || platform === true) throw new Error('缺少 --platform');
      const r = await rpc('open-platform', { platform: String(platform) });
      console.log(r.message || '已打开内置视窗');
      return 0;
    }

    default:
      usage();
      return 2;
  }
}

main()
  .then((code) => process.exit(typeof code === 'number' ? code : 0))
  .catch((err) => {
    if (err && err.code === 'WFQ_NO_CLIENT') {
      console.error(err.message);
      return process.exit(2);
    }
    console.error('错误：', err && err.message ? err.message : err);
    process.exit(2);
  });
