const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');

// 统一 userData：CLI 与界面必须看到同一套 Cookie（详见 paths.cjs 注释）
const PATHS = require('./paths.cjs');

// 老版本把状态写在程序目录里；打包后那地方只读，首次运行搬到用户目录
try {
  const migrated = PATHS.migrateLegacyData();
  if (migrated.migrated) console.error(`[wfq] 已迁移 ${migrated.copied} 个数据文件到 ${migrated.to}`);
} catch {
  /* 迁移失败不阻断启动 */
}
app.setPath('userData', PATHS.USER_DATA);

const stealth = require('./stealth.cjs');

// 必须在 app ready 之前：去掉 --enable-automation，关闭 AutomationControlled
stealth.applyAppSwitches();

const logger = require('./logger.cjs');
const { windows } = require('./platform_windows.cjs');
const localApi = require('./local_api.cjs');
const matchStore = require('./matches.cjs');
const watchlist = require('./watchlist.cjs');
const priceHistory = require('./price_history.cjs');
const watchRefresh = require('./watch_refresh.cjs');
const migrations = require('./migrations.cjs');
const settings = require('./settings.cjs');
const grouping = require('./grouping.cjs');
const assumptions = require('./assumptions.cjs');
const costing = require('./costing.cjs');
const promo = require('./promo.cjs');
const backup = require('./backup.cjs');
const exporters = require('./export.cjs');
const sourceStore = require('./sources.cjs');
const updater = require('./updater.cjs');

let mainWindow = null;

process.on('uncaughtException', (err) => {
  logger.error('app', 'uncaught-exception', err.message, { detail: { stack: String(err.stack).slice(0, 800) } });
});
process.on('unhandledRejection', (reason) => {
  logger.error('app', 'unhandled-rejection', String(reason), { detail: { reason: String(reason).slice(0, 800) } });
});

function checkDevServer(url) {
  return new Promise((resolve) => {
    const req = http.get(url, (res) => resolve(res.statusCode === 200));
    req.on('error', () => resolve(false));
    req.setTimeout(1000, () => {
      req.destroy();
      resolve(false);
    });
  });
}

function pushLogToRenderer(entry) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('log-entry', entry);
  }
}

// 主进程启动时刻：用来判断「前端有没有比核心新」，进而提示是否该重启
const PROCESS_STARTED_AT = Date.now();
/**
 * 前端构建产物位置。
 * 开发态：<项目>/frontend/dist/index.html
 * 打包态：由 electron-builder 的 extraResources 放到 <resources>/frontend/dist；
 *         另有前端热更新那份在 %APPDATA%/wangfengqi-desktop/frontend/dist，谁新用谁
 */
function resolveDistPath() {
  const candidates = [];

  // 开发态：仓库里的构建产物优先（改完 npm run build 立刻能看）。
  // 注意一定要用 app.isPackaged 卡住：打包后 __dirname 在 asar 根，
  // 它的 ../frontend/dist 正好等于 resources/frontend/dist（随包那份），
  // 若当成"开发态"插到队首，热更新就永远生效不了（表现为更新成功但界面还是旧的）。
  const devDist = path.resolve(__dirname, '../frontend/dist');
  if (!app.isPackaged && fs.existsSync(path.join(devDist, 'index.html'))) candidates.push(devDist);

  // 打包态：随包那份 vs 前端热更新那份，按 build.json 的 builtAt 取新的。
  // 热更新落在 userData（不在安装目录），所以安装目录只读也没关系；
  // 重装安装包后随包版本变新时，这里会自动改回用随包那份，不会卡在旧热更新上。
  const bundledDist = path.join(process.resourcesPath || '', 'frontend', 'dist');
  const hotDist = updater.ACTIVE_DIST;
  const newest = updater.pickNewest([bundledDist, hotDist]);
  if (newest) candidates.push(newest.dir);
  candidates.push(bundledDist, path.resolve(__dirname, 'frontend/dist'));

  for (const dir of candidates) {
    try {
      const file = path.join(dir, 'index.html');
      if (fs.existsSync(file)) return file;
    } catch {
      /* 忽略 */
    }
  }
  return path.join(devDist, 'index.html');
}

