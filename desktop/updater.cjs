'use strict';

/**
 * 前端热更新（通道 A）
 *
 * 为什么单独一条通道：本项目的代码天然分两半 —— 主进程/核心在 app.asar（只读），
 * 前端在 resources/frontend/dist（asar 外面）。改前端只要换那份静态文件 + reload，
 * 不需要重启进程、不需要重装 84MB 安装包。改 core.cjs/main.cjs 才走 electron-updater
 * 那条整包通道（见 docs/31-自动更新.md）。
 *
 * 设计要点（四条，缺一条就会出事故）：
 *  1. 装到 %APPDATA%/wangfengqi-desktop/frontend/dist，而不是安装目录 ——
 *     安装目录以后可能落在 C:\Program Files（非管理员不可写）；而且卸载重装不丢更新。
 *  2. 版本戳：构建产物里必须有 build.json，否则无法判断「要不要更新」。
 *  3. 原子替换：解压到 dist.next → 校验 → dist 改名为 dist.prev → dist.next 改名为 dist。
 *     中途失败最坏是「用回随包那份」，不会白屏；dist.prev 保留一份用于回滚。
 *  4. 完整性：manifest 里必须带 sha256，校验不过一律不落地。
 *
 * 本模块不 require electron，纯 Node + 文件系统，便于用 node desktop/updater.test.cjs 单测。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const https = require('https');
const crypto = require('crypto');
const yauzl = require('yauzl');

const PATHS = require('./paths.cjs');

/** 热更新存放目录（与安装目录解耦） */
const HOT_ROOT = path.join(PATHS.USER_DATA, 'frontend');
/** 当前生效的热更新产物 */
const ACTIVE_DIST = path.join(HOT_ROOT, 'dist');
/** 上一版（回滚用） */
const PREV_DIST = path.join(HOT_ROOT, 'dist.prev');
/** 更新源配置 */
const CONFIG_PATH = path.join(PATHS.DATA, 'update.json');
/** 新版本临时解压处 */
const STAGING_DIST = path.join(HOT_ROOT, 'dist.next');

const DEFAULT_CONFIG = { source: '', autoCheck: true, timeoutMs: 60000 };

// ───────────────────────── 配置 ─────────────────────────

function readConfig() {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, 'utf8');
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_CONFIG, ...(parsed || {}) };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function writeConfig(patch) {
  const next = { ...readConfig(), ...(patch || {}) };
  fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
  fs.writeFileSync(CONFIG_PATH, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

/**
 * 更新源解析：
 *  - http(s)://…  走网络
 *  - \\server\share\releases 或 D:/releases  走本地/局域网目录（团队内最省事）
 */
function parseSource(source) {
  const raw = String(source || '').trim().replace(/\/+$/, '');
  if (!raw) return null;
  if (/^https?:\/\//i.test(raw)) return { kind: 'http', base: raw };
  if (/^file:\/\//i.test(raw)) return { kind: 'file', base: raw.replace(/^file:\/\//i, '') };
  return { kind: 'file', base: raw };
}

function joinSource(parsed, relative) {
  if (parsed.kind === 'http') return `${parsed.base}/${relative.replace(/^\/+/, '')}`;
  return path.join(parsed.base, relative);
}

// ───────────────────────── 读本地版本 ─────────────────────────

/** dist 目录的版本信息：build.json 优先，没有就退回 index.html 的 mtime */
function readBuildInfo(distDir) {
  if (!distDir) return null;
  const indexPath = path.join(distDir, 'index.html');
  let stat;
  try {
    stat = fs.statSync(indexPath);
  } catch {
    return null;
  }
  let info = null;
  try {
    info = JSON.parse(fs.readFileSync(path.join(distDir, 'build.json'), 'utf8'));
  } catch {
    info = null;
  }
  const builtAtMs = info && info.builtAt ? Date.parse(info.builtAt) : stat.mtimeMs;
  return {
    dir: distDir,
    version: (info && info.version) || null,
    builtAt: info && info.builtAt ? info.builtAt : new Date(stat.mtimeMs).toISOString(),
    builtAtMs: Number.isFinite(builtAtMs) ? builtAtMs : stat.mtimeMs,
    commit: (info && info.commit) || '',
    bundle: (info && info.bundle) || readBundleName(distDir),
  };
}

function readBundleName(distDir) {
  try {
    const html = fs.readFileSync(path.join(distDir, 'index.html'), 'utf8');
    const m = html.match(/assets\/(index-[A-Za-z0-9_-]+\.js)/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

/** 在多个候选 dist 里挑最新的那份（随包 vs 热更新） */
function pickNewest(dirs) {
  let best = null;
  for (const dir of dirs) {
    if (!dir) continue;
    const info = readBuildInfo(dir);
    if (!info) continue;
    if (!best || info.builtAtMs > best.builtAtMs) best = info;
  }
  return best;
}

function activeBuildInfo() {
  return readBuildInfo(ACTIVE_DIST);
}

/** 热更新那份是否可用（磁盘上真的能跑） */
function hasActiveDist() {
  return fs.existsSync(path.join(ACTIVE_DIST, 'index.html'));
}

// ───────────────────────── 网络 ─────────────────────────

function requestText(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, { headers: { 'Cache-Control': 'no-cache' } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(requestText(new URL(res.headers.location, url).toString(), timeoutMs));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`下载失败 HTTP ${res.statusCode}：${url}`));
        return;
      }
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`请求超时（${timeoutMs}ms）：${url}`)));
    req.on('error', reject);
  });
}

