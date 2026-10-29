'use strict';

/**
 * 1688 一件代发字段探测（诊断工具，**只读**，不属于生产链路）
 *
 * 目的：搞清楚「代发价 / 打包费 / 运费模板 / 退货」到底藏在页面哪里。
 * 这决定 G1 怎么读（docs/37 §2 A1）：
 *   ① 内嵌 JSON 里有 → 按字段读（首选）
 *   ② JSON 没有但「分销代发」区域文字里有 → 读页面文字，依据标「页面原文」
 *   ③ 两边都没有 → 代发价改成手填 + 给一个打开代发视图的按钮
 *
 * 红线（docs/36 §2）：
 *   - 只读：不点「铺货」「代发下单」「加入采购单」，不碰订单和收货信息
 *   - 每个 offer 只开 2 个页面（普通视图 + ?sk=consign），两次之间 ≥25 秒
 *   - 所有请求都计入 1688 配额，不要连跑
 *
 * 用法（必须先关掉客户端，否则会话目录锁冲突）：
 *   powershell -Command "Get-Process -Name '望风起','electron' -ErrorAction SilentlyContinue | Stop-Process -Force"
 *   npx electron probe_1688_dropship.cjs --offers 6600001,6600002,6600003
 *
 * 输出：%APPDATA%\wangfengqi-desktop\data\probe\1688-dropship-<offerId>-{plain,consign}.json
 *       去掉个人信息后，复制一份到 desktop/fixtures/dropship/ 当单测夹具。
 */

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const PATHS = require('./paths.cjs');
const { PLATFORMS, getSession } = require('./session_manager.cjs');
const stealth = require('./stealth.cjs');

app.setPath('userData', PATHS.USER_DATA);

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return fallback;
}

const offers = String(arg('offers', ''))
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const gapSeconds = Number(arg('gap', 25)) || 25;
const outDir = path.join(PATHS.DATA, 'probe');

if (!offers.length) {
  console.error('缺少 --offers，例如：npx electron probe_1688_dropship.cjs --offers 6600001,6600002');
  app.exit(2);
  return;
}

/** 命中这些词的字段才值得看（字段名或字段值任一处命中） */
const KEYWORDS = [
  '代发', '分销', '包邮', '运费', '打包', '退货', '发货地', '重量', '尺寸',
  'consign', 'channel', 'fenxiao', 'freight', 'logistics', 'postage', 'weight', 'size',
];

const VERIFY_HINTS = ['验证', '滑块', 'punish', '_____tmd_____', 'login', 'passport', 'verify'];

/**
 * 页面内执行的只读脚本（在渲染进程里跑）
 *
 * 两件事：
 *   1. 把 window.context.result.data 拍平成「路径 → 值」，只留命中关键词的
 *   2. 抓「分销代发 / 代发价 / 运费」附近的一段页面文字，给情况 ② 用
 */
const PROBE_SCRIPT = `(() => {
  const KEYWORDS = ${JSON.stringify(KEYWORDS)};

  const hits = (key, val) => {
    const k = String(key || '').toLowerCase();
    const v = typeof val === 'string' ? val.toLowerCase() : '';
    return KEYWORDS.some((w) => k.includes(w.toLowerCase()) || v.includes(w.toLowerCase()));
  };

  const flat = [];
  const seen = new Set();
  const walk = (node, pathStr, depth) => {
    if (depth > 8 || flat.length > 4000) return;
    if (node == null) return;
    if (typeof node !== 'object') {
      if (hits(pathStr, node)) flat.push({ path: pathStr, value: typeof node === 'string' ? node.slice(0, 300) : node });
      return;
    }
    if (seen.has(node)) return;
    seen.add(node);
    const isArr = Array.isArray(node);
    const entries = isArr ? node.slice(0, 30).map((v, i) => [i, v]) : Object.entries(node);
    for (const [k, v] of entries) {
      const next = isArr ? pathStr + '[' + k + ']' : pathStr + '.' + k;
      if (hits(k, typeof v === 'string' ? v : '')) {
        flat.push({
          path: next,
          kind: v == null ? 'null' : Array.isArray(v) ? 'array' + v.length : typeof v,
          preview: typeof v === 'string' ? v.slice(0, 400) : null,
        });
      }
      walk(v, next, depth + 1);
    }
  };

  const data = (window.context && window.context.result && window.context.result.data) || null;
  if (data) walk(data, 'result.data', 0);

  // 页面文字里找「代发/运费/打包」附近的段落（情况 ② 的依据）
  const text = (document.body && document.body.innerText || '').replace(/\\n{2,}/g, '\\n');
  const lines = text.split('\\n').map((l) => l.trim()).filter(Boolean);
  const textHits = [];
  lines.forEach((line, i) => {
    if (!KEYWORDS.some((w) => line.includes(w))) return;
    if (line.length > 120) return;
    textHits.push({ i, line: line.slice(0, 160) });
  });

  return {
    url: location.href,
    title: document.title,
    hasContext: Boolean(data),
    chars: text.length,
    jsonHits: flat.slice(0, 300),
    textHits: textHits.slice(0, 200),
    // 有没有「代发」相关的按钮/区块（用来判断页面是否存在代发视图）
    hasConsignBlock: /代发|分销/.test(text),
  };
})()`;

