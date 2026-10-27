'use strict';

/**
 * 图片指纹（辅助人工核验，不替代人）
 *
 * 两种信号，成本都为零（不额外请求平台页面，只抓图片 CDN）：
 *  1. imageId —— 阿里图床文件名里的唯一 id（O1CN01…）。
 *     不同卖家复用同一张主图时，这个 id 完全相同 → 基本等于「同款」的强证据
 *     （代发生意里淘宝卖家直接拿 1688 主图用，非常常见）。
 *  2. dHash  —— 8×8 感知哈希，抗缩放/压缩/轻微水印，算汉明距离当相似度。
 *
 * 只用于「排序 + 给建议」，绝不自动判定同款。
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');

const PATHS = require('./paths.cjs');

const CACHE_PATH = path.join(PATHS.ROOT, 'data', 'image-hash.json');
const CACHE_MAX = 4000;

// ───────────────────────── 图片 URL 处理 ─────────────────────────

/** 阿里图床唯一图片 id：.../O1CN01abc_!!卖家id-0-cib.jpg → o1cn01abc */
function imageId(url) {
  const u = String(url || '');
  const m = u.match(/\/(o1cn[0-9a-z]+)/i);
  return m ? m[1].toLowerCase() : null;
}

/** Electron 的 nativeImage 解不了 webp，改取同图的 jpg 版本 */
function toDecodable(url) {
  return String(url || '')
    .replace(/_\.webp$/i, '')
    .replace(/\.webp$/i, '')
    .replace(/_(\d+x\d+q\d+)\.(jpg|png)(_)?$/i, (m0, size, ext) => `_${size}.${ext}`);
}

// ───────────────────────── 抓图 + 哈希 ─────────────────────────

function fetchBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error('链接无效'));
    }
    const mod = target.protocol === 'https:' ? https : http;
    const req = mod.get(
      url,
      {
        timeout: 12000,
        headers: {
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36',
          Referer: 'https://www.taobao.com/',
          Accept: 'image/avif,image/webp,image/jpeg,image/png,*/*',
        },
      },
      (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location && redirects < 3) {
          res.resume();
          return resolve(fetchBuffer(new URL(res.headers.location, url).href, redirects + 1));
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`HTTP ${res.statusCode}`));
        }
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > 6 * 1024 * 1024) {
            req.destroy(new Error('图片过大'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => resolve(Buffer.concat(chunks)));
      }
    );
    req.on('timeout', () => req.destroy(new Error('超时')));
    req.on('error', reject);
  });
}

/**
 * dHash：缩到 9×8，比较相邻像素亮度，得到 64 位指纹。
 *
 * 用 Chromium 的 canvas 解码，而不是 Electron 的 nativeImage ——
 * 淘宝/京东大量图片是 webp，nativeImage 直接解不了（报「图片解码失败」）。
 */
function dhashFromPixels(pixels) {
  // pixels: 9×8 的 RGBA 数组
  let bits = '';
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const i1 = (y * 9 + x) * 4;
      const i2 = (y * 9 + x + 1) * 4;
      const l1 = pixels[i1] * 0.114 + pixels[i1 + 1] * 0.587 + pixels[i1 + 2] * 0.299;
      const l2 = pixels[i2] * 0.114 + pixels[i2 + 1] * 0.587 + pixels[i2 + 2] * 0.299;
      bits += l1 > l2 ? '1' : '0';
    }
  }
  return BigInt('0b' + bits).toString(16).padStart(16, '0');
}

/** 隐藏窗口里的解码器：一次建窗，批量 hash */
function createCanvasHasher(BrowserWindow) {
  let win = null;
  let ready = null;

  const ensure = async () => {
    if (ready) return ready;
    win = new BrowserWindow({
      show: false,
      width: 200,
      height: 200,
      webPreferences: { offscreen: true, contextIsolation: true, sandbox: false },
    });
    ready = win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent('<html><body></body></html>'));
    return ready;
  };

  return async function hashBuffer(buffer) {
    await ensure();
    if (!win || win.isDestroyed()) throw new Error('解码窗口已关闭');
    const dataUrl = 'data:image/*;base64,' + buffer.toString('base64');
    const pixels = await win.webContents.executeJavaScript(`
      (async () => {
        const img = new Image();
        img.src = ${JSON.stringify(dataUrl)};
        await img.decode();
        const c = document.createElement('canvas');
        c.width = 9; c.height = 8;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0, 9, 8);
        return Array.from(ctx.getImageData(0, 0, 9, 8).data);
      })()
    `);
    if (!Array.isArray(pixels) || pixels.length < 9 * 8 * 4) throw new Error('像素读取失败');
    return dhashFromPixels(pixels);
  };
}

/** 两个 dHash 的相似度（0~1） */
function similarity(h1, h2) {
  if (!h1 || !h2 || h1.length !== h2.length) return 0;
  let diff = 0;
  for (let i = 0; i < h1.length; i++) {
    let a = parseInt(h1[i], 16);
    let b = parseInt(h2[i], 16);
    let x = a ^ b;
    while (x) {
      diff += x & 1;
      x >>= 1;
    }
  }
  return 1 - diff / (h1.length * 4);
}

// ───────────────────────── 缓存 ─────────────────────────

function readCache() {
  try {
    const data = JSON.parse(fs.readFileSync(CACHE_PATH, 'utf8'));
    return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
  } catch {
    return {};
  }
}

function writeCache(cache) {
  try {
    const keys = Object.keys(cache);
    const trimmed = keys.length > CACHE_MAX ? Object.fromEntries(keys.slice(-CACHE_MAX).map((k) => [k, cache[k]])) : cache;
    fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
    fs.writeFileSync(CACHE_PATH, JSON.stringify(trimmed), 'utf8');
  } catch {
    /* 缓存写不进去不影响主流程 */
  }
}

/**
 * 批量计算图片指纹（带缓存）。
 *
 * @param {Array<{url:string, image?:string}>} items
 * @param {{nativeImage:object, limit?:number, concurrency?:number}} opts
 * @returns {Promise<Map<string,{dhash:string|null, imageId:string|null, error?:string}>>}
 */
async function ensureHashes(items, { hasher, limit = 80, concurrency = 6 } = {}) {
  const cache = readCache();
  const out = new Map();
  const pending = [];

  for (const it of items.slice(0, limit)) {
    const url = it.image || it.url;
    const key = String(url || '');
    if (!key) continue;
    const iid = imageId(key);
    if (cache[key] && cache[key].dhash) {
      out.set(key, { dhash: cache[key].dhash, imageId: iid, cached: true });
    } else {
      pending.push({ url: key, iid });
    }
  }

  let cursor = 0;
  let changed = false;
  const worker = async () => {
    while (cursor < pending.length) {
      const job = pending[cursor++];
      try {
        const buf = await fetchBuffer(job.url);
        const h = await hasher(buf);
        cache[job.url] = { dhash: h, at: Date.now() };
        changed = true;
        out.set(job.url, { dhash: h, imageId: job.iid });
      } catch (err) {
        out.set(job.url, { dhash: null, imageId: job.iid, error: err.message });
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, pending.length || 1) }, worker));
  if (changed) writeCache(cache);
  return out;
}

module.exports = { imageId, toDecodable, dhashFromPixels, createCanvasHasher, similarity, ensureHashes, cachePath: CACHE_PATH };
