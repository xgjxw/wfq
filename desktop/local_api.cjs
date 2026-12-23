/**
 * 本机 RPC（唯一会话所有者的对外出口）
 *
 * 问题：桌面客户端运行时持有 Chromium 的 Cookie 库（LevelDB 独占锁）。
 * 如果 CLI 另起一个 Electron 进程去读，会拿到空快照或直接失败。
 *
 * 方案：客户端启动时在 127.0.0.1 起一个只监听本机的 HTTP 服务，
 * 把端口与随机 token 写到 data/local_api.json。
 * CLI 与 Python 优先走这个服务；服务不在（客户端没开）时才自己起进程。
 *
 * 安全：
 *   - 只监听 127.0.0.1
 *   - 必须带 token（防本机其他程序误调）
 *   - 只暴露 core 的只读/拉取能力，不提供任意代码执行
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');

const matchStore = require('./matches.cjs');
const sourceStore = require('./sources.cjs');
const exporters = require('./export.cjs');
const quotaLib = require('./quota.cjs');
const crypto = require('crypto');

const PATHS = require('./paths.cjs');
const logger = require('./logger.cjs');

const PORT_FILE = path.join(PATHS.DATA, 'local_api.json');

let server = null;
let token = null;
let port = null;

/**
 * 允许通过 RPC 调用的动作。
 * 新增能力时在这里登记，CLI 与 Python 就能直接复用。
 */
function buildHandlers(core, extraHandlers) {
  return {
    ping: async () => ({ ok: true, chromium: core.chromiumVersion() }),
    // 主进程注入的扩展动作（例如前端热更新：它要动 BrowserWindow，核心层管不了）
    ...(extraHandlers || {}),
    'platform-list': async () => core.listPlatforms(),
    'login-state': async () => core.loginState(),
    'env-audit': async ({ platform } = {}) => core.envAudit(platform || null),
    fetch: async ({ platforms, keyword, limit, serial, sort, top } = {}) =>
      core.fetchMany(platforms || [], keyword, limit || 15, { serial: Boolean(serial), sort, top }),
    lowest: async ({ platforms, keyword, limit, sort, top } = {}) =>
      core.fetchLowest(platforms || [], keyword, limit || 15, { sort, top }),
    'fetch-state': async ({ platform } = {}) => core.fetchState(platform),
    detail: async ({ platform, itemId } = {}) => core.fetchDetail(platform, itemId),
    // 图搜结果只读抓取（G2 实验用）：人手动上传图，程序只读当前结果页
    'capture-image-search': async ({ platform } = {}) => core.captureImageSearch(platform || '1688'),
    // 代发口径：读缓存 / 强制刷新
    'dropship-get': async ({ offerId } = {}) => core.getDropship(offerId),
    'dropship-refresh': async ({ offerId } = {}) => core.fetchDropship(offerId, { force: true }),
    compare: async ({ platforms, keyword, limit, detailTop, assumptions, historyId, mode } = {}) =>
      core.compareProducts({ platforms: platforms || [], keyword, limit, detailTop, assumptions, historyId, mode }),
    'queue-state': async () => core.queueState(),
    'compare-progress': async () => core.compareProgressState(),
    'window-diag': async () => core.diagnoseWindowState(),
    quota: async () => quotaLib.snapshot(),
    'quota-limits': async () => quotaLib.getLimits(),
    'quota-set-limits': async ({ patch } = {}) => quotaLib.setLimits(patch),
    'quota-reset-limits': async () => quotaLib.resetLimits(),
    // 找货源：零售标题 → 1688 查询词（品牌+品类+规格改写，和界面同一套规则）
    'source-query': async ({ title } = {}) => {
      const keyword = require('./keyword.cjs');
      const q = keyword.queryOf(String(title || ''), '');
      return { query: q.query, noun: q.noun, brand: q.brand || null, alternates: q.alternates, all: keyword.queriesOf(String(title || ''), '', 3).queries };
    },
    // 锚点 + 候选 → 分档/差价（自检用）。
    // 必须走 source_rank.cjs：和界面的 IPC 同一条链路，否则自检拿不到主图证据。
    'source-rank': async ({ anchor, items, withImages } = {}) =>
      require('./source_rank.cjs').rank(anchor || {}, items || [], { withImages }),
    // 热门商品监听：只读本地状态（不联网、不花配额），CLI/自检用
    'hot-report': async ({ days, limit, onlyLow } = {}) =>
      require('./hot_service.cjs').report({ days, limit, onlyLow }),
    'open-platform': async ({ platform } = {}) => core.openPlatformWindow(platform, null),
    'navigate': async ({ platform, url } = {}) => core.navigatePlatform(platform, url, null),
    // ── 候选 / 人工核对 / 比价（顺序：collect → mark+match → confirm）──
    collect: async (params = {}) => core.collectCandidates(params),
    'compare-confirmed': async (params = {}) => core.compareConfirmed(params),
    // 导出：交给 Python 侧（openpyxl），Node 不引 xlsx 依赖
    'compare-export': async ({ outDir } = {}) => {
      const report = await core.compareConfirmed({});
      return exporters.exportCompare(report, { outDir });
    },
    'source-mark': async ({ item, note } = {}) => sourceStore.mark(item || {}, note || ''),
    'source-unmark': async ({ platform, itemId } = {}) => {
      const r = sourceStore.unmark(platform, itemId);
      const m = matchStore.removeBySource(platform, itemId);
      return { ...r, removedPairs: m.removed };
    },
    'source-list': async () => ({ items: sourceStore.list(), stats: sourceStore.stats() }),
    'match-save': async ({ pairs } = {}) => matchStore.setPairs(pairs || []),
    'match-list': async () => ({ store: matchStore.load(), stats: matchStore.stats() }),
    'match-remove': async ({ sourcePlatform, sourceItemId, targetPlatform, targetItemId } = {}) =>
      matchStore.removePair(sourcePlatform, sourceItemId, targetPlatform, targetItemId),
    'history-list': async ({ limit, keyword } = {}) => core.listSearches({ limit, keyword }),
    'history-get': async ({ id } = {}) => core.getSearch(id),
    'history-delete': async ({ id } = {}) => core.deleteSearch(id),
    logs: async ({ level, platform, limit } = {}) =>
      core.logs.query({ level: level || '', platform: platform || '', limit: limit || 100 }),
    'logs-path': async () => core.logs.path(),
  };
}

