/**
 * 拟人行为注入
 *
 * 为什么需要：
 * 购物党的 dfp（设备指纹对象）里记录的是**行为**字段：
 *   mouseEventCount / mouseEventTrusted / mouseDownCount / scrollCount
 *   keyDownCount / windowFocus / windowBlur / touchEventTrusted
 * 窗口打开后鼠标零移动 → mouseEventCount=0、mouseEventTrusted=false
 * → 站点判定「当前访问行为异常」，搜索页直接跳滑块验证。
 *
 * 关键点：JS 里 dispatch 的 MouseEvent 的 isTrusted 恒为 false，
 * 只有走浏览器输入管道才是可信事件。所以用 webContents.sendInputEvent，
 * 它产生的事件 isTrusted = true（实测 mouseEventTrusted 从 false 变 true）。
 */
'use strict';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rand = (min, max) => min + Math.random() * (max - min);

/**
 * 找一个「不会触发跳转/提交」的空白点位。
 * 血泪教训：盲目点击可能命中促销横幅链接，直接 window.open 弹出新窗口。
 */
async function findSafeClickPoint(win, W, H, preferX, preferY) {
  const candidates = [
    [preferX, preferY],
    [Math.round(W * 0.03), Math.round(H * 0.96)],
    [Math.round(W * 0.5), Math.round(H * 0.985)],
    [Math.round(W * 0.97), Math.round(H * 0.96)],
    [Math.round(W * 0.03), Math.round(H * 0.55)],
  ];

  for (const [cx, cy] of candidates) {
    const x = Math.max(2, Math.min(W - 2, Math.round(cx)));
    const y = Math.max(2, Math.min(H - 2, Math.round(cy)));
    try {
      const safe = await Promise.race([
        win.webContents.executeJavaScript(`(() => {
          const el = document.elementFromPoint(${x}, ${y});
          if (!el) return false;
          if (el.closest('a, button, input, textarea, select, label, [onclick], [role="button"], [role="link"]')) return false;
          return true;
        })()`),
        sleep(1500).then(() => false),
      ]);
      if (safe) return { x, y };
    } catch {
      /* 取不到元素就试下一个点 */
    }
  }
  return null;
}

/**
 * 让窗口进入「可见但不抢焦点」状态。
 *
 * 实测结论（购物党搜索页是否跳验证）：
 *   opacity 0.01 + showInactive        → 跳验证（页面被当成不可见，输入事件被降级）
 *   opacity 1    + showInactive        → 正常，hasFocus=false 也没问题
 *   opacity 1    + 移到屏幕外           → 跳验证
 *   opacity 1    + focus()（抢焦点）    → 正常，但会打断用户正在打字
 *
 * 所以：**必须真实不透明 + 必须留在屏幕可见区域**，但**不需要抢焦点**。
 * 这也是「窗口置底、不影响当前工作」能成立的前提。
 */
function focusWindow(win) {
  try {
    if (!win || win.isDestroyed()) return false;
    if (win.isMinimized()) win.restore();
    if (!win.isVisible()) win.showInactive();
    win.setOpacity(1);
    // 不再调用 win.focus()：抢焦点会打断用户输入
    return true;
  } catch {
    return false;
  }
}

/**
 * 尝试拖动简单滑块（如 1688「按住滑块拖到最右边」）。
 *
 * 只适用于「拖到底」型滑块，不适用于拼图对齐型（那需要图像识别）。
 * 完全用 webContents.sendInputEvent，事件 isTrusted=true。
 *
 * @returns {Promise<{ok:boolean, message:string, after?:string}>}
 */
async function dragSlider(win) {
  if (!win || win.isDestroyed()) return { ok: false, message: '窗口不可用' };

  const RESOLVE = `(() => {
    const sels = [
      '#nc_1_n1z', '.nc_iconfont.btn_slide', '.btn_slide',
      '[class*="slider"] [class*="btn"]', '[class*="slide"] [class*="handle"]',
      '[class*="nc-lang-cnt"]', '.slider-btn'
    ];
    for (const s of sels) {
      const el = document.querySelector(s);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 4 && r.height > 4) {
        return JSON.stringify({
          found: true, sel: s,
          x: Math.round(r.left + r.width / 2),
          y: Math.round(r.top + r.height / 2),
          width: Math.round(r.width),
          trackWidth: Math.round((el.parentElement ? el.parentElement.getBoundingClientRect().width : r.width * 6))
        });
      }
    }
    return JSON.stringify({ found: false });
  })()`;

  let info;
  try {
    const raw = await Promise.race([
      win.webContents.executeJavaScript(RESOLVE),
      sleep(3000).then(() => '{"found":false,"timeout":true}'),
    ]);
    info = JSON.parse(raw || '{}');
  } catch (err) {
    return { ok: false, message: `定位滑块失败：${err.message}` };
  }

  if (!info.found) {
    return { ok: false, message: '当前页面没找到可拖动的滑块控件' };
  }

  const startX = info.x;
  const startY = info.y;
  const distance = Math.max(180, Math.min(420, (info.trackWidth || 300) - (info.width || 40) - 4));

  try {
    win.webContents.sendInputEvent({ type: 'mouseMove', x: startX, y: startY });
    await sleep(rand(120, 220));
    win.webContents.sendInputEvent({ type: 'mouseDown', x: startX, y: startY, button: 'left', clickCount: 1 });
    await sleep(rand(90, 160));

    const steps = 26;
    for (let i = 1; i <= steps; i++) {
      if (win.isDestroyed()) return { ok: false, message: '窗口已关闭' };
      // ease-out：先快后慢，接近人手松手前的减速
      const t = i / steps;
      const eased = 1 - Math.pow(1 - t, 2.2);
      const x = Math.round(startX + distance * eased);
      const y = startY + Math.round(rand(-1, 1));
      win.webContents.sendInputEvent({ type: 'mouseMove', x, y, button: 'left' });
      await sleep(rand(12, 34));
    }

    await sleep(rand(120, 200));
    win.webContents.sendInputEvent({
      type: 'mouseUp',
      x: startX + distance,
      y: startY,
      button: 'left',
      clickCount: 1,
    });
    await sleep(1800);

    let after = '';
    try {
      after = await Promise.race([
        win.webContents.executeJavaScript('location.href'),
        sleep(3000).then(() => ''),
      ]);
    } catch {
      /* ignore */
    }

    const stillBlocked = /punish|_____tmd_____|verify|slider/i.test(after || '');
    return {
      ok: !stillBlocked,
      message: stillBlocked ? '已尝试拖动，但仍在验证页；这类滑块可能识别了轨迹' : '已拖动滑块',
      after,
      sel: info.sel,
    };
  } catch (err) {
    return { ok: false, message: `拖动失败：${err.message}` };
  }
}

