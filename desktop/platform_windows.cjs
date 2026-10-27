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
      // 用户主动要看：真正显示 + 置顶 + 进任务栏。
      // 只用 focus() 不够 —— 主窗口最大化时子窗口会被压在后面，看起来「点了没反应」。
      bringToFront(platformId, existing);
      guardVisible(platformId);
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

  // 后台拉取：可见但不激活（用户可以继续在原来的窗口里打字）
  // 用户主动查看：必须真正 show() —— showInactive 不把窗口提到前台，
  // 主窗口最大化时会把它压在后面，表现为「点了没反应」
  try {
    if (focused) {
      bringToFront(platformId, win);
      guardVisible(platformId);
    } else {
      win.showInactive();
    }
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
    if (focused) bringToFront(platformId, win);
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
    clearGuard(platformId);
    win.setAlwaysOnTop(false);
    win.hide();
  } catch {
    /* ignore */
  }
}

/** 需要用户介入（过验证/登录）时重新显示，但仍不抢焦点 */
function resurface(platformId) {
  const win = getWindow(platformId);
  if (!win || win.isDestroyed()) return;
  // 需要用户介入（过验证/登录）时必须真正可见且压在最上面，
  // 只用 showInactive 会被主窗口盖住，用户找不到能操作的窗口。
  bringToFront(platformId, win);
  guardVisible(platformId);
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
/**
 * 把窗口真正拿到用户面前。
 *
 * 为什么不能只用 show() + focus()：Windows 上非前台进程调 focus() 经常被忽略，
 * 窗口就停在主窗口**后面** —— 用户看到的是「点了没反应」。
 * 实测：visible=true 但 focused=false，bounds 正常，就是被压着。
 *
 * 所以这里用 置顶 + moveTop + focus，并在 1.5 秒后校验一次：
 * 如果还是没抢到焦点（系统拒绝），就维持置顶，让用户至少能点到它。
 */
function bringToFront(platformId, win = null) {
  const target = win || getWindow(platformId);
  if (!target || target.isDestroyed()) return { ok: false, reason: 'no-window' };

  try {
    if (target.isMinimized()) target.restore();
    target.setSkipTaskbar(false);
    target.setOpacity(1);
    if (!target.isVisible()) target.show();
    target.show();
    target.setAlwaysOnTop(true, 'normal');
    target.moveTop();
    target.focus();
  } catch (err) {
    logger.warn('session', 'bring-front-fail', `置前失败：${err.message}`, { platform: platformId });
    return { ok: false, reason: err.message };
  }

  logger.info('session', 'bring-front', `内置视窗已置于前台：${platformId}`, {
    platform: platformId,
    detail: { bounds: target.getBounds(), visible: target.isVisible() },
  });
  return { ok: true };
}

/**
 * 看护：用户主动打开的窗口，在一段时间内如果被最小化/隐藏就重新拉起来。
 *
 * 实测现象：bringToFront 之后窗口会短暂正常，约 3 秒后被系统或其它窗口
 * 最小化（我们的日志里没有任何 hide/minimize 调用）。不追根因，直接看护。
 */
const guards = new Map();

function guardVisible(platformId, durationMs = 30 * 60 * 1000) {
  clearGuard(platformId);
  const deadline = Date.now() + durationMs;
  const timer = setInterval(() => {
    const win = getWindow(platformId);
    if (!win || Date.now() > deadline) {
      clearGuard(platformId);
      return;
    }
    try {
      const minimized = win.isMinimized();
      const hidden = !win.isVisible();
      if (minimized || hidden) {
        logger.info('session', 'reguard', `窗口被最小化/隐藏，重新拉起：${platformId}`, {
          platform: platformId,
          detail: { minimized, visible: !hidden },
        });
        if (minimized) win.restore();
        win.show();
        win.setAlwaysOnTop(true, 'normal');
        win.moveTop();
        // 只在「被最小化」时抢一次焦点：普通隐藏只需显示，避免反复打断用户输入
        if (minimized) win.focus();
      }
    } catch {
      clearGuard(platformId);
    }
  }, 400);
  if (typeof timer.unref === 'function') timer.unref();
  guards.set(platformId, timer);
}

function clearGuard(platformId) {
  const t = guards.get(platformId);
  if (t) {
    clearInterval(t);
    guards.delete(platformId);
  }
}

function showToUser(platformId) {
  const win = getWindow(platformId);
  if (!win) return false;
  applyMode(win, false, true);
  modes.set(platformId, 'visible');
  bringToFront(platformId, win);
  guardVisible(platformId);
  return true;
}

/**
 * 窗口诊断：用户报「点不了」时先看这几个字段。
 * visible=false → 根本没显示；visible=true 但 focused=false 且被遮挡 → 被压在后面。
 */
function diagnoseWindows() {
  const out = [];
  for (const [platformId, win] of windows.entries()) {
    if (!win || win.isDestroyed()) {
      out.push({ platform: platformId, destroyed: true });
      continue;
    }
    let bounds = null;
    try { bounds = win.getBounds(); } catch { /* ignore */ }
    out.push({
      platform: platformId,
      visible: win.isVisible(),
      focused: win.isFocused(),
      minimized: win.isMinimized(),
      alwaysOnTop: win.isAlwaysOnTop(),
      bounds,
      mode: modes.get(platformId),
      url: (() => { try { return win.webContents.getURL(); } catch { return ''; } })(),
      title: (() => { try { return win.getTitle(); } catch { return ''; } })(),
    });
  }
  return out;
}

module.exports = {
  bringToFront,
  guardVisible,
  clearGuard,
  diagnoseWindows, ensureWindow, getWindow, navigateTo, releaseFocus, showToUser, hideWindow, resurface, windows };