/** 当前生效的前端入口（热更新后会重新算，所以不是 const） */
let DIST_PATH = resolveDistPath();
// 统一品牌图标：侧边栏、浏览器标签、任务栏用同一份字形
const APP_ICON = path.resolve(__dirname, 'assets/icon.png');

/** 记录要恢复到哪个页面，重启后还能停在原来那一页 */
function pageFromArgv() {
  const hit = process.argv.find((a) => a.startsWith('--page='));
  return hit ? hit.slice('--page='.length) : '';
}

async function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    backgroundColor: '#f6f7fb',
    icon: fs.existsSync(APP_ICON) ? APP_ICON : undefined,
    title: '望风起 · 电商多源选品工作台',
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: false,
    },
  });

  const bootAt = Date.now();
  const win = mainWindow;
  const reveal = () => {
    if (!win.isDestroyed() && !win.isVisible()) win.show();
  };
  win.once('ready-to-show', reveal);
  // 首帧迟迟画不出来（加载失败、渲染卡住）也要把窗口亮出来，不能让用户以为没打开
  setTimeout(reveal, 3000).unref?.();

  win.webContents.on('did-finish-load', () => {
    logger.info('app', 'ui-ready', `工作台界面已就绪（${Date.now() - bootAt}ms）`);
  });

  win.on('closed', () => {
    mainWindow = null;
    // 主窗口是唯一入口：关掉它就退出。隐藏窗口（图片解码器、平台登录窗）
    // 不会触发 window-all-closed，不在这里收掉进程会一直残留在后台
    if (process.platform !== 'darwin') {
      for (const w of BrowserWindow.getAllWindows()) {
        if (!w.isDestroyed()) w.destroy();
      }
      app.quit();
    } else {
      for (const w of windows.values()) {
        if (w && !w.isDestroyed()) w.close();
      }
    }
  });

  const devUrl = 'http://127.0.0.1:5173';
  const isDevRunning = !app.isPackaged && (await checkDevServer(devUrl));
  const distPath = DIST_PATH;
  const hash = pageFromArgv();

  if (isDevRunning) {
    logger.info('app', 'load-dev', `连接 Vite 开发服务 ${devUrl}`);
    await win.loadURL(hash ? `${devUrl}#${hash}` : devUrl);
  } else if (fs.existsSync(distPath)) {
    logger.info('app', 'load-dist', `加载构建产物 ${distPath}`);
    await win.loadFile(distPath, hash ? { hash } : undefined);
  } else {
    logger.warn('app', 'load-missing', '未找到前端构建产物，显示构建提示页');
    await win.loadURL(
      'data:text/html;charset=utf-8,' +
        encodeURIComponent(
          `<div style="font-family:sans-serif;padding:40px;line-height:1.6;">
            <h2>望风起工作台</h2>
            <p>前端静态资源未构建。请在终端执行：</p>
            <pre style="background:#f4f4f4;padding:12px;border-radius:4px;">cd D:/望风起/frontend && npm run build</pre>
          </div>`
        )
    );
  }
}

// ---------------- IPC ----------------
//
// 这里只做「参数搬运 + 广播」，**所有业务逻辑都在 core.cjs**。
// CLI（desktop/cli.cjs）调用的是同一个 core，所以界面与命令行不存在两份实现。
// 新增能力时：先加到 core.cjs，再在此处加一层薄包装（如需界面交互），
// 同时在 cli.cjs 加对应子命令 —— 界面能做的 CLI 必须也能做。

const core = require('./core.cjs');

ipcMain.handle('get-all-platforms', async () => core.getAllPlatformStatuses());
ipcMain.handle('get-platform-status', async (_e, platformId) => core.getPlatformStatus(platformId));

/** 平台清单（含是否已接提取器） */
ipcMain.handle('platform-list', async () => core.listPlatforms());

/** 登录态总览（主进程读，避免外部进程拿不到 Cookie 锁） */
ipcMain.handle('login-state', async () => {
  const summary = await core.loginState();
  logger.info('session', 'login-state', '刷新平台登录态', {
    detail: summary.map((s) => `${s.name}:${s.cookieCount}/${s.loggedIn === null ? '-' : s.loggedIn ? '已登录' : '未登录'}`),
  });
  return summary;
});

ipcMain.handle('open-platform-window', async (_e, platformId) => {
  try {
    return await core.openPlatformWindow(platformId, mainWindow);
  } catch (err) {
    logger.error('session', 'open-window-fail', err.message, { platform: platformId });
    return { ok: false, message: err.message };
  }
});

