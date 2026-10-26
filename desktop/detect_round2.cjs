/**
 * 深度自动化检测（第二轮）
 *
 * 目标：找出 1688 仍判定「非真实浏览器」的依据。
 * 除了公开检测站，还直接抓 Electron 特有痕迹：
 *   - new Error().stack 里是否出现 node:electron / js2c
 *   - navigator.userAgentData.getHighEntropyValues() 的高熵字段
 *   - CDP 检测（Runtime.enable 痕迹）
 *   - WebRTC / TLS 相关信号
 */
'use strict';

const { app, BrowserWindow, session } = require('electron');
const path = require('path');
const fs = require('fs');
const stealth = require('./stealth.cjs');

stealth.applyAppSwitches();
app.setPath('userData', require('path').join(process.env.APPDATA, 'wangfengqi-desktop'));
app.on('window-all-closed', () => {});
setTimeout(() => {
  console.log('WATCHDOG');
  process.exit(3);
}, 420000);

const OUT = path.resolve(__dirname, '..', 'output', 'stealth-checks');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const TARGETS = [
  { name: 'incolumitas', url: 'https://bot.incolumitas.com/', waitMs: 12000 },
  { name: 'checkserp', url: 'https://checkserp.com/crawl-report/', waitMs: 12000 },
  { name: 'deviceinfo', url: 'https://deviceandbrowserinfo.com/are_you_a_bot', waitMs: 12000 },
  { name: 'creepjs', url: 'https://abrahamjuliot.github.io/creepjs/', waitMs: 15000 },
  { name: 'browserleaks-js', url: 'https://browserleaks.com/javascript', waitMs: 6000 },
  { name: 'tls', url: 'https://tls.browserleaks.com/json', waitMs: 4000 },
];

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  const ses = session.fromPartition('persist:1688');
  const win = new BrowserWindow({
    width: 1280,
    height: 900,
    show: false,
    webPreferences: { session: ses, sandbox: true, contextIsolation: true },
  });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

  await stealth.hardenWebContents(win.webContents);

  // ---------- 1. Electron 特有痕迹直采 ----------
  await win.loadURL('https://www.1688.com/');
  await sleep(3000);

  const tells = await win.webContents.executeJavaScript(`(async () => {
    const out = {};

    // 1) 错误栈是否泄露 electron 内部路径
    try {
      const st = new Error('wfq-probe').stack || '';
      out.stack = st.split('\\n').slice(0, 4).join(' | ');
      out.stackHasElectron = /electron|js2c|node:/i.test(st);
    } catch (e) { out.stack = String(e); }

    // 2) UA-CH 高熵值
    try {
      if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
        out.highEntropy = await navigator.userAgentData.getHighEntropyValues([
          'architecture','bitness','brands','fullVersionList','mobile','model','platform','platformVersion','wow64','uaFullVersion'
        ]);
      } else {
        out.highEntropy = null;
      }
    } catch (e) { out.highEntropy = 'ERR:' + e.message; }

    // 3) window.chrome 完整性
    out.chrome = {
      hasChrome: !!window.chrome,
      keys: Object.getOwnPropertyNames(window.chrome || {}),
      runtimeKeys: window.chrome && window.chrome.runtime ? Object.getOwnPropertyNames(window.chrome.runtime) : null,
      // 真实 Chrome 里 runtime.id 是 undefined，sendMessage 是函数且 toString 为 native
      sendMessageType: window.chrome && window.chrome.runtime ? typeof window.chrome.runtime.sendMessage : null,
      sendMessageStr: window.chrome && window.chrome.runtime && window.chrome.runtime.sendMessage
        ? String(window.chrome.runtime.sendMessage).slice(0, 60) : null,
    };

    // 4) 常见 Electron 泄漏
    out.leaks = {
      process: typeof window.process,
      require: typeof window.require,
      module: typeof window.module,
      global: typeof window.global,
      Buffer: typeof window.Buffer,
      electron: typeof window.electron,
      __electron: typeof window.__electron,
      webdriver: navigator.webdriver,
      // Electron 特有：无 chrome.app.runtime 等
      hasChromeApp: !!(window.chrome && window.chrome.app),
      hasChromeCsi: typeof (window.chrome||{}).csi,
    };

    // 5) plugins 伪造痕迹（CreepJS 常用判据）
    try {
      const p = navigator.plugins[0];
      out.pluginProbe = {
        len: navigator.plugins.length,
        ctor: p ? p.constructor.name : null,
        isPluginInstance: p ? (p instanceof Plugin) : null,
        itemToString: navigator.plugins.item ? String(navigator.plugins.item).slice(0, 50) : null,
        // 真实 Chrome：PluginArray 的 length 是 own property，且 plugins.namedItem 存在
        namedItem: typeof navigator.plugins.namedItem,
      };
    } catch (e) { out.pluginProbe = 'ERR:' + e.message; }

    // 6) WebGL 一致性
    try {
      const c = document.createElement('canvas').getContext('webgl');
      const d = c.getExtension('WEBGL_debug_renderer_info');
      out.webgl = {
        vendor: c.getParameter(d.UNMASKED_VENDOR_WEBGL),
        renderer: c.getParameter(d.UNMASKED_RENDERER_WEBGL),
        maxTex: c.getParameter(c.MAX_TEXTURE_SIZE),
      };
    } catch (e) { out.webgl = 'ERR:' + e.message; }

    // 7) 屏幕/窗口一致性
    out.display = {
      screen: [screen.width, screen.height, screen.availWidth, screen.availHeight, screen.colorDepth],
      outer: [outerWidth, outerHeight],
      inner: [innerWidth, innerHeight],
      dpr: devicePixelRatio,
    };

    // 8) 语言/时区
    out.locale = {
      langs: navigator.languages,
      lang: navigator.language,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };

    return JSON.stringify(out);
  })()`);

  console.log('\n########## Electron 痕迹直采 ##########');
  const parsed = JSON.parse(tells || '{}');
  console.log(JSON.stringify(parsed, null, 2));

  const report = { at: new Date().toISOString(), tells: parsed, results: [] };

  // ---------- 2. 检测站 ----------
  for (const t of TARGETS) {
    console.log(`\n=========== ${t.name} ===========`);
    const entry = { name: t.name, url: t.url, ok: false };
    try {
      await win.loadURL(t.url);
      await sleep(t.waitMs);
      const text = await win.webContents.executeJavaScript(
        `(document.body && document.body.innerText ? document.body.innerText : '').replace(/\\n{3,}/g,'\\n\\n').slice(0, 7000)`
      );
      try {
        const img = await win.webContents.capturePage();
        entry.screenshot = path.join(OUT, `r2-${t.name}.png`);
        fs.writeFileSync(entry.screenshot, img.toPNG());
      } catch {}
      entry.ok = true;
      entry.text = text;
      console.log(text.slice(0, 2000));
    } catch (err) {
      entry.error = err.message;
      console.log('FAIL:', err.message);
    }
    report.results.push(entry);
  }

  fs.writeFileSync(path.join(OUT, 'round2.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log('\n报告:', path.join(OUT, 'round2.json'));
  app.quit();
});
