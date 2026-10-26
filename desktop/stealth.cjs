/**
 * 反自动化特征伪装（Electron 版）
 *
 * 依据两个开源方向的公开经验：
 * 1. puppeteer-extra-plugin-stealth 的 evasion 清单
 *    （navigator.webdriver / chrome.runtime / chrome.app / chrome.csi / chrome.loadTimes /
 *      navigator.plugins / navigator.languages / navigator.permissions / navigator.vendor /
 *      webgl.vendor / iframe.contentWindow / window.outerdimensions / media.codecs / sourceurl）
 * 2. rebrowser-patches / patchright 的结论：CDP 层面不要 Runtime.enable，
 *    并把 UA 与 userAgentMetadata 一起覆盖，否则 JS 里的 navigator.userAgentData
 *    与 HTTP 头 Sec-CH-UA 会互相矛盾。
 *
 * 本文件不追求「绝对不可检测」，只消除 Electron 与真实 Chrome 之间
 * 我们自己造成的硬性差异（最致命的是 UA 版本与 UA-CH 不一致）。
 */
'use strict';

const { app } = require('electron');

/** Electron 内置的 Chromium 版本，用它而不是写死一个假版本 */
function chromiumVersion() {
  return process.versions.chrome || '130.0.6723.191';
}

function chromiumMajor() {
  return chromiumVersion().split('.')[0];
}

/** 与真实 Chrome 一致的 UA 字符串 */
function chromeUserAgent() {
  return (
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 ' +
    `(KHTML, like Gecko) Chrome/${chromiumVersion()} Safari/537.36`
  );
}

/** 与 UA 严格对应的 userAgentMetadata（browser 侧与 header 侧必须一致） */
function userAgentMetadata() {
  const major = chromiumMajor();
  const full = chromiumVersion();
  return {
    brands: [
      { brand: 'Not?A_Brand', version: '99' },
      { brand: 'Chromium', version: major },
      { brand: 'Google Chrome', version: major },
    ],
    fullVersionList: [
      { brand: 'Not?A_Brand', version: '99.0.0.0' },
      { brand: 'Chromium', version: full },
      { brand: 'Google Chrome', version: full },
    ],
    platform: 'Windows',
    platformVersion: '15.0.0',
    architecture: 'x86',
    model: '',
    mobile: false,
    bitness: '64',
    wow64: false,
  };
}

/**
 * 启动前必须执行：去掉 --enable-automation，加上 AutomationControlled 关闭位。
 * 只能在 app ready 之前调用。
 */
function applyAppSwitches() {
  app.commandLine.appendSwitch('disable-blink-features', 'AutomationControlled');

  // 移除 Electron/Chromium 默认会加上的自动化痕迹开关
  const args = app.commandLine;
  for (const flag of ['enable-automation', 'enable-blink-features']) {
    try {
      args.removeSwitch(flag);
    } catch {
      /* 老版本没有 removeSwitch 时忽略 */
    }
  }
}

/** 注入到每个新文档的伪装脚本（在页面脚本之前执行）
 *
 * 设计原则（血泪教训）：**只补真正缺失的，其余一律用真实值**。
 *
 * 之前把 webdriver / languages / hardwareConcurrency / deviceMemory /
 * plugins / WebGL 都改成了「规范值」，结果：
 *   - hardwareConcurrency 主线程 8、Worker 真实 20 → inconsistentWebWorkerNavigatorProperty FAIL
 *   - deviceMemory 主线程 8、Worker undefined → 同上
 *   - webdriver 原生本来就是 false，多改一次反被 fpscanner 判 FAIL
 *   - WebGL 硬编码 UHD 630，而真机是 770 → 自相矛盾
 *
 * 现在只做三件事：
 *   1) 补齐 Electron 缺失的 window.chrome（runtime / app / csi / loadTimes）
 *   2) iframe.contentWindow 同样带上 chrome
 *   3) 清理 Electron 注入的 node 全局，并保护 Function.prototype.toString
 */
