/**
 * 平台内置视窗管理
 *
 * 三种模式：
 *   background（默认）—— 真实不透明窗口 + showInactive：**不抢焦点、不打断用户正在做的事**，
 *                        但窗口客观存在于屏幕上（实测必须如此，见下）。
 *   visible          —— show() + focus()，用户点「打开内置视窗」要亲自登录/过验证时用。
 *   silent           —— opacity 0.01 + skipTaskbar。**实测会导致站点判为不可见并跳验证**，默认不用。
 *   headless         —— show:false。**不要用于抓取**：输入事件被丢弃，行为特征做不出来。
 *
 * 三种被否决的做法（都实测过）：
 *   - show:false / opacity 0.01：mouseEventCount 只登记 1/16，scrollCount=0，直接跳验证
 *   - 窗口移到屏幕外：同样跳验证（离屏窗口的渲染与事件被降级）
 *   - focus()：能过，但会抢走用户键盘焦点，打断正在输入的内容
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { BrowserWindow } = require('electron');
const stealth = require('./stealth.cjs');
const humanizeMod = require('./humanize.cjs');
const logger = require('./logger.cjs');
const { PLATFORMS, getSession } = require('./session_manager.cjs');

const windows = new Map();
// 记下每个平台的窗口用途：'background'（抓取，抓完隐藏）或 'visible'（用户手动打开）
const modes = new Map();

function isAlive(win) {
  return !!win && !win.isDestroyed() && win.webContents && !win.webContents.isDestroyed();
}

function getWindow(platformId) {
  const win = windows.get(platformId);
  return isAlive(win) ? win : null;
}

function applyMode(win, silent, focused) {
  try {
    if (silent) {
      win.setOpacity(0.01);
      win.setSkipTaskbar(true);
    } else if (!focused) {
      // 后台抓取：可见但不进任务栏、不激活
      win.setOpacity(1);
      win.setSkipTaskbar(true);
      if (!win.isVisible()) win.showInactive();
    } else {
      win.setOpacity(1);
      win.setSkipTaskbar(false);
      win.show();
      win.focus();
    }
  } catch {
    /* 某些平台不支持 setOpacity/setSkipTaskbar，忽略 */
  }
}

/**
 * 取或建该平台的内置视窗。
 * @param {string} platformId
 * @param {BrowserWindow|null} parentWindow
 * @param {{focus?:boolean, silent?:boolean}} opts
 */
async function ensureWindow(platformId, parentWindow = null, opts = {}) {
  const silent = opts.silent === true; // 保留但默认不用（实测会跳验证）
  const focused = opts.focus === true; // 只有用户主动要看时才 focus
  const existing = getWindow(platformId);

  if (existing) {
    // 模式切换（例如用户点「打开内置视窗」要看）
    const nextMode = focused ? 'visible' : 'background';
    if (modes.get(platformId) !== nextMode) {
      applyMode(existing, silent, focused);
      modes.set(platformId, nextMode);
    }
    if (opts.focus) {
      // 用户主动要看：把已隐藏的窗口重新显示并激活
      try {
        if (!existing.isVisible()) existing.show();
        existing.focus();
      } catch {
        /* ignore */
      }
    } else {
      // 后台拉取：只保证可见且不激活
      try {
        if (!existing.isVisible()) existing.showInactive();
      } catch {
        /* ignore */
      }
    }
    return { win: existing, hardened: true, audit: [] };
  }

  const meta = PLATFORMS[platformId];
  if (!meta) throw new Error(`未知平台：${platformId}`);

  const ses = getSession(platformId);

  // 放在屏幕右下角、尺寸收小：`showInactive` 不抢焦点，但仍会占据一块可见区域，
  // 尽量少遮挡。绝不移到屏幕外（实测会跳验证）。
  const { screen } = require('electron');
  let bounds = { x: undefined, y: undefined, width: 1000, height: 740 };
  try {
    const area = screen.getPrimaryDisplay().workArea;
    bounds = {
      width: 1000,
      height: 740,
      x: Math.round(area.x + area.width - 1000 - 24),
      y: Math.round(area.y + area.height - 740 - 24),
    };
  } catch {
    /* 取不到屏幕信息就用默认尺寸 */
  }

  const iconPath = path.resolve(__dirname, 'assets/icon.png');
  const win = new BrowserWindow({
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    ...bounds,
    show: false,
    opacity: silent ? 0.01 : 1,
    // 后台模式也不占用任务栏：opacity 保持 1（站点要求页面可见），但不显示按钮、不抢焦点
    skipTaskbar: !focused || silent,
    title: `[内置浏览器] ${meta.name}`,
    parent: parentWindow && !parentWindow.isDestroyed() ? parentWindow : undefined,
    webPreferences: {
      session: ses,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      images: true,
      backgroundThrottling: false,
    },
  });

  windows.set(platformId, win);
  modes.set(platformId, focused ? 'visible' : 'background');

  // 禁止页面开新窗口：拟人点击一旦命中促销横幅，window.open 会弹出子窗口
  try {
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  } catch {
    /* 旧版本不支持时忽略 */
  }

  win.on('closed', () => {
    windows.delete(platformId);
    modes.delete(platformId);
  });

  // 可见但不激活：用户可以继续在原来的窗口里打字
  try {
    win.showInactive();
  } catch {
    /* ignore */
  }

  const hardenResult = await stealth.hardenWebContents(win.webContents);
  logger.info(
    'session',
    'harden',
    hardenResult.ok ? `指纹伪装已生效：${meta.name}` : `指纹伪装不完整：${hardenResult.message}`,
    { platform: platformId, detail: { ...hardenResult, chromium: stealth.chromiumVersion(), silent } }
  );

  // 有些站（淘宝）先开首页再跳搜索页，会返回未渲染的空壳；这类平台直接进目标页
  const skipHome = opts.skipHome === true;
  if (!skipHome) {
    try {
      await win.loadURL(meta.homeUrl);
    } catch (err) {
      logger.warn('session', 'home-load-fail', `打开首页失败：${err.message}`, { platform: platformId });
    }
  }

  // 首页加载完成后：先聚焦并做一轮拟人行为，再自检
  let audit = [];
  let behavior = null;
  if (skipHome) {
    logger.debug('session', 'skip-home', `跳过首页暖场，直接进目标页：${meta.name}`, { platform: platformId });
    humanizeMod.focusWindow(win);
    return { win, hardened: hardenResult.ok, audit, behavior };
  }
  try {
    humanizeMod.focusWindow(win); // 只保证可见 + 不透明，不抢焦点
    if (focused) win.focus();
    await new Promise((r) => setTimeout(r, 600));
    const act = await humanizeMod.humanize(win, { moves: 14, scrolls: 2, clicks: 0 });
    behavior = await humanizeMod.readBehaviorSignals(win);
    logger.info('session', 'humanize', `已注入初始拟人行为：移动 ${act.moved} 次`, {
      platform: platformId,
      detail: { act, behavior },
    });
  } catch (err) {
    logger.warn('session', 'humanize-fail', `拟人行为注入失败：${err.message}`, { platform: platformId });
  }

  try {
    const probe = await stealth.probe(win.webContents);
    audit = stealth.auditProbe(probe);
    logger.info(
      'session',
      'fingerprint-audit',
      audit.length ? `特征自检发现 ${audit.length} 处差异` : '特征自检通过（无 Electron 痕迹）',
      { platform: platformId, detail: { probe, issues: audit } }
    );
  } catch (err) {
    logger.warn('session', 'fingerprint-audit-fail', `特征自检失败：${err.message}`, { platform: platformId });
  }

  logger.info('session', 'open-window', `打开内置视窗：${meta.name}${silent ? '（静默）' : ''}`, {
    platform: platformId,
    detail: { homeUrl: meta.homeUrl, partition: `persist:${platformId}`, silent },
  });

  return { win, hardened: hardenResult.ok, audit, behavior };
}