function readJsonBody(req, limitBytes = 1024 * 256) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {});
      } catch (err) {
        reject(new Error(`请求体不是合法 JSON：${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

/**
 * 启动本机 RPC。
 * @param {object} core 核心层
 * @param {object} [extraHandlers] 主进程注入的动作（如 update-apply，需要窗口能力）
 * @returns {Promise<{port:number, token:string, file:string}>}
 */
async function start(core, extraHandlers) {
  if (server) return { port, token, file: PORT_FILE };

  token = crypto.randomBytes(16).toString('hex');
  const handlers = buildHandlers(core, extraHandlers);

  server = http.createServer(async (req, res) => {
    const send = (code, obj) => {
      const body = JSON.stringify(obj);
      res.writeHead(code, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        Connection: 'close',
      });
      res.end(body);
    };

    if (req.method !== 'POST' || req.url !== '/rpc') return send(404, { ok: false, error: 'not found' });
    if (req.headers['x-wfq-token'] !== token) return send(401, { ok: false, error: 'unauthorized' });

    try {
      const body = await readJsonBody(req);
      const action = String(body.action || '');
      const handler = handlers[action];
      if (!handler) return send(400, { ok: false, error: `未知动作：${action}` });

      const startedAt = Date.now();
      const result = await handler(body.params || {});
      logger.debug('ipc', 'rpc', `本机 RPC：${action}`, {
        durationMs: Date.now() - startedAt,
        detail: { action },
      });
      send(200, { ok: true, result });
    } catch (err) {
      logger.warn('ipc', 'rpc-fail', `本机 RPC 失败：${err.message}`, { detail: { url: req.url } });
      send(500, { ok: false, error: err.message });
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  port = server.address().port;
  fs.mkdirSync(path.dirname(PORT_FILE), { recursive: true });
  fs.writeFileSync(PORT_FILE, JSON.stringify({ port, token, pid: process.pid }, null, 2), 'utf8');
  logger.info('ipc', 'rpc-start', `本机 RPC 已启动：127.0.0.1:${port}`, { detail: { file: PORT_FILE } });

  return { port, token, file: PORT_FILE };
}

function stop() {
  try {
    if (server) server.close();
  } catch {
    /* ignore */
  }
  server = null;
  try {
    if (fs.existsSync(PORT_FILE)) fs.unlinkSync(PORT_FILE);
  } catch {
    /* ignore */
  }
}

/** 读取已运行实例的端口与 token（CLI / Python 用） */
function readEndpoint() {
  try {
    if (!fs.existsSync(PORT_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8'));
    if (!data || !data.port || !data.token) return null;
    return data;
  } catch {
    return null;
  }
}

/** 通过 RPC 调用已运行实例 */
async function call(action, params = {}, timeoutMs = 180000) {
  const ep = readEndpoint();
  if (!ep) throw new Error('本机 RPC 未运行（桌面客户端可能没开）');

  const body = JSON.stringify({ action, params });
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: ep.port,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFQ-Token': ep.token, 'Content-Length': Buffer.byteLength(body) },
        timeout: timeoutMs,
        // 关键：禁用连接复用。
        // 启用 keep-alive 时，服务端在响应后关闭了空闲连接，客户端仍把新请求
        // 塞进那条已死的 socket，回包永远收不到 —— 表现为「日志显示已完成，CLI 一直不返回」。
        agent: false,
      },
      (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', (c) => {
          chunks.push(c);
          bytes += c.length;
        });
        res.on('aborted', () => reject(new Error('RPC 连接被中断（可能是响应体过大或服务端提前关闭）')));
        res.on('end', () => {
          if (!bytes) return reject(new Error('RPC 返回空响应'));
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!payload.ok) return reject(new Error(payload.error || 'RPC 调用失败'));
            resolve(payload.result);
          } catch (err) {
            reject(new Error(`RPC 响应不是合法 JSON：${err.message}（${bytes} 字节）`));
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error(`RPC 超时（${Math.round((Date.now() - startedAt) / 1000)}s）`));
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** 探测是否有可用实例 */
async function isAvailable(timeoutMs = 800) {
  try {
    await call('ping', {}, timeoutMs);
    return true;
  } catch {
    return false;
  }
}

module.exports = { start, stop, call, isAvailable, readEndpoint, PORT_FILE };
