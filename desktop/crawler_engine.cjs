/**
 * 内置浏览器拉取引擎
 *
 * 与旧版的区别：
 * - **不再开隐藏窗口**，直接在可见的内置视窗里导航并读取 DOM
 *   （隐藏窗口有 outerWidth=0、无焦点等硬特征，且用户看不到验证过程）；
 * - 三道页面守卫：验证页 / 地址不含关键词 / 被重定向到首页，任一命中即一条都不提取；
 * - 失败结果也带 platform / name / keyword，界面不再显示空关键词；
 * - 空结果与守卫失败都不自动重试。
 */
'use strict';

const logger = require('./logger.cjs');
const quota = require('./quota.cjs');
const stealth = require('./stealth.cjs');
const humanizeMod = require('./humanize.cjs');
const { PLATFORMS } = require('./session_manager.cjs');
const { ensureWindow, releaseFocus, hideWindow, resurface } = require('./platform_windows.cjs');

/**
 * 同平台串行锁。
 *
 * 同一个内置视窗不能同时被两次拉取导航，否则页面会互相踩。
 * 但**不同平台各有自己的窗口与会话，必须能并发**。
 */
const platformLocks = new Map();

function withPlatformLock(platformId, task) {
  const prev = platformLocks.get(platformId) || Promise.resolve();
  const run = prev.then(() => task(), () => task());
  // 链式排队，失败不阻塞后续
  platformLocks.set(
    platformId,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  return run;
}

const detailExtractors = {
  '1688': require('./extractors/1688_detail.cjs'),
};

const extractors = {
  '1688': require('./extractors/1688.cjs'),
  taobao: require('./extractors/taobao.cjs'),
  jd: require('./extractors/jd.cjs'),
  gwdang: require('./extractors/gwdang.cjs'),
  manmanbuy: require('./extractors/manmanbuy.cjs'),
};

const DEFAULT_TIMEOUT = 40000;
const RENDER_WAIT = 2200;

// 同平台最小拉取间隔（秒）。被验证后刷得越勤，风控越重。
// 淘宝/京东风控更敏感，间隔调大；越少越容易被判自动化
const MIN_INTERVAL_SECONDS = { default: 15, '1688': 20, gwdang: 20, manmanbuy: 15, taobao: 25, jd: 30 };

// 命中验证后的冷却时间（毫秒）。给用户留出滑验证的时间，同时避免连点把自己刷死。
const VERIFY_COOLDOWN_MS = 60_000;

/** 每个平台的上一次拉取时间与是否卡在验证页 */
const state = new Map();

function stateOf(platformId) {
  if (!state.has(platformId)) {
    state.set(platformId, {
      lastAt: 0,
      needsVerification: false,
      verifyUrl: null,
      cooldownUntil: 0,
      queuedUntil: 0,
    });
  }
  return state.get(platformId);
}

function minInterval(platformId) {
  return MIN_INTERVAL_SECONDS[platformId] || MIN_INTERVAL_SECONDS.default;
}

/** 关键词是否出现在地址里（兼容百份号编码、GBK 与原文） */
function urlHasKeyword(href, keyword, encoding = 'utf8') {
  if (!href) return false;
  const text = String(href).toLowerCase();
  const candidates = [keyword];
  try {
    candidates.push(encodeURIComponent(keyword));
  } catch {
    /* ignore */
  }
  if (encoding === 'gbk') {
    try {
      const iconv = require('iconv-lite');
      const bytes = iconv.encode(String(keyword), 'gbk');
      let pct = '';
      for (const b of bytes) {
        const hi = b >> 4;
        const lo = b & 0x0f;
        pct +=
          '%' +
          (hi < 10 ? String.fromCharCode(48 + hi) : String.fromCharCode(55 + hi)) +
          (lo < 10 ? String.fromCharCode(48 + lo) : String.fromCharCode(55 + lo));
      }
      candidates.push(pct);
    } catch {
      /* ignore */
    }
  }
  return candidates.some((c) => c && text.includes(String(c).toLowerCase()));
}

/** 页面是否像验证/登录拦截页 */
function looksBlocked(href, title, markers) {
  const hay = `${href || ''} ${title || ''}`.toLowerCase();
  return (markers || []).some((m) => hay.includes(String(m).toLowerCase()));
}

/** 是否需要登录（与验证区分开，给出不同指引） */
function needsLogin(href, marker) {
  if (!marker || !marker.length || !href) return false;
  const text = String(href).toLowerCase();
  return marker.some((m) => text.includes(String(m).toLowerCase()));
}

/**
 * 轮询等待页面进入「可判定」状态，而不是盲等固定时间。
 *
 * 结束条件（任一命中）：
 *   - 出现验证/登录关键词 → 立即返回，交给守卫处理
 *   - 正文长度达到 threshold 且出现结果容器 → 就绪
 *   - 超时
 */
async function waitForMeaningful(win, extractor, maxMs = 12000) {
  const startedAt = Date.now();
  const deadline = startedAt + maxMs;
  let last = { bodyLen: 0, href: '', title: '', hasResultContainer: false };

  while (Date.now() < deadline) {
    if (win.isDestroyed()) return { ...last, reason: 'window-closed', waitedMs: Date.now() - startedAt };
    try {
      const raw = await evalWithTimeout(
        win.webContents,
        `JSON.stringify({
          href: location.href,
          title: document.title,
          bodyLen: (document.body ? document.body.innerText.length : 0),
          hasResultContainer: !!document.querySelector('div.content_list, ul.dp-list, ul.searchList, ul.searchListNew, .space-common-offer, div[data-offer-id]')
        })`,
        4000
      );
      last = { ...JSON.parse(raw || '{}'), waitedMs: Date.now() - startedAt };

      // 验证/登录页出现就不再等
      if (looksBlocked(last.href, last.title, extractor.verificationMarkers)) {
        return { ...last, reason: 'blocked' };
      }

      if ((last.bodyLen || 0) >= 600 && last.hasResultContainer) {
        return { ...last, reason: 'ready' };
      }
      // 声明了 requireResultContainer 的平台（1688）不看正文长度，只认容器
      if (!extractor.requireResultContainer && (last.bodyLen || 0) >= 1500) {
        return { ...last, reason: 'content' };
      }
    } catch {
      /* 求值失败（导航中）→ 继续等 */
    }
    await sleep(700);
  }

  return { ...last, reason: 'timeout' };
}

/** 带超时的导航，避免站点卡住时一直挂着 */
function loadWithTimeout(win, url, referrer, ms = 20000) {
  const nav = win.loadURL(url, referrer ? { httpReferrer: referrer } : undefined);
  return Promise.race([
    nav.then(() => 'loaded').catch((err) => `error:${err.message}`),
    sleep(ms).then(() => 'timeout'),
  ]);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 带超时的页面求值。
 * 导航未完成时 executeJavaScript 会一直挂着，这会把整个拉取卡死，必须封超时。
 */
function evalWithTimeout(wc, js, ms = 8000) {
  // 窗口已销毁时 executeJavaScript 会抛 "Script failed to execute / Object has been destroyed"，
  // 这类错误不该冒到界面上（V3.1-7）
  if (!wc || (typeof wc.isDestroyed === 'function' && wc.isDestroyed())) {
    return Promise.reject(Object.assign(new Error('内置视窗已关闭'), { code: 'WFQ_WINDOW_CLOSED' }));
  }
  return Promise.race([
    wc.executeJavaScript(js),
    sleep(ms).then(() => {
      throw new Error(`页面求值超时（${ms}ms）`);
    }),
  ]);
}

/**
 * 在平台内置视窗中执行一次检索。绝不抛异常。
 * 同平台自动串行排队，不同平台可并发。
 */
async function searchPlatform(platformId, keyword, limit = 20, timeoutMs = DEFAULT_TIMEOUT, opts = {}) {
  return withPlatformLock(platformId, () =>
    searchPlatformUnlocked(platformId, keyword, limit, timeoutMs, opts)
  );
}

/**
 * 多平台并发拉取。
 * 每个平台内部仍串行（同一窗口不能并发导航），平台之间真正同时跑。
 * @param {{platforms:string[], keyword:string, limit?:number}} params
 */
async function searchMany({ platforms, keyword, limit = 15, opts = {} }) {
  const startedAt = Date.now();
  logger.info('engine', 'batch-start', `多平台并发拉取：${keyword}（${platforms.join(', ')}）`, {
    detail: { keyword, platforms, limit },
  });

  const settled = await Promise.all(
    platforms.map(async (platformId) => {
      try {
        const res = await searchPlatform(platformId, keyword, limit, DEFAULT_TIMEOUT, opts);
        return res;
      } catch (err) {
        return {
          ok: false,
          platform: platformId,
          name: PLATFORMS[platformId] ? PLATFORMS[platformId].name : platformId,
          keyword,
          items: [],
          guard: 'exception',
          message: `拉取异常：${err.message}`,
        };
      }
    })
  );

  const durationMs = Date.now() - startedAt;
  logger.info(
    'engine',
    'batch-done',
    `批量完成：${settled.filter((r) => r.ok).length}/${settled.length} 平台成功，共 ${settled.reduce((n, r) => n + (r.items ? r.items.length : 0), 0)} 条`,
    {
      durationMs,
      detail: settled.map((r) => `${r.platform}:${r.ok ? r.items.length : r.guard}`),
    }
  );

  return { keyword, durationMs, results: settled };
}

/** 实际执行体（已被锁包裹） */
async function searchPlatformUnlocked(platformId, keyword, limit = 20, timeoutMs = DEFAULT_TIMEOUT, opts = {}) {
  const startedAt = Date.now();
  const extractor = extractors[platformId];
  const meta = PLATFORMS[platformId];
  const platformName = meta ? meta.name : platformId;

  const base = {
    ok: false,
    platform: platformId,
    name: platformName,
    keyword,
    items: [],
  };

  if (!extractor) {
    const message = `平台 ${platformName} 尚未配置内置提取器。当前可用：${Object.keys(extractors)
      .map((id) => (PLATFORMS[id] ? PLATFORMS[id].name : id))
      .join('、')}`;
    logger.warn('engine', 'search-unsupported', message, { platform: platformId, detail: { keyword } });
    return { ...base, message, durationMs: Date.now() - startedAt };
  }

  const targetUrl = extractor.searchUrl(keyword);

  // 同平台最小间隔：避免越刷越封
  const st = stateOf(platformId);
  const interval = minInterval(platformId);

  // 验证冷却：命中验证后 60 秒内不重复请求
  if (st.cooldownUntil && Date.now() < st.cooldownUntil) {
    const wait = Math.ceil((st.cooldownUntil - Date.now()) / 1000);
    const message = `上次请求触发了 ${platformName} 的人机验证，冷却中，还需 ${wait} 秒。请先在已打开的内置视窗里滑过验证，冷却结束后再拉取。`;
    logger.warn('engine', 'search-cooldown', message, {
      platform: platformId,
      detail: { keyword, waitSeconds: wait },
    });
    // 冷却期里如果还卡着验证，必须把窗口显示出来 —— 否则用户看得到提示、
    // 却找不到能滑验证的地方，只能干等
    if (st.needsVerification) resurface(platformId);
    return {
      ...base,
      message,
      guard: 'cooldown',
      retryAfterSeconds: wait,
      verifyUrl: st.verifyUrl,
      needsVerification: st.needsVerification,
      durationMs: Date.now() - startedAt,
    };
  }

  // ── 配额检查：1688 按次数拦，不是按间隔 ──
  // 实测 30 秒间隔连发 3 次就触发验证，且粘住 10 分钟，所以必须限总量。
  const searchQuota = quota.check(platformId, 'search', { role: opts.role });
  if (!searchQuota.allowed) {
    const mins = Math.ceil(searchQuota.resetInSeconds / 60);
    const message = `${platformName} 本小时搜索配额已用完（${searchQuota.used}/${searchQuota.limit} 次），约 ${mins} 分钟后恢复。该平台按请求次数限流，加大间隔无效。`;
    logger.warn('engine', 'search-quota', message, { platform: platformId, detail: searchQuota });
    return {
      ...base,
      message,
      guard: 'quota',
      retryAfterSeconds: searchQuota.resetInSeconds,
      quota: searchQuota,
      durationMs: Date.now() - startedAt,
    };
  }
  quota.consume(platformId, 'search', { role: opts.role });

  // ── 排队等待（不是拒绝）──
  // 同一平台有最小间隔，但用户不该为了等间隔再点一次。
  // 所以这里直接等待剩余时间再执行；超过上限才拒绝，避免无限挂起。
  const MAX_WAIT_SECONDS = 45;
  const elapsed = (Date.now() - st.lastAt) / 1000;
  if (st.lastAt && elapsed < interval) {
    const wait = Math.ceil(interval - elapsed);
    if (wait > MAX_WAIT_SECONDS) {
      const message = `${platformName} 需要等待 ${wait} 秒才能拉取，超过单次排队上限 ${MAX_WAIT_SECONDS} 秒。请稍后再试。`;
      logger.warn('engine', 'search-throttled', message, {
        platform: platformId,
        detail: { keyword, interval, elapsed: Math.floor(elapsed), wait },
      });
      return { ...base, message, guard: 'throttled', retryAfterSeconds: wait, durationMs: Date.now() - startedAt };
    }

    st.queuedUntil = Date.now() + wait * 1000;
    logger.info('engine', 'search-queued', `${platformName} 排队中：等待 ${wait} 秒后自动开始`, {
      platform: platformId,
      detail: { keyword, interval, elapsed: Math.floor(elapsed), waitSeconds: wait },
    });
    await sleep(wait * 1000);
    st.queuedUntil = 0;
  }
  st.lastAt = Date.now();

  logger.info('engine', 'search-start', `开始拉取：${platformName} / ${keyword}`, {
    platform: platformId,
    detail: { keyword, limit, targetUrl },
  });

  let win;

  const fail = (message, guard, level = 'warn', extra = {}) => {
    const durationMs = Date.now() - startedAt;
    logger[level](
      'engine',
      'search-fail',
      `拉取失败：${message}`,
      { platform: platformId, durationMs, detail: { keyword, guard, ...extra } }
    );
    // 失败也要把焦点还回去，否则静默窗口会一直占着键盘焦点
    releaseFocus(platformId);
    return { ...base, message, guard, durationMs, ...extra };
  };

  try {
    // 后台模式：真实不透明窗口 + showInactive（不抢焦点、不打断用户），抓完自动隐藏
    const ensured = await ensureWindow(platformId, null, {
      silent: false,
      focus: false,
      skipHome: extractor.skipHome === true,
    });
    win = ensured.win;
  } catch (err) {
    return fail(`无法准备内置视窗：${err.message}`, 'window', 'error');
  }

  try {
    const navStart = Date.now();

    // 导航前先在当前页面做一轮拟人行为：dfp 里的 mouseEventCount / mouseEventTrusted
    // 直接决定关键词搜索会不会跳验证。
    try {
      humanizeMod.focusWindow(win);
      await sleep(300);
      await humanizeMod.humanize(win, { moves: 12, scrolls: 1, clicks: 1 });
    } catch {
      /* 行为注入失败不阻断主流程 */
    }

    try {
      // skipHome 的平台不带 referrer：带首页 referrer 反而会拿到未渲染的空页
      const referrer = extractor.skipHome ? undefined : meta ? meta.homeUrl : undefined;
      const outcome = await loadWithTimeout(win, targetUrl, referrer, 20000);
      if (outcome !== 'loaded') {
        logger.debug('engine', 'nav-warning', `导航未正常返回：${outcome}`, { platform: platformId });
        // 停掉未完成的加载，否则后续 executeJavaScript 会一直挂着
        try {
          win.webContents.stop();
        } catch {
          /* ignore */
        }
      }
    } catch (err) {
      logger.debug('engine', 'nav-warning', `导航异常：${err.message}`, { platform: platformId });
    }
    logger.debug('engine', 'navigate', `导航完成，耗时 ${Date.now() - navStart}ms`, {
      platform: platformId,
      durationMs: Date.now() - navStart,
      detail: { targetUrl },
    });

    // 主框架一加载完就隐藏：窗口只需要在「加载」阶段可见（站点据此判定页面可见），
    // 之后的就绪轮询、守卫判断、DOM 提取都可以在隐藏状态下完成。
    hideWindow(platformId);


    // 等页面变成「有意义的内容」：1688/购物党的验证页与骨架屏都需要时间。
    // 之前固定 sleep 2.2s，结果 1688 停在白屏 + 淡 logo 的中间态，看起来就是「卡住」。
    // 需要结果容器的平台（1688 等）多给一点等待：空白页判定靠「没容器」，
    // 窗口太短会把慢加载误判成静默限流（V3.1-3）
    const settleMs = extractor.requireResultContainer
      ? Math.max(extractor.settleTimeoutMs || 12000, 20000)
      : extractor.settleTimeoutMs || 12000;
    const settled = await waitForMeaningful(win, extractor, settleMs);
    logger.debug('engine', 'settle', `页面就绪判定：${settled.reason}（${settled.bodyLen} 字）`, {
      platform: platformId,
      detail: settled,
    });

    // 落地后继续表现成人在看列表（滚动 + 移动），再提取。
    // 这一步对购物党至关重要：结果页的 dfp 同样参与后续判风。
    let behavior = null;
    try {
      // 结果页不再做拟人行为：dfp 在加载时就算完并随请求发出，这里再做也没用，
      // 反而多占 0.8s 的窗口可见时间。
      const act = { ok: true, moved: 0, scrolls: 0, clicks: 0 };
      behavior = await humanizeMod.readBehaviorSignals(win);
      logger.debug('engine', 'humanize', `结果页拟人行为：移动 ${act.moved} 次、滚动 ${act.scrolls} 次`, {
        platform: platformId,
        detail: { act, behavior },
      });
    } catch {
      /* ignore */
    }

    // 页面已渲染、拟人行为也做完了：立刻隐藏，后面的守卫判断与 DOM 提取都不需要显示窗口
    hideWindow(platformId);

    if (win.isDestroyed()) return fail('内置视窗已被关闭', 'window-closed', 'warn');

    // —— 读取页面实况 ——
    const probeRaw = await evalWithTimeout(
      win.webContents,
      `JSON.stringify({
        href: location.href,
        title: document.title,
        bodyLen: (document.body ? document.body.innerText.length : 0),
        hasResultContainer: !!document.querySelector('div.content_list, ul.dp-list, ul.searchList, ul.searchListNew')
      })`,
      8000
    );
    const page = JSON.parse(probeRaw || '{}');
    const finalUrl = page.href || '';

    // —— 守卫 1a：需要登录 ——
    if (needsLogin(finalUrl, extractor.loginMarkers) && !urlHasKeyword(finalUrl, keyword, extractor.keywordEncoding)) {
      resurface(platformId); // 需要人工介入，把窗口显示出来
      st.needsVerification = true;
      st.verifyUrl = finalUrl;
      st.cooldownUntil = Date.now() + VERIFY_COOLDOWN_MS;
      quota.recordBlock(platformId);
      return fail(
        `[${platformName}] 搜索需要登录。请在已打开的内置视窗里登录 ${platformName} 账号（手机号或微信扫码），登录后等 ${Math.round(VERIFY_COOLDOWN_MS / 1000)} 秒再点拉取。`,
        'needs-login',
        'warn',
        { needsVerification: true, needsLogin: true, finalUrl, verifyUrl: finalUrl }
      );
    }

    // —— 守卫 1b：验证/登录拦截页 ——
    if (looksBlocked(finalUrl, page.title, extractor.verificationMarkers)) {
      resurface(platformId); // 需要人工滑验证，把窗口显示出来
      st.needsVerification = true;
      st.verifyUrl = finalUrl;
      st.cooldownUntil = Date.now() + VERIFY_COOLDOWN_MS;
      quota.recordBlock(platformId); // 余悸期：之后 30 分钟预算打折
      return fail(
        `[${platformName}] 触发人机验证或登录拦截。请在已打开的内置视窗里滑过验证，${Math.round(VERIFY_COOLDOWN_MS / 1000)} 秒后再点拉取（冷却期内的重复请求会加重风控）。`,
        'verification',
        'warn',
        { needsVerification: true, finalUrl, verifyUrl: finalUrl, retryAfterSeconds: Math.round(VERIFY_COOLDOWN_MS / 1000) }
      );
    }

    // 过了这一关，说明验证已解除
    st.needsVerification = false;
    st.verifyUrl = null;
    st.cooldownUntil = 0;

    // —— 守卫 2：地址必须带关键词 ——
    if (extractor.guardKeyword !== false && !urlHasKeyword(finalUrl, keyword, extractor.keywordEncoding)) {
      return fail(
        `打开的页面不含关键词「${keyword}」，已停止提取以免返回无关商品。当前地址：${finalUrl.slice(0, 160)}`,
        'keyword-mismatch',
        'warn',
        { finalUrl }
      );
    }

    // —— 守卫 3：不能是站点首页 ——
    try {
      const pathname = new URL(finalUrl).pathname;
      if (pathname === '/' || pathname === '') {
        return fail(
          `被重定向到首页（${finalUrl.slice(0, 120)}），首页推荐位不是搜索结果，已停止提取。`,
          'redirected-home',
          'warn',
          { finalUrl }
        );
      }
    } catch {
      /* URL 解析失败则跳过 */
    }

    // —— 提取 ——
    const raw = await evalWithTimeout(win.webContents, extractor.extractScript, 10000);
    let parsed;
    try {
      parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch {
      return fail(`提取结果无法解析：${String(raw).slice(0, 120)}`, 'parse', 'error', { finalUrl });
    }

    if (parsed && parsed.verification) {
      st.needsVerification = true;
      st.verifyUrl = finalUrl;
      st.cooldownUntil = Date.now() + VERIFY_COOLDOWN_MS;
      return fail(
        `[${platformName}] 页面要求人机验证。请在内置视窗内滑过后再拉取。`,
        'verification-in-script',
        'warn',
        { needsVerification: true, finalUrl, verifyUrl: finalUrl, retryAfterSeconds: Math.round(VERIFY_COOLDOWN_MS / 1000) }
      );
    }

    const all = Array.isArray(parsed && parsed.items) ? parsed.items : [];
    const items = all.slice(0, limit);

    if (!items.length) {
      const reason = parsed && parsed.reason ? `（${parsed.reason}）` : '';
      const bodyLen = page.bodyLen || 0;

      // 白屏 / 骨架屏：与「结构变化」区分开，给能直接照做的建议
      // 判定空白页：等超时 + 正文几乎为空 + **没有结果容器**（V3.1-3，少了最后一条会把慢加载误判成限流）
      if (settled.reason === 'timeout' && bodyLen < 300 && !page.hasResultContainer) {
        // 空页是 1688 的静默限流形态（比验证码更隐蔽），按「被打」处理：
        // 之后 30 分钟收紧预算，避免继续加码把它推到验证码
        quota.recordBlock(platformId);
        resurface(platformId);
        return fail(
          `[${platformName}] 页面几乎空白（正文 ${bodyLen} 字，等了 ${settled.waitedMs}ms），很可能已被静默限流（1688 常见，约 10 分钟恢复）。` +
            `请在内置视窗里手动刷新一下，看是否出现滑块验证或需要登录；完成后重新拉取。`,
          'blank-page',
          'warn',
          { finalUrl, bodyLen, settle: settled }
        );
      }

      return fail(
        `页面结构可能已变化，未提取到有效商品${reason}。页面正文 ${bodyLen} 字，结果容器${page.hasResultContainer ? '存在' : '不存在'}。`,
        'empty',
        'warn',
        { finalUrl, bodyLen, hasResultContainer: page.hasResultContainer, settle: settled }
      );
    }

    // 提取一完成就立刻把窗口藏起来，别让它在屏幕上多留一秒
    releaseFocus(platformId);

    const durationMs = Date.now() - startedAt;
    logger.info('engine', 'search-ok', `拉取成功：${platformName} 返回 ${items.length} 条`, {
      platform: platformId,
      durationMs,
      detail: {
        keyword,
        finalUrl,
        total: parsed.count || items.length,
        returned: items.length,
        behavior,
        fingerprint: await stealth.probe(win.webContents),
      },
    });

    // 把键盘焦点还给用户原来的窗口
    releaseFocus(platformId);

    return {
      ...base,
      ok: true,
      items,
      total: parsed.count || items.length,
      url: targetUrl,
      finalUrl,
      guard: 'passed',
      durationMs,
    };
  } catch (err) {
    return fail(`提取过程出错：${err.message}`, 'exception', 'error');
  } finally {
    // 兜底：任何分支（异常、提前 return）都不把窗口留在屏幕上
    if (!stateOf(platformId).needsVerification) hideWindow(platformId);
  }
}

/**
 * 拉取单个商品的详情（拿确切价：SKU 价 + 阶梯价 + 起批量）。
 *
 * 为什么需要：列表页给的是「¥0.55 起」这种新人价/约价，
 * 核算成本和上架价必须用详情页里每个 SKU 的真实价。
 */
async function detailPlatform(platformId, itemId, opts = {}) {
  const extractor = detailExtractors[platformId];
  const meta = PLATFORMS[platformId];
  const platformName = meta ? meta.name : platformId;
  const startedAt = Date.now();

  if (!extractor) {
    return {
      ok: false,
      platform: platformId,
      message: `${platformName} 尚未配置详情提取器。当前可用：${Object.keys(detailExtractors).join(', ')}`,
    };
  }

  return withPlatformLock(platformId, async () => {
    // 详情比列表更贵：1688 实测 90 秒内 3 次就会拦，所以单独计配额
    const detailQuota = quota.check(platformId, 'detail');
    if (!detailQuota.allowed) {
      const mins = Math.ceil(detailQuota.resetInSeconds / 60);
      return {
        ok: false,
        platform: platformId,
        guard: 'quota',
        message: `${platformName} 本小时详情配额已用完（${detailQuota.used}/${detailQuota.limit} 次），约 ${mins} 分钟后恢复。`,
        retryAfterSeconds: detailQuota.resetInSeconds,
        quota: detailQuota,
      };
    }
    quota.consume(platformId, 'detail');

    const st = stateOf(platformId);
    const interval = minInterval(platformId);
    const elapsed = (Date.now() - st.lastAt) / 1000;
    if (st.lastAt && elapsed < interval) {
      const wait = Math.ceil(interval - elapsed);
      if (wait > 60) {
        return { ok: false, platform: platformId, guard: 'throttled', message: `${platformName} 需等待 ${wait} 秒`, retryAfterSeconds: wait };
      }
      logger.info('engine', 'detail-queued', `${platformName} 详情排队：等待 ${wait} 秒`, { platform: platformId });
      await sleep(wait * 1000);
    }
    st.lastAt = Date.now();

    const url = extractor.itemUrl(itemId);
    let win;
    try {
      const ensured = await ensureWindow(platformId, null, {
        silent: false,
        focus: false,
        skipHome: extractor.skipHome !== false,
      });
      win = ensured.win;
    } catch (err) {
      return { ok: false, platform: platformId, message: `无法准备内置视窗：${err.message}` };
    }

    try {
      await loadWithTimeout(win, url, undefined, 20000);
      hideWindow(platformId);
      await waitForMeaningful(win, { verificationMarkers: extractor.verificationMarkers }, 12000);

      const raw = await evalWithTimeout(win.webContents, extractor.detailScript, 10000);
      const parsed = JSON.parse(raw || '{}');

      if (parsed.verification) {
        resurface(platformId);
        st.needsVerification = true;
        st.verifyUrl = win.webContents.getURL();
        return { ok: false, platform: platformId, guard: 'verification', needsVerification: true, message: `${platformName} 需要人工验证` };
      }

      const durationMs = Date.now() - startedAt;
      logger.info('engine', 'detail-ok', `详情拉取成功：${platformName} ${itemId}`, {
        platform: platformId,
        durationMs,
        detail: { skuCount: (parsed.skus || []).length, priceLow: parsed.priceLow, priceHigh: parsed.priceHigh },
      });
      return { ...parsed, platform: platformId, itemId: String(itemId), durationMs };
    } catch (err) {
      logger.warn('engine', 'detail-fail', `详情拉取失败：${err.message}`, { platform: platformId });
      return { ok: false, platform: platformId, message: `详情拉取失败：${err.message}` };
    } finally {
      hideWindow(platformId);
    }
  });
}

module.exports = {
  searchPlatform,
  searchMany,
  detailPlatform,
  urlHasKeyword,
  looksBlocked,
  needsLogin,
  extractors,
  stateOf,
};