/** 把窗口带到某个地址（主要用于「去完成验证」） */
ipcMain.handle('navigate-platform', async (_e, { platformId, url }) => {
  try {
    return await core.navigatePlatform(platformId, url, mainWindow);
  } catch (err) {
    return { ok: false, message: err.message };
  }
});

/** 在内置视窗打开商品页（沿用登录态，不要求重新登录） */
ipcMain.handle('open-in-app', async (_e, { platformId, url }) => core.openInApp(platformId, url, mainWindow));

/** 复制文本到系统剪贴板（分享用） */
ipcMain.handle('copy-text', async (_e, text) => {
  const { clipboard } = require('electron');
  clipboard.writeText(String(text == null ? '' : text));
  return { ok: true, length: String(text || '').length };
});

/** 内置浏览器自检：自己起沙箱跑，不需要用户先开窗口 */
ipcMain.handle('platform-fingerprint', async (_e, platformId) => core.envAudit(platformId || null));

/** 单平台拉取 */
ipcMain.handle('search-platform', async (_e, { platformId, keyword, limit }) => {
  const res = await core.fetchPlatform(platformId, keyword, limit);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('platform-status-changed', platformId);
  }
  return res;
});

/** 多平台并发拉取（不同平台各自一个窗口，可真正同时跑） */
ipcMain.handle('search-platforms', async (_e, { platforms, keyword, limit }) => {
  const res = await core.fetchMany(platforms, keyword, limit);
  if (mainWindow && !mainWindow.isDestroyed()) {
    for (const p of res.platforms) mainWindow.webContents.send('platform-status-changed', p);
  }
  return res;
});

/** 只看历史新低 */
ipcMain.handle('search-lowest', async (_e, { platforms, keyword, limit }) => {
  const res = await core.fetchLowest(platforms, keyword, limit);
  if (mainWindow && !mainWindow.isDestroyed()) {
    for (const p of res.platforms) mainWindow.webContents.send('platform-status-changed', p);
  }
  return res;
});

/** 拉取状态：是否卡在验证、冷却剩余 */
ipcMain.handle('search-state', async (_e, platformId) => core.fetchState(platformId));

/** 尝试自动拖动简单滑块（用户主动触发，效果不保证） */
ipcMain.handle('solve-slider', async (_e, platformId) => core.solveSlider(platformId));

// ── 智能比价 ──
ipcMain.handle('compare', async (_e, opts) => core.compareProducts(opts || {}));
ipcMain.handle('compare-progress', async () => core.compareProgressState());

// ── 人工同款确认库 ──
ipcMain.handle('collect', async (_e, opts) => core.collectCandidates(opts || {}));
ipcMain.handle('compare-confirmed', async (_e, opts) => core.compareConfirmed(opts || {}));
ipcMain.handle('compare-export', async (_e, opts) => {
  const report = await core.compareConfirmed({});
  return exporters.exportCompare(report, opts || {});
});
ipcMain.handle('source-mark', async (_e, payload) =>
  sourceStore.mark(payload?.item || {}, payload?.note || '', {
    mode: payload?.mode,
    channel: payload?.channel,
  })
);
ipcMain.handle('source-unmark', async (_e, p) => {
  const r = sourceStore.unmark(p.platform, p.itemId);
  const m = matchStore.removeBySource(p.platform, p.itemId);
  return { ...r, removedPairs: m.removed };
});
ipcMain.handle('source-list', async () => ({ items: sourceStore.list(), stats: sourceStore.stats() }));
ipcMain.handle('match-save', async (_e, pairs) => matchStore.setPairs(pairs || []));
ipcMain.handle('match-list', async () => ({ store: matchStore.load(), stats: matchStore.stats() }));
ipcMain.handle('match-remove', async (_e, pair) => matchStore.removePair(pair.sourcePlatform, pair.sourceItemId, pair.targetPlatform, pair.targetItemId));

/** 应用信息：前端据此判断「构建产物比核心新」时提示重启 */
ipcMain.handle('window-diag', async () => core.diagnoseWindowState());

