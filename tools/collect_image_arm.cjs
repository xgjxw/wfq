'use strict';

/**
 * 把「② 网页图搜」的抓取结果汇成一份 arm-image.json（G2，docs/37 §4）
 *
 * 背景：图搜必须**人手动上传**主图（docs/36 §4 的红线：不批量、不在后台用 fetch 上传），
 * 所以采集是「一次一个样本」：
 *   1. 在内置 1688 窗口打开图搜页，手动上传该样本的零售主图
 *   2. `npx electron cli.cjs capture-image-search --sample S01`
 *      → 落 `data/sourcing/S01-image-search.json`（只读当前结果页）
 * 本脚本把这些单次文件汇总成标注台认得的 `arm-image.json`，并补齐样本元数据。
 *
 * 用法：
 *   node tools/collect_image_arm.cjs            # 汇总已有的
 *   node tools/collect_image_arm.cjs --dry-run  # 只报有哪些、缺哪些
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = process.env.WFQ_DATA_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'wangfengqi-desktop', 'data');
const DIR = path.join(DATA_DIR, 'sourcing');
const KEYWORD_FILE = path.join(DIR, 'arm-keyword.json');
const OUT_FILE = path.join(DIR, 'arm-image.json');

const dry = process.argv.includes('--dry-run');

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** 图搜结果页的原始条目 → 标注台认的形状 */
function normalize(it, index) {
  const priceText = String(it.price_text || it.priceText || '');
  const m = priceText.match(/(\d+(?:\.\d+)?)/);
  return {
    platform: '1688',
    itemId: String(it.id == null ? it.itemId ?? '' : it.id),
    title: String(it.title || '').replace(/\s+/g, ' ').trim(),
    price: m ? Number(m[1]) : null,
    image: it.image_url || it.imageUrl || it.image || '',
    url: it.url || '',
    // 图搜页自带的位置就是「相似度排序」，保留原顺序当 rank，别自己重排
    rank: index + 1,
  };
}

function main() {
  const kw = readJson(KEYWORD_FILE);
  if (!kw || !kw.samples) {
    console.error(`缺少 ${KEYWORD_FILE}（先跑 ① 组）`);
    process.exit(1);
  }

  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('-image-search.json'));
  const found = new Map();
  for (const f of files) {
    const sid = f.replace('-image-search.json', '');
    const payload = readJson(path.join(DIR, f));
    if (!payload || !Array.isArray(payload.items)) continue;
    found.set(sid, payload);
  }

  const allIds = Object.keys(kw.samples).sort();
  const missing = allIds.filter((id) => !found.has(id));
  console.log(`已有图搜结果的样本：${found.size}/${allIds.length}`);
  if (missing.length) console.log(`还缺：${missing.join(', ')}`);
  if (dry) return;

  const out = { arm: 'image', model: '1688-image-search', collectedAt: new Date().toISOString(), samples: {} };
  for (const [sid, payload] of found) {
    const meta = kw.samples[sid] || {};
    const items = (payload.items || [])
      .map(normalize)
      .filter((it) => it.itemId && it.title);
    out.samples[sid] = {
      id: sid,
      category: meta.category || '',
      platform: meta.platform || '',
      itemId: meta.itemId || '',
      title: meta.title || '',
      image: meta.image || '',
      keyword: meta.keyword || '',
      capturedCount: items.length,
      capturedUrl: payload.url || '',
      capturedAt: payload.capturedAt || '',
      items,
    };
    console.log(`  ${sid}: ${items.length} 条`);
  }

  fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');
  console.log(`\n落在：${OUT_FILE}`);
  if (missing.length) {
    console.log(`补齐后重跑本命令即可 —— 标注台会自动多出「② 网页图搜」一列。`);
  } else {
    console.log('20 个样本齐了，可以在标注台里对比 ①②③ 了。');
  }
}

main();