/**
 * 生成一段拟人鼠标轨迹 + 滚动 + 偶尔点击。
 * @param {BrowserWindow} win
 * @param {{moves?:number, scrolls?:number, clicks?:number, keys?:number}} opts
 */
async function humanize(win, opts = {}) {
  if (!win || win.isDestroyed()) return { ok: false, message: '窗口不可用' };

  const moves = opts.moves ?? 18;
  const scrolls = opts.scrolls ?? 2;
  const clicks = opts.clicks ?? 1;
  const keys = opts.keys ?? 0;

  let bounds;
  try {
    bounds = win.getContentBounds();
  } catch {
    bounds = { width: 1280, height: 800 };
  }
  const W = Math.max(400, bounds.width || 1280);
  const H = Math.max(400, bounds.height || 800);

  let x = rand(W * 0.15, W * 0.6);
  let y = rand(H * 0.15, H * 0.45);
  let moved = 0;

  try {
    // 先落一次初始位置，避免从 (0,0) 跳变
    win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
    await sleep(rand(40, 90));

    for (let i = 0; i < moves; i++) {
      if (win.isDestroyed()) return { ok: false, message: '窗口已关闭' };
      // 带惯性的小幅漂移：先大后小，更像人手
      const factor = 1 - i / (moves * 1.6);
      x += rand(-55, 75) * factor;
      y += rand(-32, 42) * factor;
      x = Math.max(6, Math.min(W - 6, x));
      y = Math.max(6, Math.min(H - 6, y));
      win.webContents.sendInputEvent({ type: 'mouseMove', x: Math.round(x), y: Math.round(y) });
      moved += 1;
      await sleep(rand(38, 115));
    }

    for (let i = 0; i < scrolls; i++) {
      if (win.isDestroyed()) return { ok: false, message: '窗口已关闭' };
      win.webContents.sendInputEvent({
        type: 'mouseWheel',
        x: Math.round(x),
        y: Math.round(y),
        deltaX: 0,
        deltaY: i % 2 === 0 ? -rand(100, 160) : rand(80, 140),
        canScroll: true,
      });
      await sleep(rand(180, 320));
    }

    for (let i = 0; i < clicks; i++) {
      if (win.isDestroyed()) return { ok: false, message: '窗口已关闭' };
      const spot = await findSafeClickPoint(win, W, H, x, y);
      if (!spot) {
        // 找不到安全点位就跳过点击：鼠标移动 + 滚轮已经足够提供可信事件
        break;
      }
      win.webContents.sendInputEvent({ type: 'mouseMove', x: spot.x, y: spot.y });
      await sleep(rand(50, 90));
      win.webContents.sendInputEvent({ type: 'mouseDown', x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
      await sleep(rand(55, 95));
      win.webContents.sendInputEvent({ type: 'mouseUp', x: spot.x, y: spot.y, button: 'left', clickCount: 1 });
      await sleep(rand(140, 240));
    }

    if (keys > 0) {
      for (let i = 0; i < keys; i++) {
        const keyCode = 'Down';
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode });
        await sleep(rand(60, 120));
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode });
        await sleep(rand(200, 380));
      }
    }
  } catch (err) {
    return { ok: false, message: `行为注入失败：${err.message}`, moved };
  }

  return { ok: true, moved, scrolls, clicks, keys };
}

/**
 * 读取站点记录的行为指纹对象（目前只有购物党有这种字段）。
 * 仅用于日志与自检，不做业务判断。
 */
async function readBehaviorSignals(win) {
  if (!win || win.isDestroyed()) return null;
  try {
    const raw = await win.webContents.executeJavaScript(`JSON.stringify({
      href: location.href,
      hasFocus: document.hasFocus(),
      dfp: localStorage.getItem('gwdang-dfp-obj')
    })`);
    return JSON.parse(raw || '{}');
  } catch {
    return null;
  }
}

module.exports = { humanize, focusWindow, readBehaviorSignals, findSafeClickPoint, dragSlider };