function classify(url, title, probe) {
  const lower = `${url} ${title}`.toLowerCase();
  if (VERIFY_HINTS.some((h) => lower.includes(h.toLowerCase()))) return 'verification';
  if (!probe) return 'error';
  if (probe.chars < 300) return 'verification';
  if (!probe.hasContext) return 'no-context';
  return probe.jsonHits.length ? 'json-hit' : 'text-only';
}

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  if (!PLATFORMS['1688']) {
    console.error('没有 1688 平台配置');
    app.exit(2);
    return;
  }

  const session = getSession('1688');
  const win = new BrowserWindow({
    width: 1366,
    height: 900,
    // 窗口必须可见：内置视窗可见是抗检测的物理前提（docs/19），
    // 隐藏窗口打开详情页极容易被要验证，探测就白跑了
    show: true,
    webPreferences: { session, contextIsolation: true, sandbox: false },
  });
  stealth.hardenWebContents(win.webContents, '1688');

  fs.mkdirSync(outDir, { recursive: true });
  const summary = [];

  for (const offerId of offers) {
    for (const view of ['plain', 'consign']) {
      const url =
        view === 'consign'
          ? `https://detail.1688.com/offer/${offerId}.html?sk=consign`
          : `https://detail.1688.com/offer/${offerId}.html`;

      let probe = null;
      let result = 'error';
      let err = '';
      try {
        await win.loadURL(url);
        // 详情页是异步渲染的，等久一点再看（不点击、不滚动到底部加载推荐位）
        await new Promise((r) => setTimeout(r, 6000));
        probe = await win.webContents.executeJavaScript(PROBE_SCRIPT);
        result = classify(url, probe?.title || '', probe);
      } catch (e) {
        err = e.message;
      }

      const outFile = path.join(outDir, `1688-dropship-${offerId}-${view}.json`);
      fs.writeFileSync(outFile, JSON.stringify({ offerId, view, url, result, err, probe }, null, 2), 'utf8');

      const jsonCount = probe?.jsonHits?.length || 0;
      const textCount = probe?.textHits?.length || 0;
      console.log(`${offerId} ${view.padEnd(7)} ${result.padEnd(12)} JSON命中 ${String(jsonCount).padStart(3)} · 文字命中 ${String(textCount).padStart(3)} → ${outFile}`);
      summary.push({ offerId, view, result, jsonCount, textCount, file: outFile });

      if (result === 'verification') {
        console.log('\n触发验证，提前停下（不要再加码）。');
        break;
      }
      // 两次请求之间隔开，别把配额打穿
      await new Promise((r) => setTimeout(r, gapSeconds * 1000));
    }
  }

  const best = summary.filter((s) => s.jsonCount > 0).sort((a, b) => b.jsonCount - a.jsonCount)[0];
  console.log('');
  if (best) {
    console.log(`结论方向：JSON 里有代发相关字段（${best.offerId} ${best.view}，命中 ${best.jsonCount} 条）→ G1 按字段读`);
  } else if (summary.some((s) => s.textCount > 0)) {
    console.log('结论方向：JSON 里没找到，但页面文字里有代发/运费字样 → G1 退一步读页面文字，依据标「页面原文」');
  } else {
    console.log('结论方向：两边都没有 → 代发价改成测算页手填 + 提供打开 1688 代发视图的按钮');
  }
  console.log(`明细目录：${outDir}`);

  app.exit(0);
});
