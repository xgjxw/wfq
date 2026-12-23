const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron: true,

  // ── 平台与会话 ─────────────────────────────
  getAllPlatforms: () => ipcRenderer.invoke('get-all-platforms'),
  getPlatformStatus: (platformId) => ipcRenderer.invoke('get-platform-status', platformId),
  loginState: () => ipcRenderer.invoke('login-state'),
  platformList: () => ipcRenderer.invoke('platform-list'),
  openPlatformWindow: (platformId) => ipcRenderer.invoke('open-platform-window', platformId),
  navigatePlatform: (platformId, url) => ipcRenderer.invoke('navigate-platform', { platformId, url }),
  solveSlider: (platformId) => ipcRenderer.invoke('solve-slider', platformId),
  openInApp: (platformId, url) => ipcRenderer.invoke('open-in-app', { platformId, url }),
  copyText: (text) => ipcRenderer.invoke('copy-text', text),
  platformFingerprint: (platformId) => ipcRenderer.invoke('platform-fingerprint', platformId),
  onPlatformStatusChanged: (cb) => {
    const handler = (_e, platformId) => cb(platformId);
    ipcRenderer.on('platform-status-changed', handler);
    return () => ipcRenderer.removeListener('platform-status-changed', handler);
  },

  // ── 数据拉取 ───────────────────────────────
  searchPlatform: (platformId, keyword, limit) =>
    ipcRenderer.invoke('search-platform', { platformId, keyword, limit }),
  searchPlatforms: (platforms, keyword, limit) =>
    ipcRenderer.invoke('search-platforms', { platforms, keyword, limit }),
  searchLowest: (platforms, keyword, limit) =>
    ipcRenderer.invoke('search-lowest', { platforms, keyword, limit }),

  fetchDetail: (platformId, itemId) => ipcRenderer.invoke('fetch-detail', { platformId, itemId }),
  // 一件代发口径：读缓存（不联网）/ 强制刷新（花一次 1688 详情配额）
  dropshipGet: (offerId) => ipcRenderer.invoke('dropship:get', offerId),
  dropshipRefresh: (offerId) => ipcRenderer.invoke('dropship:refresh', offerId),
  compare: (opts) => ipcRenderer.invoke('compare', opts),
  compareProgress: () => ipcRenderer.invoke('compare-progress'),
  appInfo: () => ipcRenderer.invoke('app-info'),
  windowDiag: () => ipcRenderer.invoke('window-diag'),
  relaunchApp: (page) => ipcRenderer.invoke('app-relaunch', page),
  collect: (opts) => ipcRenderer.invoke('collect', opts),  compareConfirmed: (opts) => ipcRenderer.invoke('compare-confirmed', opts),
  markSource: (item, note, opts = {}) => ipcRenderer.invoke('source-mark', { item, note, mode: opts.mode, channel: opts.channel }),
  unmarkSource: (platform, itemId) => ipcRenderer.invoke('source-unmark', { platform, itemId }),
  listSources: () => ipcRenderer.invoke('source-list'),
  saveMatches: (pairs) => ipcRenderer.invoke('match-save', pairs),
  exportCompare: (opts) => ipcRenderer.invoke('compare-export', opts),
  listMatches: () => ipcRenderer.invoke('match-list'),
  removeMatch: (pair) => ipcRenderer.invoke('match-remove', pair),

  // ── 前端热更新（只换静态资源，不重装、不动核心）──
  updates: {
    status: () => ipcRenderer.invoke('update:status'),
    check: () => ipcRenderer.invoke('update:check'),
    apply: () => ipcRenderer.invoke('update:apply'),
    rollback: () => ipcRenderer.invoke('update:rollback'),
    setSource: (source) => ipcRenderer.invoke('update:set-source', source),
    onAvailable: (cb) => {
      const handler = (_e, info) => cb(info);
      ipcRenderer.on('update-available', handler);
      return () => ipcRenderer.removeListener('update-available', handler);
    },
    onStage: (cb) => {
      const handler = (_e, payload) => cb(payload);
      ipcRenderer.on('update-stage', handler);
      return () => ipcRenderer.removeListener('update-stage', handler);
    },
  },

  // ── 任务队列 ───────────────────────────────
  queueState: () => ipcRenderer.invoke('queue-state'),

  // ── 搜索历史 ───────────────────────────────
  history: {
    list: (opts) => ipcRenderer.invoke('history:list', opts),
    get: (id) => ipcRenderer.invoke('history:get', id),
    remove: (id) => ipcRenderer.invoke('history:delete', id),
    // V2：价格曲线数据（归一化后的采样点 + 统计）
    series: (platform, itemId) => ipcRenderer.invoke('history:series', { platform, itemId }),
  },

  // ── 数据备份 / 恢复（V2 迭代 6）────────────
  backup: {
    export: () => ipcRenderer.invoke('backup:export'),
    import: (opts) => ipcRenderer.invoke('backup:import', opts || {}),
    onRestored: (cb) => {
      const handler = (_e, payload) => cb(payload);
      ipcRenderer.on('backup:restored', handler);
      return () => ipcRenderer.removeListener('backup:restored', handler);
    },
  },

  // ── 大促（V2 迭代 5）──────────────────────
  promo: {
    rules: () => ipcRenderer.invoke('promo:rules'),
    saveRules: (payload) => ipcRenderer.invoke('promo:save-rules', payload),
    estimate: (price, platform, at) => ipcRenderer.invoke('promo:estimate', { price, platform, at }),
    hike: (platform, itemId, promoAt) => ipcRenderer.invoke('promo:hike', { platform, itemId, promoAt }),
    score: (input) => ipcRenderer.invoke('promo:score', input),
  },

  // ── 测算 2.0（V2 迭代 4）──────────────────
  cost: {
    assumptions: () => ipcRenderer.invoke('cost:assumptions'),
    setAssumptions: (patch) => ipcRenderer.invoke('cost:set-assumptions', patch),
    compute: (source, listPrice, platform, mode, marketLow) =>
      ipcRenderer.invoke('cost:compute', { source, listPrice, platform, mode, marketLow }),
  },

  // ── 同款分组（V2 迭代 3）──────────────────
  group: {
    suggest: (items) => ipcRenderer.invoke('group:suggest', items),
    pair: (a, b) => ipcRenderer.invoke('group:pair', { a, b }),
  },

  appVersion: () => ipcRenderer.invoke('app:version'),

  // ── 定时刷新任务（V2 迭代 6+：客户端运行中到点自动刷）──
  schedule: {
    next: () => ipcRenderer.invoke('schedule:next'),
  },

  // ── 用户设置（V2 迭代 2）──────────────────
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    update: (patch) => ipcRenderer.invoke('settings:update', patch),
  },

  // ── 找货源：零售标题 → 1688 查询词（iter44）──
  sourceQuery: (title) => ipcRenderer.invoke('source:query', { title }),
  /** 锚点 + 1688 候选 → 分档/差价（iter46） */
  sourceRank: (anchor, items) => ipcRenderer.invoke('source:rank', { anchor, items }),

  // ── 热门商品监听（iter43）──────────────────
  hot: {
    report: (opts) => ipcRenderer.invoke('hot:report', opts || {}),
    round: (opts) => ipcRenderer.invoke('hot:round', opts || {}),
    onDone: (handler) => {
      const wrap = (_e, payload) => handler(payload);
      ipcRenderer.on('hot:done', wrap);
      return () => ipcRenderer.removeListener('hot:done', wrap);
    },
  },

  // ── 配额（V2 迭代 2 健康提示条用）──────────
  quota: {
    snapshot: () => ipcRenderer.invoke('quota:snapshot'),
    limits: () => ipcRenderer.invoke('quota:limits'),
    setLimits: (patch) => ipcRenderer.invoke('quota:set-limits', patch),
    resetLimits: () => ipcRenderer.invoke('quota:reset-limits'),
  },

  // ── 关注清单（V2 迭代 1）───────────────────
  watch: {
    list: () => ipcRenderer.invoke('watch:list'),
    add: (item) => ipcRenderer.invoke('watch:add', item),
    remove: (key) => ipcRenderer.invoke('watch:remove', key),
    update: (key, patch) => ipcRenderer.invoke('watch:update', { key, patch }),
    estimate: () => ipcRenderer.invoke('watch:refresh-estimate'),
    refresh: () => ipcRenderer.invoke('watch:refresh'),
    onProgress: (cb) => {
      const handler = (_e, payload) => cb(payload);
      ipcRenderer.on('watch:progress', handler);
      return () => ipcRenderer.removeListener('watch:progress', handler);
    },
  },

  // ── 运行日志 ───────────────────────────────
  logs: {
    query: (filter) => ipcRenderer.invoke('logs:query', filter),
    queryDisk: (filter) => ipcRenderer.invoke('logs:query-disk', filter),
    clear: () => ipcRenderer.invoke('logs:clear'),
    openFolder: () => ipcRenderer.invoke('logs:open-folder'),
    path: () => ipcRenderer.invoke('logs:path'),
    onEntry: (cb) => {
      const handler = (_e, entry) => cb(entry);
      ipcRenderer.on('log-entry', handler);
      return () => ipcRenderer.removeListener('log-entry', handler);
    },
  },
});
