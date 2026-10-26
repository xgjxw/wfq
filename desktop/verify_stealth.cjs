/**
 * 自动化痕迹在线检测
 *
 * 用我们自己的内置浏览器（带 stealth 伪装）访问公开的自动化检测站点，
 * 把结果落盘，便于比对「我们以为的」与「站点实际看到的」。
 *
 * 用法：
 *   electron verify_stealth.cjs
 * 输出：
 *   output/stealth-checks/<name>.png     截图
 *   output/stealth-checks/report.json    文本摘要
 */
'use strict';

const { app, BrowserWindow, session } = require('electron');
const path = require('path');
const fs = require('fs');
const stealth = require('./stealth.cjs');

stealth.applyAppSwitches();
app.setPath('userData', require('path').join(process.env.APPDATA, 'wangfengqi-desktop'));
app.on('window-all-closed', () => {}); // 沙箱窗口销毁时不要退出

const OUT_DIR = path.resolve(__dirname, '..', 'output', 'stealth-checks');

const TARGETS = [
  {
    name: 'sannysoft',
    url: 'https://bot.sannysoft.com/',
    waitMs: 4000,
  },
  {
    name: 'rebrowser',
    url: 'https://bot.rebrowser.net/',
    waitMs: 6000,
  },
  {
    name: 'areyouheadless',
    url: 'https://arh.antoinevastel.com/bots/areyouheadless',
    waitMs: 3000,
  },
  {
    name: 'browserleaks-headers',
    url: 'https://browserleaks.com/headers',
    waitMs: 5000,
  },
  {
    name: 'creepjs',
    url: 'https://abrahamjuliot.github.io/creepjs/',
    waitMs: 12000,
  },
];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function grab(win, name) {
  // 主文本
  let text = '';
  try {
    text = await win.webContents.executeJavaScript(
      `(document.body && document.body.innerText ? document.body.innerText : '').replace(/\\n{3,}/g, '\\n\\n').slice(0, 6000)`
    );
  } catch (err) {
    text = `[读取文本失败] ${err.message}`;
  }

  // 截图
  let shot = null;
  try {
    const image = await win.webContents.capturePage();
    shot = path.join(OUT_DIR, `${name}.png`);
    fs.writeFileSync(shot, image.toPNG());
  } catch {
    /* ignore */
  }

  return { text, shot };
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const ses = session.fromPartition(`wfq-verify-${Date.now()}`);
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    show: false,
    webPreferences: { session: ses, sandbox: true, contextIsolation: true },
  });

  const harden = await stealth.hardenWebContents(win.webContents);
  console.log('harden:', JSON.stringify(harden));

  const report = {
    generatedAt: new Date().toISOString(),
    chromium: stealth.chromiumVersion(),
    ua: stealth.chromeUserAgent(),
    hardened: harden,
    results: [],
  };

  for (const t of TARGETS) {
    console.log(`\n=========== ${t.name} ===========`);
    let entry = { name: t.name, url: t.url, ok: false };
    try {
      await win.loadURL(t.url);
      await sleep(t.waitMs);
      const { text, shot } = await grab(win, t.name);
      entry.ok = true;
      entry.screenshot = shot;
      entry.text = text;
      console.log(text.slice(0, 1500));
    } catch (err) {
      entry.error = err.message;
      console.log('FAIL:', err.message);
    }
    report.results.push(entry);
  }

  fs.writeFileSync(path.join(OUT_DIR, 'report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('\n报告已写入:', path.join(OUT_DIR, 'report.json'));

  try {
    win.destroy();
  } catch {
    /* ignore */
  }
  app.quit();
});