ipcMain.handle('app-info', async () => {
  let distMtime = null;
  try {
    distMtime = fs.statSync(DIST_PATH).mtimeMs;
  } catch {
    /* 没构建过 */
  }
  return {
    startedAt: PROCESS_STARTED_AT,
    uptimeSeconds: Math.round((Date.now() - PROCESS_STARTED_AT) / 1000),
    distMtime,
    dev: Boolean(mainWindow && mainWindow.webContents.getURL().startsWith('http://127.0.0.1:5173')),
  };
});

/** 随包的前端目录（有热更新时它可能被 userData 那份比下去） */
function bundledDistDir() {
  return path.join(process.resourcesPath || '', 'frontend', 'dist');
}

/**
 * 前端热更新：装完重新算一次入口再加载。
 * 不用 location.reload() —— 那样只会把旧文件重读一遍，看不到新版本。
 */
async function loadNewestDist() {
  DIST_PATH = resolveDistPath();
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: true };
  let hash = '';
  try {
    hash = new URL(mainWindow.webContents.getURL()).hash.replace(/^#/, '');
  } catch {
    /* 忽略 */
  }
  const loaded = updater.readBuildInfo(path.dirname(DIST_PATH));
  logger.info('app', 'load-dist', `加载构建产物 ${DIST_PATH}`, {
    detail: {
      reason: 'frontend-update',
      builtAt: loaded ? loaded.builtAt : null,
      bundle: loaded ? loaded.bundle : null,
    },
  });
  await mainWindow.loadFile(DIST_PATH, hash ? { hash } : undefined);
  return { ok: true };
}

// ── 前端热更新（通道 A：只换 resources/frontend 那套静态文件，不动 asar） ──
/** 状态：当前生效的是随包那份还是热更新那份 */
function frontendStatus() {
  const cfg = updater.readConfig();
  const info = updater.pickNewest([bundledDistDir(), updater.ACTIVE_DIST]);
  return {
    configured: Boolean(String(cfg.source || '').trim()),
    source: cfg.source || '',
    autoCheck: cfg.autoCheck !== false,
    configPath: updater.CONFIG_PATH,
    dev: !app.isPackaged,
    local: info
      ? { version: info.version, builtAt: info.builtAt, bundle: info.bundle, dir: info.dir }
      : null,
    hot: updater.activeBuildInfo(),
  };
}

async function checkFrontendUpdate() {
  const r = await updater.check({ bundledDistDir: bundledDistDir() });
  logger.info('app', 'update-check', r.message, { detail: { available: r.available, source: r.source } });
  return r;
}

async function applyFrontendUpdate() {
  const r = await updater.apply({
    bundledDistDir: bundledDistDir(),
    onStage: (stage, detail) => {
      logger.info('app', 'update-apply', `前端热更新：${stage}`, { detail });
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('update-stage', { stage, detail });
      }
    },
  });
  if (r.ok) await loadNewestDist();
  return r;
}

async function rollbackFrontendUpdate() {
  const r = updater.rollback();
  if (r.ok) await loadNewestDist();
  return r;
}

const frontendHandlers = {
  'update:status': () => frontendStatus(),
  'update:check': () => checkFrontendUpdate(),
  'update:apply': () => applyFrontendUpdate(),
  'update:rollback': () => rollbackFrontendUpdate(),
};

for (const [channel, fn] of Object.entries(frontendHandlers)) {
  ipcMain.handle(channel, async () => fn());
}

ipcMain.handle('update:set-source', async (_e, source) => {
  const cfg = updater.writeConfig({ source: String(source || '').trim() });
  logger.info('app', 'update-source', `更新源设为 ${cfg.source || '（空）'}`);
  return { ok: true, source: cfg.source };
});

/** 启动后静默检查一次：有新版本才提醒，不打扰 */
async function autoCheckUpdates() {
  if (!app.isPackaged) return;
  const cfg = updater.readConfig();
  if (cfg.autoCheck === false || !String(cfg.source || '').trim()) return;
  try {
    const r = await updater.check({ bundledDistDir: bundledDistDir() });
    logger.info('app', 'update-auto-check', r.message, { detail: { available: r.available } });
    if (r.available && mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('update-available', r);
    }
  } catch (err) {
    logger.warn('app', 'update-auto-check-fail', err.message);
  }
}