function stealthScript() {
  return `(() => {
  // ── 保护重写后的函数不被 toString() 识破 ──────────────
  const nativeToString = Function.prototype.toString;
  const patched = new WeakMap();
  const markNative = (fn, name) => {
    try { patched.set(fn, 'function ' + name + '() { [native code] }'); } catch (e) {}
    return fn;
  };
  const safeToString = markNative(function toString() {
    if (patched.has(this)) return patched.get(this);
    return nativeToString.call(this);
  }, 'toString');
  try {
    Object.defineProperty(Function.prototype, 'toString', {
      value: safeToString, writable: true, configurable: true,
    });
  } catch (e) {}

  // ── 1. window.chrome 补齐（Electron 里是空对象）──
  try {
    if (!window.chrome) {
      Object.defineProperty(window, 'chrome', { value: {}, writable: true, configurable: true });
    }
    const chrome = window.chrome;

    if (!chrome.runtime) {
      const STATIC = {
        OnInstalledReason: {
          CHROME_UPDATE: 'chrome_update', INSTALL: 'install',
          SHARED_MODULE_UPDATE: 'shared_module_update', UPDATE: 'update',
        },
        OnRestartRequiredReason: { APP_UPDATE: 'app_update', OS_UPDATE: 'os_update', PERIODIC: 'periodic' },
        PlatformArch: { ARM: 'arm', ARM64: 'arm64', MIPS: 'mips', MIPS64: 'mips64', X86_32: 'x86-32', X86_64: 'x86-64' },
        PlatformOs: { ANDROID: 'android', CROS: 'cros', LINUX: 'linux', MAC: 'mac', OPENBSD: 'openbsd', WIN: 'win' },
        RequestUpdateCheckStatus: { NO_UPDATE: 'no_update', THROTTLED: 'throttled', UPDATE_AVAILABLE: 'update_available' },
      };
      const runtime = {
        id: undefined,
        connect: markNative(function connect() {
          return { name: '', onDisconnect: { addListener() {} }, onMessage: { addListener() {} }, postMessage() {}, disconnect() {} };
        }, 'connect'),
        sendMessage: markNative(function sendMessage() {}, 'sendMessage'),
      };
      Object.assign(runtime, STATIC);
      try { Object.defineProperty(chrome, 'runtime', { value: runtime, writable: true, configurable: true }); } catch (e) {}
    }

    if (!chrome.app) {
      const appStub = {
        isInstalled: false,
        InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
        RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        getDetails: markNative(function getDetails() { return null; }, 'getDetails'),
        getIsInstalled: markNative(function getIsInstalled() { return false; }, 'getIsInstalled'),
        runningState: markNative(function runningState() { return 'cannot_run'; }, 'runningState'),
      };
      try { Object.defineProperty(chrome, 'app', { value: appStub, writable: true, configurable: true }); } catch (e) {}
    }

    if (!chrome.csi) {
      const csi = markNative(function csi() {
        return { onloadT: Date.now(), pageT: performance.now(), startE: Date.now(), tran: 15 };
      }, 'csi');
      try { Object.defineProperty(chrome, 'csi', { value: csi, writable: true, configurable: true }); } catch (e) {}
    }

    if (!chrome.loadTimes) {
      const loadTimes = markNative(function loadTimes() {
        const nav = performance.timing || {};
        const toSec = (ms) => (typeof ms === 'number' ? ms / 1000 : 0);
        return {
          commitLoadTime: toSec(nav.responseStart),
          connectionInfo: 'h2',
          finishDocumentLoadTime: toSec(nav.domContentLoadedEventEnd),
          finishLoadTime: toSec(nav.loadEventEnd),
          firstPaintAfterLoadTime: 0,
          firstPaintTime: toSec(nav.responseStart),
          navigationType: 'Other',
          npnNegotiatedProtocol: 'h2',
          requestTime: toSec(nav.navigationStart),
          startLoadTime: toSec(nav.navigationStart),
          wasAlternateProtocolAvailable: false,
          wasFetchedViaSpdy: true,
          wasNpnNegotiated: true,
        };
      }, 'loadTimes');
      try { Object.defineProperty(chrome, 'loadTimes', { value: loadTimes, writable: true, configurable: true }); } catch (e) {}
    }
  } catch (e) {}

  // ── 2. iframe.contentWindow 也要有 chrome ──
  try {
    const desc = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'contentWindow');
    if (desc && desc.get) {
      const origGet = desc.get;
      Object.defineProperty(HTMLIFrameElement.prototype, 'contentWindow', {
        get: markNative(function () {
          const win = origGet.call(this);
          try {
            if (win && !win.chrome) {
              Object.defineProperty(win, 'chrome', { value: window.chrome, configurable: true });
            }
          } catch (e) {}
          return win;
        }, 'get contentWindow'),
        configurable: true,
      });
    }
  } catch (e) {}

  // ── 3. WorkerNavigator 补齐 ──
  // Electron 的 WorkerNavigator 缺 vendor / webdriver，而真实 Chrome 的 Worker 里两者都有。
  // 主线程有、Worker 里没有 → inconsistentWebWorkerNavigatorPropery 判 FAIL。
  //
  // 做法：只包装 blob: 形式的 worker（内容是字符串、自包含，无相对路径依赖），
  // 用 importScripts 把原脚本装回来。http(s) worker 原样放行，避免影响相对路径解析。
  try {
    const PREAMBLE =
      'try{' +
      'var __np=Object.getPrototypeOf(self.navigator);' +
      'Object.defineProperty(__np,"vendor",{get:function(){return "Google Inc.";},configurable:true,enumerable:true});' +
      'Object.defineProperty(__np,"webdriver",{get:function(){return false;},configurable:true,enumerable:true});' +
      '}catch(e){};';

    const OrigBlob = window.Blob;
    const OrigWorker = window.Worker;
    const origCreate = URL.createObjectURL.bind(URL);

    const WrappedWorker = markNative(function Worker(url, opts) {
      try {
        if (typeof url === 'string' && url.indexOf('blob:') === 0) {
          const src = PREAMBLE + 'importScripts(' + JSON.stringify(url) + ');';
          const nb = new OrigBlob([src], { type: 'text/javascript' });
          return new OrigWorker(origCreate(nb), opts);
        }
      } catch (e) {}
      return new OrigWorker(url, opts);
    }, 'Worker');
    WrappedWorker.prototype = OrigWorker.prototype;
    try { Object.defineProperty(window, 'Worker', { value: WrappedWorker, writable: true, configurable: true }); } catch (e) {}
  } catch (e) {}

  // ── 4. 清理 Electron 注入的 node 全局 ──
  for (const key of ['process', 'require', 'module', 'Buffer', 'global', '__electron', 'electron']) {
    try {
      const d = Object.getOwnPropertyDescriptor(window, key);
      if (d && d.configurable) delete window[key];
      else if (d) Object.defineProperty(window, key, { value: undefined, configurable: true, writable: true });
    } catch (e) {}
  }

  // ── 5. outer 尺寸为 0 时（隐藏窗口）才修正 ──
  try {
    if (window.outerWidth === 0 || window.outerHeight === 0) {
      Object.defineProperty(window, 'outerWidth', {
        get: markNative(function () { return innerWidth + 16; }, 'get outerWidth'), configurable: true,
      });
      Object.defineProperty(window, 'outerHeight', {
        get: markNative(function () { return innerHeight + 88; }, 'get outerHeight'), configurable: true,
      });
    }
  } catch (e) {}
})();`;
}

