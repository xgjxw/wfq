'use strict';

/**
 * 找货实验 · ③ 本地视觉模型重排（docs/37 §4 G2）
 *
 * 做什么：拿 ① 现状组跑出来的候选（`data/sourcing/arm-keyword.json`），
 * 用本地视觉向量模型（CLIP 类）把「零售主图」和「候选主图」算相似度，重新排序。
 *
 * 红线：
 *   - 模型**只装在开发环境**（本文件 dynamic require），不进产品依赖
 *   - 不发任何请求，纯离线
 *
 * 安装（可选，不装就只输出「未安装」）：
 *   cd desktop && npm i -D @xenova/transformers
 *
 * 用法：
 *   node tools/sourcing_rerank.cjs                 # 全部样本
 *   node tools/sourcing_rerank.cjs --only S01,S06
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.WFQ_DATA_DIR || path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'wangfengqi-desktop', 'data');
const SRC_FILE = path.join(DATA_DIR, 'sourcing', 'arm-keyword.json');
const OUT_FILE = path.join(DATA_DIR, 'sourcing', 'arm-rerank.json');

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return fallback;
}

function loadTransformers() {
  const candidates = [
    path.join(ROOT, 'desktop', 'node_modules', '@xenova', 'transformers'),
    path.join(ROOT, 'node_modules', '@xenova', 'transformers'),
  ];
  for (const p of candidates) {
    try {
      return require(p);
    } catch {
      /* 继续找 */
    }
  }
  return null;
}

/**
 * 把二进制转成 RawImage。
 *
 * ⚠️ @xenova/transformers 2.17 的 `RawImage.read()` 只认**字符串 URL/路径**或 RawImage 实例，
 * 传 `{data, mimetype}` 会抛 `Unsupported input type: object`（2026-10-30 实测，20 个样本全挂）。
 * 所以这里用 data URL，既绕开类型限制，也不用把缓存文件路径拼给模型。
 */
function mimeOf(buf) {
  const b = Buffer.from(buf);
  if (b.length > 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  if (b[0] === 0xff && b[1] === 0xd8) return 'image/jpeg';
  if (b.toString('ascii', 1, 4) === 'PNG') return 'image/png';
  if (b.toString('ascii', 0, 4) === 'GIF8') return 'image/gif';
  return 'image/jpeg';
}

/**
 * 落成真实文件再按路径读。
 *
 * 踩过的两个坑（都是这条工具以前没真跑过）：
 *   1. 传 `{data, mimetype}` → `Unsupported input type: object`（read() 只认字符串/RawImage）
 *   2. 传 data URL → Node 下 getFile() 会把它当**文件路径**去读，报 404
 * 所以老老实实写文件，用带扩展名的路径交给 RawImage。
 */
async function toRawImage(tf, buf, cacheDir) {
  const crypto = require('crypto');
  const mime = mimeOf(buf);
  const ext = mime === 'image/webp' ? 'webp' : mime === 'image/png' ? 'png' : mime === 'image/gif' ? 'gif' : 'jpg';
  const file = path.join(cacheDir, crypto.createHash('sha1').update(buf).digest('hex') + '.' + ext);
  if (!fs.existsSync(file)) fs.writeFileSync(file, buf);
  return tf.RawImage.read(file);
}

/** 取图片二进制（本地缓存优先，避免每个样本重复下载） */
async function fetchImage(url, cacheDir) {
  const crypto = require('crypto');
  const key = crypto.createHash('sha1').update(String(url)).digest('hex');
  const file = path.join(cacheDir, key);
  if (fs.existsSync(file)) return fs.readFileSync(file);
  const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!res.ok) throw new Error(`图片下载失败 ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  fs.writeFileSync(file, buf);
  return buf;
}

async function main() {
  const only = arg('only', null);
  if (!fs.existsSync(SRC_FILE)) {
    console.error(`还没有 ① 的结果：${SRC_FILE}\n先跑 node tools/sourcing_experiment.cjs --arm keyword --only S01`);
    process.exit(1);
  }
  const src = JSON.parse(fs.readFileSync(SRC_FILE, 'utf8'));
  const onlyIds = only ? String(only).split(',').map((s) => s.trim()) : null;
  const ids = Object.keys(src.samples || {}).filter((id) => !onlyIds || onlyIds.includes(id));
  if (!ids.length) {
    console.log('没有要重排的样本');
    return;
  }

  const tf = loadTransformers();
  if (!tf) {
    console.log('本地视觉模型没装，③ 组先跳过。');
    console.log('装法（只装开发依赖，不进产品）：cd desktop && npm i -D @xenova/transformers');
    console.log(`已可用的 ① 数据：${ids.length} 个样本 → ${SRC_FILE}`);
    process.exit(3);
  }

  const cacheDir = path.join(DATA_DIR, 'sourcing', 'img-cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  console.log('加载 CLIP 模型（首次会下载权重，只看本地缓存）…');
  const extractor = await tf.pipeline('image-feature-extraction', 'Xenova/clip-vit-base-patch32');

  const out = { arm: 'rerank', model: 'clip-vit-base-patch32', startedAt: new Date().toISOString(), samples: {} };
  const cosine = (a, b) => {
    let dot = 0;
    let na = 0;
    let nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i];
      na += a[i] * a[i];
      nb += b[i] * b[i];
    }
    return dot / (Math.sqrt(na) * Math.sqrt(nb));
  };

  for (const id of ids) {
    const s = src.samples[id];
    if (!s || !s.items || !s.items.length) continue;
    process.stdout.write(`  ${id} ${s.category} ${s.items.length} 个候选 … `);
    try {
      const target = await extractor(await toRawImage(tf, await fetchImage(s.image, cacheDir), cacheDir));
      const targetVec = Array.from(target.data);
      const scored = [];
      for (const it of s.items) {
        if (!it.image) continue;
        try {
          const t = await extractor(await toRawImage(tf, await fetchImage(it.image, cacheDir), cacheDir));
          scored.push({ ...it, visualSim: Number(cosine(targetVec, Array.from(t.data)).toFixed(4)) });
        } catch (e) {
          scored.push({ ...it, visualSim: null, error: e.message });
        }
      }
      scored.sort((a, b) => (b.visualSim || 0) - (a.visualSim || 0));
      scored.forEach((it, i) => (it.rerankRank = i + 1));
      out.samples[id] = { ...s, items: scored };
      console.log(`完成（Top1 相似 ${scored[0] ? scored[0].visualSim : '—'}）`);
    } catch (err) {
      console.log(`失败：${err.message}`);
      out.samples[id] = { ...s, error: err.message };
    }
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');
  }

  console.log(`\n落在：${OUT_FILE}`);
  console.log('下一步：在复核台里标出每个样本的真货源，再算命中率@5 / 首个命中排名。');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