/** 重启核心：重新加载主进程代码（core / crawler / local_api 都被 require 缓存住了） */
ipcMain.handle('app-relaunch', async (_e, page) => {
  logger.info('app', 'relaunch', `重启核心（恢复到页面 ${page || 'platforms'}）`);
  const args = process.argv.slice(1).filter((a) => !a.startsWith('--page='));
  if (page) args.push(`--page=${page}`);
  app.relaunch({ args });
  app.exit(0);
  return { ok: true };
});

// ── 商品详情（确切价） ──
ipcMain.handle('fetch-detail', async (_e, { platformId, itemId }) => core.fetchDetail(platformId, itemId));
// 一件代发口径（docs/37 G1-8）：读缓存 / 强制刷新（计入 1688 详情配额）
ipcMain.handle('dropship:get', async (_e, offerId) => core.getDropship(offerId));
ipcMain.handle('dropship:refresh', async (_e, offerId) => core.fetchDropship(offerId, { force: true }));

// ── 任务队列 ──
ipcMain.handle('queue-state', async () => core.queueState());

// ── 搜索历史 ──
ipcMain.handle('history:list', async (_e, opts) => core.listSearches(opts || {}));
ipcMain.handle('history:get', async (_e, id) => core.getSearch(id));
ipcMain.handle('history:delete', async (_e, id) => core.deleteSearch(id));

// ── 关注清单（V2 迭代 1）──
ipcMain.handle('watch:list', async () => watchlist.list());
ipcMain.handle('watch:add', async (_e, input) => watchlist.add(input || {}));
ipcMain.handle('watch:remove', async (_e, key) => watchlist.remove(key || ''));
ipcMain.handle('watch:update', async (_e, { key, patch }) => watchlist.update(key, patch || {}));
ipcMain.handle('watch:refresh-estimate', async () => watchRefresh.estimate());
ipcMain.handle('watch:refresh', async () => {
  const res = await watchRefresh.refresh({
    core,
    onProgress: (p) => {
      for (const win of BrowserWindow.getAllWindows()) win.webContents.send('watch:progress', p);
    },
  });
  return res;
});

// ── 找货源：把零售标题改写成 1688 该搜什么（iter44）──
// 和 keyword.cjs 同一套规则（品牌+品类+规格），所以界面和 CLI 查出来一致
ipcMain.handle('source:query', async (_e, { title } = {}) => {
  const keyword = require('./keyword.cjs');
  const q = keyword.queryOf(String(title || ''), '');
  return { query: q.query, noun: q.noun, brand: q.brand || null, alternates: q.alternates };
});

// 给一条零售锚点和一批 1688 候选打分（疑似同款/可替代/否掉 + 差价倍数）
// 具体逻辑在 source_rank.cjs —— 界面走 IPC、命令行走 RPC，两边必须同一条链路
ipcMain.handle('source:rank', async (_e, { anchor, items, withImages } = {}) =>
  require('./source_rank.cjs').rank(anchor || {}, items || [], { withImages })
);

// ── 热门商品监听（iter43）──
// 只读报告不联网；跑一轮走 core.fetchMany，复用配额/守卫/限频，不另开通道
const hotService = require('./hot_service.cjs');
ipcMain.handle('hot:report', async (_e, opts) => hotService.report(opts || {}));
ipcMain.handle('hot:round', async (_e, opts) => {
  const res = await hotService.round(opts || {}, (platforms, keyword, limit) => core.fetchMany(platforms, keyword, limit));
  for (const win of BrowserWindow.getAllWindows()) win.webContents.send('hot:done', res);
  return res;
});