/**
 * 给一个 webContents 装上伪装。
 *
 * 执行顺序（实测必需，顺序错了会挂住或无效果）：
 *   1. 先确保有一个已加载的空白文档（未加载时 Page.enable 会永不返回）
 *   2. attach CDP
 *   3. Page.enable
 *   4. Emulation.setUserAgentOverride（同时覆盖 UA 与 userAgentMetadata）
 *   5. Page.addScriptToEvaluateOnNewDocument（此后每个新文档先跑伪装脚本）
 *
 * 不调用 Runtime.enable（rebrowser/patchright 指出的主要 CDP 泄漏点）。
 */
async function hardenWebContents(wc) {
  const withTimeout = (promise, ms, label) =>
    Promise.race([
      promise,
      new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} 超时`)), ms)),
    ]);

  // 1. 空白文档占位
  try {
    const current = wc.getURL();
    if (!current || current === '') {
      await wc.loadURL('about:blank');
    }
  } catch {
    /* 忽略：已有文档即可 */
  }

  // 2. attach
  try {
    if (!wc.debugger.isAttached()) wc.debugger.attach('1.3');
  } catch (err) {
    return { ok: false, message: `CDP 附加失败：${err.message}` };
  }

  // 3. Page.enable
  try {
    await withTimeout(wc.debugger.sendCommand('Page.enable'), 6000, 'Page.enable');
  } catch (err) {
    return { ok: false, message: `Page.enable 失败：${err.message}` };
  }

  // 4. UA + UA-CH 一起覆盖（只改 UA 字符串会和 navigator.userAgentData 矛盾）
  //
  // 注意：**不要传 acceptLanguage**。
  // 传了 'zh-CN,zh,en' 后主线程 navigator.languages 变成 zh-CN,zh,en，
  // 而 Web Worker 里依旧是系统真实值 zh-CN,zh-Hans-CN，
  // 于是 bot.incolumitas.com 的 inconsistentWebWorkerNavigatorPropery 直接判 FAIL。
  try {
    await withTimeout(
      wc.debugger.sendCommand('Emulation.setUserAgentOverride', {
        userAgent: chromeUserAgent(),
        platform: 'Win32',
        userAgentMetadata: userAgentMetadata(),
      }),
      6000,
      'UA-override'
    );
  } catch (err) {
    return { ok: false, message: `UA 覆盖失败：${err.message}` };
  }

  // 兜底：让 webContents 自身的 UA 也不带 Electron 字样
  try {
    wc.setUserAgent(chromeUserAgent());
  } catch {
    /* ignore */
  }

  // 5. 每个新文档前注入伪装脚本
  try {
    await withTimeout(
      wc.debugger.sendCommand('Page.addScriptToEvaluateOnNewDocument', {
        source: stealthScript(),
      }),
      6000,
      'inject'
    );
  } catch (err) {
    return { ok: false, message: `脚本注入失败：${err.message}` };
  }

  // 6. 关键：addScript 只对**之后**的文档生效，而步骤 1 已经加载了一个文档，
  //    必须重新加载，否则当前页面根本没有伪装（chrome.runtime、languages 都会是原样）。
  try {
    const current = wc.getURL();
    await wc.loadURL(current && current !== '' ? current : 'about:blank');
  } catch {
    /* 重新加载失败不影响后续导航，因为后续 loadURL 会重新应用 */
  }

  return { ok: true, message: '伪装已生效' };
}

/** 自检：返回当前页面的可检测特征，供日志与界面核对 */
async function probe(wc) {
  try {
    const raw = await wc.executeJavaScript(`JSON.stringify({
      ua: navigator.userAgent,
      brands: navigator.userAgentData ? navigator.userAgentData.brands.map(b => b.brand + ':' + b.version) : null,
      webdriver: navigator.webdriver,
      hasRuntime: !!(window.chrome && window.chrome.runtime),
      hasLoadTimes: typeof (window.chrome || {}).loadTimes === 'function',
      hasCsi: typeof (window.chrome || {}).csi === 'function',
      plugins: navigator.plugins.length,
      languages: navigator.languages,
      hasProcess: typeof window.process,
      webglVendor: (() => {
        try {
          const c = document.createElement('canvas').getContext('webgl');
          const d = c.getExtension('WEBGL_debug_renderer_info');
          return c.getParameter(d.UNMASKED_VENDOR_WEBGL);
        } catch (e) { return null; }
      })(),
      outer: [window.outerWidth, window.outerHeight],
      inner: [window.innerWidth, window.innerHeight]
    })`);
    return JSON.parse(raw || '{}');
  } catch (err) {
    return { error: err.message };
  }
}

/** 自检：明显不符合真实 Chrome 的地方，返回问题列表 */
function auditProbe(p) {
  const issues = [];
  if (!p || p.error) return [`无法自检：${p && p.error}`];
  if (/Electron/i.test(p.ua || '')) issues.push('UA 仍含 Electron 字样');
  if (!p.brands || !p.brands.some((b) => b.startsWith('Google Chrome'))) issues.push('UA-CH 缺少 Google Chrome 品牌');
  if (p.webdriver !== false) issues.push('navigator.webdriver 未隐藏');
  if (!p.hasRuntime) issues.push('window.chrome.runtime 缺失');
  if (!p.hasLoadTimes) issues.push('chrome.loadTimes 缺失');
  if (!p.plugins) issues.push('navigator.plugins 为空');
  if (p.hasProcess !== 'undefined') issues.push('window.process 泄漏');
  if (Array.isArray(p.outer) && p.outer[0] === 0) issues.push('outerWidth 为 0');
  return issues;
}

module.exports = {
  applyAppSwitches,
  hardenWebContents,
  probe,
  auditProbe,
  chromeUserAgent,
  chromiumVersion,
  chromiumMajor,
  userAgentMetadata,
  stealthScript,
};