/** 把窗口导航到指定地址（用于「去验证」按钮）并把窗口显出来 */
async function navigateTo(platformId, url, parentWindow = null) {
  const { win } = await ensureWindow(platformId, parentWindow, { focus: true, silent: false });
  try {
    await win.loadURL(url);
  } catch (err) {
    logger.warn('session', 'navigate-fail', `导航失败：${err.message}`, {
      platform: platformId,
      detail: { url },
    });
  }
  win.focus();
  return { ok: true, message: `已在内置视窗打开 ${url}` };
}

/**
 * 页面加载完成、拟人行为做完之后立刻隐藏（提取阶段不需要显示）。
 * 实测：隐藏后 executeJavaScript 仍能正常读 DOM（1688 48 条 / 淘宝 15 条 / 京东 30 条）。
 */
function hideWindow(platformId) {
  const win = getWindow(platformId);
  if (!win || win.isDestroyed()) return;
  if (modes.get(platformId) === 'visible') return; // 用户主动打开的窗口保持可见
  try {
    win.hide();
  } catch {
    /* ignore */
  }
}

/** 需要用户介入（过验证/登录）时重新显示，但仍不抢焦点 */
function resurface(platformId) {
  const win = getWindow(platformId);
  if (!win || win.isDestroyed()) return;
  try {
    if (!win.isVisible()) win.showInactive();
    win.setOpacity(1);
  } catch {
    /* ignore */
  }
}

/**
 * 抓取结束后把窗口藏起来。
 *
 * 不用 opacity/离屏（都被实测证伪），而是直接 hide：
 * 下次拉取前 focusWindow 会 showInactive 重新显示，窗口仍在屏幕内，
 * 所以不会触发「不可见页面」的风控判定。
 */
function releaseFocus(platformId) {
  const win = getWindow(platformId);
  if (!win) return;
  try {
    win.blur();
    if (modes.get(platformId) === 'background') win.hide(); // 用户手动打开的窗口保持可见
  } catch {
    /* ignore */
  }
}

/** 把窗口真正显示给用户（用户点「打开内置视窗」时） */
function showToUser(platformId) {
  const win = getWindow(platformId);
  if (!win) return false;
  applyMode(win, false, true);
  modes.set(platformId, 'visible');
  win.show();
  win.focus();
  return true;
}

module.exports = { ensureWindow, getWindow, navigateTo, releaseFocus, showToUser, hideWindow, resurface, windows };