// ── 数据备份 / 恢复（V2 迭代 6）──
ipcMain.handle('backup:export', async () => {
  try {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
    const res = await dialog.showSaveDialog({
      title: '导出数据备份',
      defaultPath: path.join(app.getPath('downloads'), `wangfengqi-backup-${stamp}.zip`),
      filters: [{ name: 'Zip 备份包', extensions: ['zip'] }],
    });
    if (res.canceled || !res.filePath) return { ok: false, canceled: true };
    const out = backup.exportZip(PATHS.DATA, res.filePath);
    logger.info('app', 'backup-export', `已导出备份：${out.file}（${out.files} 个文件）`);
    return { ok: true, ...out };
  } catch (err) {
    logger.error('app', 'backup-export-fail', `导出失败：${err.message}`);
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('backup:import', async (_e, { confirm } = {}) => {
  try {
    const res = await dialog.showOpenDialog({
      title: '选择备份包恢复',
      properties: ['openFile'],
      filters: [{ name: 'Zip 备份包', extensions: ['zip'] }],
    });
    if (res.canceled || !res.filePaths?.length) return { ok: false, canceled: true };
    if (!confirm) return { ok: false, needConfirm: true, file: res.filePaths[0] };
    const out = backup.importZip(res.filePaths[0], PATHS.DATA);
    logger.info('app', 'backup-import', `已恢复 ${out.restored} 个文件；恢复前备份在 ${out.safetyBackup}`);
    for (const win of BrowserWindow.getAllWindows()) win.webContents.send('backup:restored', out);
    return { ok: true, ...out };
  } catch (err) {
    logger.error('app', 'backup-import-fail', `恢复失败：${err.message}`);
    return { ok: false, error: err.message };
  }
});

// ── 大促（V2 迭代 5）：规则读写、到手价估算、先涨后降、候选打分 ──
ipcMain.handle('promo:rules', async () => promo.loadRules());
ipcMain.handle('promo:save-rules', async (_e, payload) => ({ ok: true, saved: promo.saveRules(payload || {}) }));
ipcMain.handle('promo:estimate', async (_e, { price, platform, at }) => {
  try {
    const { rules } = promo.loadRules();
    const when = at || new Date().toISOString();
    const active = promo.activeRules(rules, when, platform);
    return { ok: true, active, result: promo.applyRules(price == null ? null : Number(price), active) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('promo:hike', async (_e, { platform, itemId, promoAt }) => {
  try {
    const history = require('./price_history.cjs');
    const points = history.series(platform, itemId);
    return { ok: true, result: promo.detectPriceHike(points, promoAt || new Date().toISOString()) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});
ipcMain.handle('promo:score', async (_e, input) => ({ ok: true, result: promo.scoreCandidate(input || {}) }));

// ── 测算 2.0（V2 迭代 4）：假设值与单方案测算 ──
ipcMain.handle('cost:assumptions', async () => assumptions.read());
ipcMain.handle('cost:set-assumptions', async (_e, patch) => assumptions.write(patch || {}));
ipcMain.handle('cost:compute', async (_e, { source, listPrice, platform, mode, marketLow }) => {
  try {
    const eff = assumptions.effective(platform);
    if (mode === 'stock' || mode === 'dropship') eff.values.mode = mode; // 界面上的模式切换优先
    // 前端传 dropshipOfferId 时，从缓存里取代发口径（不联网，避免每次改数字都花配额）
    let src = source || {};
    const offerId = src.dropshipOfferId || src.offerId;
    if (offerId) {
      const hit = core.getDropship(offerId);
      if (hit.ok) src = { ...src, dropship: hit.record };
    }
    const low =
      marketLow && marketLow.price != null && Number.isFinite(Number(marketLow.price))
        ? { price: Number(marketLow.price), platform: marketLow.platform || null }
        : null;
    return {
      ok: true,
      result: costing.compute(src, listPrice == null ? null : Number(listPrice), platform, eff, low),
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── 同款分组建议（V2 迭代 3）──
ipcMain.handle('group:suggest', async (_e, items) => {
  const list = Array.isArray(items) ? items : [];
  try {
    return { ok: true, groups: grouping.suggestGroups(list) };
  } catch (err) {
    return { ok: false, error: err.message, groups: [] };
  }
});
ipcMain.handle('group:pair', async (_e, { a, b }) => {
  try {
    return { ok: true, decision: grouping.pairDecision(a || {}, b || {}) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ── 应用版本（侧栏徽标 / 页脚 / 设置-关于）──
ipcMain.handle('app:version', async () => app.getVersion());

// ── 定时刷新任务：下一个时间点（设置页显示「下次 09:00」）──
ipcMain.handle('schedule:next', async () => {
  try {
    const cfg = settings.read();
    return {
      ok: true,
      enabled: Boolean(cfg.watchSchedule?.enabled),
      times: cfg.watchSchedule?.times || [],
      next: settings.nextScheduleAt(new Date(), cfg),
    };
  } catch (err) {
    return { ok: false, next: null, enabled: false, times: [], error: err.message };
  }
});

// ── 用户设置（V2 迭代 2：每日刷新开关等）──
ipcMain.handle('settings:get', async () => settings.read());
ipcMain.handle('settings:update', async (_e, patch) => settings.write(patch || {}));

// ── 配额快照（健康提示条用：哪个平台这一小时已经用完）──
ipcMain.handle('quota:snapshot', async () => require('./quota.cjs').snapshot());
ipcMain.handle('quota:limits', async () => require('./quota.cjs').getLimits());
ipcMain.handle('quota:set-limits', async (_e, patch) => require('./quota.cjs').setLimits(patch));
ipcMain.handle('quota:reset-limits', async () => require('./quota.cjs').resetLimits());

// ── 价格历史（曲线用）──
ipcMain.handle('history:series', async (_e, { platform, itemId }) => ({
  points: priceHistory.series(platform, itemId),
  stats: priceHistory.seriesStats(platform, itemId),
}));

ipcMain.handle('logs:query', async (_e, filter) => core.logs.query(filter));
ipcMain.handle('logs:query-disk', async (_e, filter) => core.logs.queryDisk(filter));
ipcMain.handle('logs:clear', async () => core.logs.clear());
ipcMain.handle('logs:path', async () => core.logs.path());

ipcMain.handle('logs:open-folder', async () => {
  try {
    const dir = core.logs.ensureDir();
    await shell.openPath(dir);
    logger.info('app', 'logs-open-folder', `打开日志目录 ${dir}`);
    return { ok: true, path: dir };
  } catch (err) {
    logger.error('app', 'logs-open-folder-fail', err.message);
    return { ok: false, message: err.message };
  }
});

// ---------------- 启动 ----------------

logger.subscribe(pushLogToRenderer);

// Windows 任务栏把它当成独立应用（否则会归到 electron.exe 默认图标下）
if (process.platform === 'win32') app.setAppUserModelId('com.wangfengqi.desktop');

// 单实例：两个实例共用同一份 userData 会互相抢 LevelDB / Cookie 锁，
// 新开的那个首页会白屏卡住。再次打开时只把已有窗口拉到前台。
const gotInstanceLock = app.requestSingleInstanceLock();
if (!gotInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

app.whenReady().then(async () => {
  if (!gotInstanceLock) return;
  logger.info('app', 'boot', `望风起桌面客户端启动`, {
    detail: {
      electron: process.versions.electron,
      chromium: stealth.chromiumVersion(),
      logDir: logger.logDir,
      pid: process.pid,
    },
  });

  // 数据迁移（docs/32 §3.4）：版本落后就备份 + 回灌，失败不阻塞启动
  try {
    if (migrations.needsMigration()) {
      const res = migrations.migrate();
      if (res.migrated) {
        logger.info('app', 'migrate', `数据迁移完成 v${res.from} → v${res.to}，回灌 ${res.points} 个采样点`);
      } else if (res.error) {
        logger.error('app', 'migrate-fail', `数据迁移未完成（旧数据仍可用）：${res.error}`);
      }
    }
  } catch (err) {
    logger.error('app', 'migrate-error', `数据迁移异常（旧数据仍可用）：${err.message}`);
  }

  // 本机 RPC：CLI 与 Python 通过它拿到同一份会话，不再另起进程抢 Cookie 库
  try {
    const ep = await localApi.start(core, {
      // 前端热更新：给 CLI 用，和界面按钮走同一个函数
      'update-status': () => frontendStatus(),
      'update-check': () => checkFrontendUpdate(),
      'update-apply': () => applyFrontendUpdate(),
    });
    logger.info('ipc', 'rpc-ready', `CLI / Python 可接入：127.0.0.1:${ep.port}`);
  } catch (err) {
    logger.error('ipc', 'rpc-start-fail', `本机 RPC 启动失败：${err.message}`);
  }

  // 减法：关注 / 定时刷新已下线，不再启动每日刷新调度
  logger.info('app', 'scheduler-skipped', '关注清单与定时刷新已下线，跳过调度启动');

  createMainWindow();

  // 前端热更新：等窗口出来了再查，免得抢启动资源
  setTimeout(() => void autoCheckUpdates(), 5000);

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createMainWindow();
  });
});

app.on('before-quit', () => {
  try {
    localApi.stop();
  } catch {
    /* ignore */
  }
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
