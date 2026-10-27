'use strict';

/**
 * 限频底限探测（诊断工具，不属于生产链路）
 *
 * 目的：用实测数据回答「多久发一次 1688 请求才会被要验证」。
 * 现在 MIN_INTERVAL_SECONDS 里的 20s 是拍脑袋定的，不是测出来的。
 *
 * 做法：绕过 crawler_engine 的限速队列（这里故意的），用**同一个会话窗口**
 * 按指定间隔连续请求，逐次判定响应类型，命中验证就立刻停止，避免继续加码。
 *
 * 用法（必须先关掉客户端，否则会话目录锁冲突）：
 *   powershell -Command "Get-Process electron | Stop-Process -Force"
 *   npx electron probe_limit.cjs --platform 1688 --keyword 保温杯 --steps 30,20,15,10,5 --reps 2
 *
 * 判定分类：
 *   ok          拿到商品结果
 *   verification 触发人机验证 / 登录拦截
 *   empty        页面结构在但没结果（多半是软拦截或真的没货）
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

const platformId = arg('platform', '1688');
const keyword = arg('keyword', '保温杯');
const steps = arg('steps', '30,20,15,10,5').split(',').map(Number).filter((n) => n > 0);
const reps = Number(arg('reps', 2)) || 2;
const outFile = path.join(PATHS.ROOT, 'data', `probe-limit-${platformId}.json`);

const extractor = require(`./extractors/${platformId}.cjs`);

const VERIFY_HINTS = ['验证', '滑块', 'punish', '_____tmd_____', 'login', 'passport', 'verify'];

function classify(finalUrl, title, bodyText, extractResult) {
  const lower = `${finalUrl} ${title}`.toLowerCase();
  const blockedByUrl = (extractor.verificationMarkers || []).some((m) => lower.includes(String(m).toLowerCase()));
  const blockedByHint = VERIFY_HINTS.some((h) => lower.includes(h.toLowerCase()));
  if (blockedByUrl || blockedByHint) return 'verification';

  let items = [];
  try {
    const parsed = typeof extractResult === 'string' ? JSON.parse(extractResult) : extractResult;
    if (parsed && parsed.verification) return 'verification';
    items = (parsed && parsed.items) || [];
  } catch {
    return 'empty';
  }
  if (items.length > 0) return 'ok';
  if (bodyText.length < 300) return 'verification';
  return 'empty';
}

app.on('window-all-closed', () => {});

app.whenReady().then(async () => {
  const meta = PLATFORMS[platformId];
  if (!meta) {
    console.error(`未知平台：${platformId}`);
    app.exit(2);
    return;
  }

  const session = getSession(platformId);
  const win = new BrowserWindow({
    width: 1366,
    height: 900,
    show: false,
    webPreferences: { session, contextIsolation: true, sandbox: false },
  });
  // 真正的指纹注入入口是 hardenWebContents（stealth.apply 不存在）
  stealth.hardenWebContents(win.webContents, platformId);

  const searchUrl = extractor.searchUrl(keyword);
  const log = [];
  let stoppedAt = null;
  let lastAt = 0;

  console.log(`探测 ${platformId} / ${keyword}`);
  console.log(`步骤（秒）：${steps.join(' → ')}，每档 ${reps} 次`);
  console.log('档\t次\t实际间隔\ttab\t页字符\t结果');

  outer: for (const gap of steps) {
    for (let rep = 1; rep <= reps; rep++) {
      const wait = lastAt ? Math.max(0, gap * 1000 - (Date.now() - lastAt)) : 0;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));

      const startedAt = Date.now();
      const actualGap = lastAt ? ((startedAt - lastAt) / 1000).toFixed(1) : '—';
      lastAt = startedAt;

      let result = 'error';
      let chars = 0;
      let title = '';
      try {
        await win.loadURL(searchUrl);
        await new Promise((r) => setTimeout(r, 2500));
        const info = await win.webContents.executeJavaScript(
          `({ url: location.href, title: document.title, len: (document.body && document.body.innerText || '').length })`
        );
        const extracted = await win.webContents.executeJavaScript(extractor.extractScript);
        result = classify(info.url, info.title, 'x'.repeat(info.len), extracted);
        chars = info.len;
        title = info.title;
      } catch (err) {
        result = `error:${err.message.slice(0, 30)}`;
      }

      const row = { gap, rep, actualGap, result, chars, title, at: new Date().toISOString() };
      log.push(row);
      console.log(`${gap}s\t${rep}\t${actualGap}s\t${result}\t${chars}\t${title.slice(0, 24)}`);

      if (result === 'verification') {
        stoppedAt = { gap, rep, reason: 'verification' };
        break outer;
      }
    }
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(
    outFile,
    JSON.stringify({ platformId, keyword, steps, reps, stoppedAt, log }, null, 2),
    'utf8'
  );

  console.log('');
  console.log(stoppedAt
    ? `结果：在 ${stoppedAt.gap}s 间隔、第 ${stoppedAt.rep} 次触发验证 → 底线高于 ${stoppedAt.gap}s`
    : `结果：所有档位（最低 ${steps[steps.length - 1]}s）均未触发验证`);
  console.log(`明细：${outFile}`);

  app.exit(0);
});