function downloadTo(url, destFile, timeoutMs) {
  return new Promise((resolve, reject) => {
    const lib = url.startsWith('https:') ? https : http;
    const req = lib.get(url, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        res.resume();
        resolve(downloadTo(new URL(res.headers.location, url).toString(), destFile, timeoutMs));
        return;
      }
      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`下载失败 HTTP ${res.statusCode}：${url}`));
        return;
      }
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      const ws = fs.createWriteStream(destFile);
      let bytes = 0;
      res.on('data', (c) => {
        bytes += c.length;
      });
      res.pipe(ws);
      ws.on('finish', () => resolve({ bytes }));
      ws.on('error', reject);
      res.on('error', reject);
    });
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`下载超时（${timeoutMs}ms）：${url}`)));
    req.on('error', reject);
  });
}

async function readManifest(source, timeoutMs) {
  const parsed = parseSource(source);
  if (!parsed) throw new Error('没有配置更新源');
  if (parsed.kind === 'http') {
    const text = await requestText(joinSource(parsed, 'manifest.json'), timeoutMs);
    return JSON.parse(text);
  }
  const file = joinSource(parsed, 'manifest.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ───────────────────────── 校验与安装 ─────────────────────────

/** ISO → 10-28 14:24（日志与提示里给人看的时间） */
function fmtTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const p2 = (n) => String(n).padStart(2, '0');
  return `${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}`;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function extractZip(zipPath, destDir) {
  return new Promise((resolvePromise, rejectPromise) => {
    fs.mkdirSync(destDir, { recursive: true });
    yauzl.open(zipPath, { lazyEntries: true }, (err, zip) => {
      if (err) return rejectPromise(new Error(`打开压缩包失败：${err.message}`));
      let settled = false;
      const fail = (e) => {
        if (settled) return;
        settled = true;
        rejectPromise(e);
      };
      zip.on('error', (e) => fail(new Error(`解压失败：${e.message}`)));
      zip.on('end', () => {
        if (settled) return;
        settled = true;
        resolvePromise();
      });
      zip.on('entry', (entry) => {
        const name = String(entry.fileName || '').replace(/\\/g, '/');
        // 防目录穿越：只接受相对路径
        if (!name || name.startsWith('/') || name.includes('../') || /^[A-Za-z]:/.test(name)) {
          zip.readEntry();
          return;
        }
        const target = path.join(destDir, name);
        if (/\/$/.test(name)) {
          fs.mkdirSync(target, { recursive: true });
          zip.readEntry();
          return;
        }
        fs.mkdirSync(path.dirname(target), { recursive: true });
        zip.openReadStream(entry, (e2, rs) => {
          if (e2) return fail(new Error(`读取 ${name} 失败：${e2.message}`));
          const ws = fs.createWriteStream(target);
          rs.on('error', (e3) => fail(new Error(`写出 ${name} 失败：${e3.message}`)));
          ws.on('error', (e4) => fail(new Error(`写出 ${name} 失败：${e4.message}`)));
          ws.on('close', () => zip.readEntry());
          rs.pipe(ws);
        });
      });
      zip.readEntry();
    });
  });
}

/** dist.next → dist，旧的留一份 dist.prev */
function activateStaged() {
  fs.rmSync(PREV_DIST, { recursive: true, force: true });
  if (fs.existsSync(ACTIVE_DIST)) fs.renameSync(ACTIVE_DIST, PREV_DIST);
  fs.renameSync(STAGING_DIST, ACTIVE_DIST);
}

function rollback() {
  if (!fs.existsSync(path.join(PREV_DIST, 'index.html'))) {
    return { ok: false, message: '没有可回滚的上一版' };
  }
  fs.rmSync(ACTIVE_DIST, { recursive: true, force: true });
  fs.renameSync(PREV_DIST, ACTIVE_DIST);
  return { ok: true, message: '已回滚到上一版前端', build: activeBuildInfo() };
}

// ───────────────────────── 对外流程 ─────────────────────────

/**
 * 检查是否有前端更新。
 * @param {{ bundledDistDir?: string, timeoutMs?: number }} opts
 */
async function check(opts = {}) {
  const cfg = readConfig();
  const timeoutMs = Number(opts.timeoutMs || cfg.timeoutMs || DEFAULT_CONFIG.timeoutMs);
  const bundled = opts.bundledDistDir || null;

  const localHot = activeBuildInfo();
  const localBundled = readBuildInfo(bundled);
  const local = localHot && localBundled
    ? (localHot.builtAtMs >= localBundled.builtAtMs ? localHot : localBundled)
    : (localHot || localBundled);

  const base = {
    configured: Boolean(String(cfg.source || '').trim()),
    source: cfg.source || '',
    local: local ? { version: local.version, builtAt: local.builtAt, bundle: local.bundle, dir: local.dir } : null,
    hotActive: Boolean(localHot),
    available: false,
    remote: null,
    message: '',
  };

  if (!base.configured) {
    return { ...base, message: `未配置更新源（${CONFIG_PATH} 的 source 为空）` };
  }

  let manifest;
  try {
    manifest = await readManifest(cfg.source, timeoutMs);
  } catch (err) {
    return { ...base, message: `读取更新清单失败：${err.message}` };
  }
  if (!manifest || !manifest.zip || !manifest.zip.sha256) {
    return { ...base, message: '更新清单缺少 zip.sha256，拒绝使用（完整性校验不允许跳过）' };
  }

  const remoteBuiltAt = manifest.builtAt || manifest.publishedAt || null;
  const remoteMs = remoteBuiltAt ? Date.parse(remoteBuiltAt) : NaN;
  base.remote = {
    version: manifest.version || null,
    builtAt: remoteBuiltAt,
    commit: manifest.commit || '',
    bundle: manifest.bundle || '',
    notes: manifest.notes || '',
    size: manifest.zip.size || null,
  };

  if (local && Number.isFinite(remoteMs) && remoteMs <= local.builtAtMs) {
    return { ...base, message: `已是最新（本地构建 ${fmtTime(local.builtAt)}）` };
  }
  return { ...base, available: true, message: `发现前端新构建 ${fmtTime(remoteBuiltAt)}` };
}

/**
 * 下载并启用更新。
 * @param {{ bundledDistDir?: string, timeoutMs?: number, onStage?: (stage:string, detail?:object)=>void }} opts
 */
async function apply(opts = {}) {
  const cfg = readConfig();
  const timeoutMs = Number(opts.timeoutMs || cfg.timeoutMs || DEFAULT_CONFIG.timeoutMs);
  const onStage = typeof opts.onStage === 'function' ? opts.onStage : () => {};
  const parsed = parseSource(cfg.source);
  if (!parsed) return { ok: false, message: `未配置更新源（${CONFIG_PATH}）` };

  let manifest;
  try {
    manifest = await readManifest(cfg.source, timeoutMs);
  } catch (err) {
    return { ok: false, message: `读取更新清单失败：${err.message}` };
  }
  if (!manifest || !manifest.zip || !manifest.zip.sha256) {
    return { ok: false, message: '更新清单缺少 zip.sha256，拒绝安装' };
  }

  const zipName = manifest.zip.name || `frontend-${manifest.builtAt || Date.now()}.zip`;
  const tmpZip = path.join(os.tmpdir(), `wfq-frontend-${Date.now()}.zip`);

  onStage('download', { zip: zipName });
  try {
    if (parsed.kind === 'http') {
      await downloadTo(joinSource(parsed, zipName), tmpZip, timeoutMs);
    } else {
      fs.mkdirSync(path.dirname(tmpZip), { recursive: true });
      fs.copyFileSync(joinSource(parsed, zipName), tmpZip);
    }
  } catch (err) {
    return { ok: false, message: `下载更新包失败：${err.message}` };
  }

  let digest;
  try {
    digest = sha256File(tmpZip);
  } catch (err) {
    return { ok: false, message: `读取更新包失败：${err.message}` };
  }
  if (digest.toLowerCase() !== String(manifest.zip.sha256).toLowerCase()) {
    return { ok: false, message: `校验失败：sha256 不一致（期望 ${manifest.zip.sha256}，实际 ${digest}），已拒绝安装` };
  }

  onStage('extract');
  fs.rmSync(STAGING_DIST, { recursive: true, force: true });
  try {
    await extractZip(tmpZip, STAGING_DIST);
  } catch (err) {
    fs.rmSync(STAGING_DIST, { recursive: true, force: true });
    return { ok: false, message: err.message };
  }

  // 解压出来的必须是个能跑的前端
  const staged = readBuildInfo(STAGING_DIST);
  if (!staged) {
    fs.rmSync(STAGING_DIST, { recursive: true, force: true });
    return { ok: false, message: '更新包解压后没有 index.html，已丢弃' };
  }
  if (manifest.bundle && staged.bundle && manifest.bundle !== staged.bundle) {
    fs.rmSync(STAGING_DIST, { recursive: true, force: true });
    return { ok: false, message: `更新包内容与清单不一致（bundle ${staged.bundle} ≠ ${manifest.bundle}），已丢弃` };
  }

  onStage('activate');
  try {
    activateStaged();
  } catch (err) {
    return { ok: false, message: `启用新版本失败：${err.message}（原版本仍在）` };
  } finally {
    try {
      fs.rmSync(tmpZip, { force: true });
    } catch {
      /* 忽略 */
    }
  }

  return {
    ok: true,
    message: `前端已更新到 ${staged.version || ''}（${staged.builtAt || ''}），刷新后生效`,
    applied: { version: staged.version, builtAt: staged.builtAt, bundle: staged.bundle },
    reloadRequired: true,
  };
}

module.exports = {
  HOT_ROOT,
  ACTIVE_DIST,
  PREV_DIST,
  STAGING_DIST,
  CONFIG_PATH,
  readConfig,
  writeConfig,
  parseSource,
  readBuildInfo,
  readBundleName,
  pickNewest,
  activeBuildInfo,
  hasActiveDist,
  sha256File,
  fmtTime,
  extractZip,
  activateStaged,
  rollback,
  check,
  apply,
};
