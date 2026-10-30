/**
 * 单独验「主图指纹能不能算出来」（开发期自检，跑在 Electron 里）
 *
 * 为什么要单独跑：dHash 解码要用 Electron 的 canvas（淘宝/京东大量 webp，
 * nativeImage 解不了），纯 Node 里测不了。这个脚本直接建一个隐藏窗口，
 * 拿真实 1688 商品图算指纹，确认那条链路是通的。
 *
 * 用法：
 *   cd desktop && npx electron ../tools/verify_image_hash.cjs
 */
'use strict';

const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const imageHash = require(path.join(ROOT, 'desktop', 'image_hash.cjs'));

const SNAPSHOT = 'C:/Users/Administrator/AppData/Roaming/wangfengqi-desktop/data/searches';

function loadImages(n) {
  const files = fs.readdirSync(SNAPSHOT).filter((f) => f.endsWith('.json') && f !== 'index.json').sort().reverse();
  for (const f of files) {
    const data = JSON.parse(fs.readFileSync(path.join(SNAPSHOT, f), 'utf8'));
    const row = (data.results || []).find((r) => r.platform === '1688');
    const shaped = (row && row.shaped) || [];
    if (shaped.length) return shaped.slice(0, n).map((x) => ({ image: x.image, title: x.title }));
  }
  return [];
}

app.whenReady().then(async () => {
  const items = loadImages(6);
  if (!items.length) {
    console.log('没有可用的商品图');
    app.exit(1);
    return;
  }
  const hasher = imageHash.createCanvasHasher(BrowserWindow);
  const map = await imageHash.ensureHashes(items, { hasher, limit: items.length });

  let ok = 0;
  const rows = [];
  for (const it of items) {
    const rec = map.get(String(it.image || ''));
    if (rec && rec.dhash) ok += 1;
    rows.push(`${rec && rec.dhash ? rec.dhash : '(无)'}  cached=${rec && rec.cached ? 'Y' : 'N'}  ${(it.title || '').slice(0, 24)}`);
  }
  // 再验一下「同一张图的相似度」是不是 1
  const first = map.get(String(items[0].image || ''));
  const again = first && first.dhash ? imageHash.similarity(first.dhash, first.dhash) : null;

  console.log(`算到指纹：${ok}/${items.length}`);
  for (const r of rows) console.log('  ' + r);
  console.log(`同一张图自比相似度：${again}`);
  app.exit(ok === items.length ? 0 : 1);
});
