/**
 * 环境自检
 *
 * 设计约束：
 * - **不让用户先开窗口**。自检自己起一个隔离沙箱，跑完即销毁。
 * - **不访问任何外部站点**：沙箱页由本机临时 HTTP 服务提供，
 *   这样既有 secure context（navigator.userAgentData 只在安全上下文可用），
 *   又不会消耗平台请求额度、不会触发风控。
 * - 如果该平台的内置视窗正好开着，就直接检测那个真实窗口（更有代表性）。
 */
'use strict';

const http = require('http');
const { BrowserWindow, session } = require('electron');
const stealth = require('./stealth.cjs');
const logger = require('./logger.cjs');
const { getWindow } = require('./platform_windows.cjs');

// 注意：无 persist: 前缀 = 纯内存分区。
// 每次自检必须用**新**分区名：窗口销毁后该内存 session 也跟着失效，
// 复用会直接报 “Object has been destroyed”。
let sandboxSeq = 0;
function freshSandboxPartition() {
  sandboxSeq += 1;
  return `wfq-audit-${Date.now()}-${sandboxSeq}`;
}

const SANDBOX_HTML = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>wfq-audit</title></head><body><div id="wfq-audit">ok</div></body></html>`;

/** 起一个只监听 127.0.0.1 的临时网页服务，仅用于提供 secure context */
function startLocalPage() {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(SANDBOX_HTML);
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/` });
    });
  });
}

function closeServer(server) {
  try {
    server.close();
  } catch {
    /* ignore */
  }
}

/**
 * 在沙箱里探测一次可检测特征。
 * @param {string|null} platformId 传入时：若该平台窗口已开则检测真实窗口，否则仍走沙箱
 */
async function sandboxProbe(platformId = null) {
  const startedAt = Date.now();

  // 已打开的真实平台窗口优先
  const existing = platformId ? getWindow(platformId) : null;
  if (existing) {
    try {
      const probe = await stealth.probe(existing.webContents);
      const issues = stealth.auditProbe(probe);
      logger.info(
        'app',
        'env-audit',
        issues.length ? `自检（真实窗口）发现 ${issues.length} 处差异` : '自检（真实窗口）通过',
        { platform: platformId, durationMs: Date.now() - startedAt, detail: { source: 'platform-window', issues, probe } }
      );
      return {
        ok: true,
        source: 'platform-window',
        platformId,
        probe,
        issues,
        chromium: stealth.chromiumVersion(),
        durationMs: Date.now() - startedAt,
      };
    } catch {
      /* 真实窗口探测失败就退回沙箱 */
    }
  }

  let win = null;
  let local = null;
  try {
    local = await startLocalPage();

    const ses = session.fromPartition(freshSandboxPartition());
    win = new BrowserWindow({
      width: 1280,
      height: 860,
      show: false,
      webPreferences: { session: ses, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });

    const harden = await stealth.hardenWebContents(win.webContents);
    if (win.isDestroyed()) throw new Error('沙箱窗口被提前销毁');

    await win.loadURL(local.url);
    await new Promise((r) => setTimeout(r, 350));

    const probe = await stealth.probe(win.webContents);
    const issues = stealth.auditProbe(probe);
    if (!harden.ok) issues.unshift(`伪装未完全生效：${harden.message}`);

    logger.info(
      'app',
      'env-audit',
      issues.length ? `自检（沙箱）发现 ${issues.length} 处差异` : '自检（沙箱）通过：无 Electron 痕迹',
      {
        platform: platformId,
        durationMs: Date.now() - startedAt,
        detail: { source: 'sandbox', hardened: harden.ok, issues, probe },
      }
    );

    return {
      ok: true,
      source: 'sandbox',
      platformId,
      probe,
      issues,
      chromium: stealth.chromiumVersion(),
      hardened: harden.ok,
      durationMs: Date.now() - startedAt,
    };
  } catch (err) {
    logger.error('app', 'env-audit-fail', `自检失败：${err.message}`, {
      platform: platformId,
      detail: { stack: String(err.stack).slice(0, 500) },
    });
    return {
      ok: false,
      source: 'sandbox',
      platformId,
      message: `自检失败：${err.message}`,
      probe: {},
      issues: [],
      chromium: stealth.chromiumVersion(),
    };
  } finally {
    try {
      if (win && !win.isDestroyed()) win.destroy();
    } catch {
      /* ignore */
    }
    if (local) closeServer(local.server);
  }
}

module.exports = { sandboxProbe };
