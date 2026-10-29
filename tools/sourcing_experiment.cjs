'use strict';

/**
 * 找货实验 · ① 现状组（docs/37 §4 G2）
 *
 * 做什么：拿 `desktop/fixtures/sourcing/samples.csv` 里的 20 个零售商品，
 * 从标题抽关键词 → 通过**运行中的客户端**（本机 RPC）搜 1688 → 取前 15 条 →
 * 按主图 dHash 距离排序 → 落盘 `data/sourcing/arm-keyword.json`。
 *
 * 为什么走本机 RPC 而不是自己起 electron：
 *   客户端着 Chromium 的 Cookie 锁，另起进程会拿到空会话（见 local_api.cjs 开头）。
 *
 * 配额：1688 每小时 15 次搜索。20 个样本必须**分两天跑**：
 *   第一天 `--limit-samples 10`，第二天再跑 `--skip-done`。
 *
 * 用法：
 *   node tools/sourcing_experiment.cjs --arm keyword --limit-samples 10
 *   node tools/sourcing_experiment.cjs --arm keyword --skip-done
 *   node tools/sourcing_experiment.cjs --arm keyword --only S01,S07   # 先试跑两个
 */

const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const priceParse = require(path.join(ROOT, 'desktop', 'price_parse.cjs'));
const imageHash = require(path.join(ROOT, 'desktop', 'image_hash.cjs'));
const DATA_DIR = process.env.WFQ_DATA_DIR || path.join(process.env.APPDATA || path.join(require('os').homedir(), '.config'), 'wangfengqi-desktop', 'data');
const OUT_DIR = path.join(DATA_DIR, 'sourcing');
const SAMPLES = path.join(ROOT, 'desktop', 'fixtures', 'sourcing', 'samples.csv');
const OUT_FILE = path.join(OUT_DIR, 'arm-keyword.json');
const PORT_FILE = path.join(DATA_DIR, 'local_api.json');

// ── 极简 CSV 解析（样本表是我们自己生成的，不含换行字段） ──
function parseCsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  const header = lines.shift().split(',').map((h) => h.trim());
  return lines.map((line) => {
    const cells = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quoted) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') quoted = false;
        else cur += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    return Object.fromEntries(header.map((h, i) => [h, (cells[i] || '').trim()]));
  });
}

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (hit) return hit.slice(name.length + 3);
  const idx = process.argv.indexOf(`--${name}`);
  if (idx !== -1 && process.argv[idx + 1] && !process.argv[idx + 1].startsWith('--')) return process.argv[idx + 1];
  return process.argv.includes(`--${name}`) ? true : fallback;
}

/** 调本机 RPC（客户端必须在运行） */
function rpc(action, params = {}, timeoutMs = 180000) {
  let endpoint;
  try {
    endpoint = JSON.parse(fs.readFileSync(PORT_FILE, 'utf8'));
  } catch {
    throw new Error('桌面客户端没在运行（找不到 data/local_api.json）—— 先打开「望风起」再跑实验');
  }
  const body = JSON.stringify({ action, params });
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: endpoint.port,
        path: '/rpc',
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-WFQ-Token': String(endpoint.token) },
        timeout: timeoutMs,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          try {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (!payload || payload.ok !== true) reject(new Error((payload && payload.error) || 'RPC 失败'));
            else resolve(payload.result);
          } catch (e) {
            reject(new Error(`RPC 返回了非 JSON：${e.message}`));
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => {
      req.destroy(new Error('RPC 超时'));
    });
    req.write(body);
    req.end();
  });
}

// ── 关键词抽取 ──
//
// 中文标题没有空格，直接按空格切词会把整标题当做一个词（实测跑出来的查询是
// 「小桌子沙发边几客厅置物架 茶几 用卧室收纳床头桌」这种，搜不到东西）。
// 所以用**品类词典 + 规格词**的方式拼查询：品类词决定召回，规格词决定精度。

const NOISE = [
  '网红', '爆款', '新款', '2025', '2026', '包邮', '现货', '秒发', '厂家直销', '一件代发',
  '高颜值', 'ins', '男女', '学生', '专用', '家用', '神器', '整箱', '定制', '刻字', '同款',
  '出租房', '出租屋', '小户型', '简易', '创意', '便携', '大容量', '加厚', '北欧', '简约',
  '可折叠', '迷你', '批发', '批', '装', '送', '套装',
];

/** 品类词典：长词优先，命中即用 */
const NOUNS = {
  收纳: ['置物架', '床头柜', '边几', '茶几', '收纳箱', '收纳盒', '书架', '衣柜', '鞋架'],
  杯壶: ['保温杯', '咖啡杯', '水杯', '保温壶', '水壶', '吸管杯'],
  儿童玩具: ['磁力片', '磁力棒', '积木', '拼图', '七巧板', '玩具'],
  日用清洁: ['簸箕套装', '扫把套装', '扫把', '簸箕', '清洁刷', '拖把'],
};

/** 规格词：容量 / 尺寸 / 件数 */
function specOf(title) {
  const m = String(title || '').match(/(\d+(?:\.\d+)?)\s*(ml|ML|l|L|cm|CM|寸|片|件|根|个|包|卷)/g);
  return m ? m[0].replace(/\s+/g, '') : '';
}

function keywordsOf(title, category) {
  const text = String(title || '');
  const dict = NOUNS[category] || Object.values(NOUNS).flat();
  let noun = '';
  for (const w of dict) {
    if (text.includes(w)) {
      noun = w;
      break;
    }
  }
  if (!noun) {
    // 兜底：去掉噪音词后取前 6 个字（比整句搜索好得多）
    let t = text;
    for (const w of NOISE) t = t.split(w).join('');
    const brandLike = (t.match(/^[A-Za-z一-龥]{2,6}/) || [])[0] || '';
    noun = brandLike || t.slice(0, 6);
  }
  const spec = specOf(text);
  return [noun, spec].filter(Boolean).join(' ');
}

// ── 主流程 ──
async function main() {
  const arm = arg('arm', 'keyword');
  if (arm !== 'keyword') {
    console.error(`目前只实现了 --arm keyword（② 网页图搜走 wfq capture-image-search，③ 走 tools/sourcing_rerank.cjs）`);
    process.exit(2);
  }

  const only = arg('only', null);
  const limitSamples = Number(arg('limit-samples', 0)) || 0;
  const skipDone = Boolean(arg('skip-done', false));
  const limit = Number(arg('limit', 15)) || 15;

  const samples = parseCsv(fs.readFileSync(SAMPLES, 'utf8'));
  const onlyIds = only && only !== true ? String(only).split(',').map((s) => s.trim()) : null;
  let todo = onlyIds ? samples.filter((s) => onlyIds.includes(s.id)) : samples;

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const prev = fs.existsSync(OUT_FILE) ? JSON.parse(fs.readFileSync(OUT_FILE, 'utf8')) : { samples: {} };
  if (skipDone) todo = todo.filter((s) => !prev.samples || !prev.samples[s.id]);
  if (limitSamples) todo = todo.slice(0, limitSamples);

  if (!todo.length) {
    console.log('没有要跑的样本（都已跑过，或不匹配 --only）');
    return;
  }

  console.log(`① 现状组：${todo.length} 个样本，每个搜 1 次 1688（限 ${limit} 条）`);
  const out = { arm: 'keyword', startedAt: new Date().toISOString(), samples: { ...(prev.samples || {}) } };

  for (const s of todo) {
    const kw = keywordsOf(s.title, s.category);
    process.stdout.write(`  ${s.id} ${s.category} 「${kw}」 … `);
    const startedAt = Date.now();
    let result;
    try {
      result = await rpc('fetch', { platforms: ['1688'], keyword: kw, limit });
    } catch (err) {
      console.log(`失败：${err.message}`);
      out.samples[s.id] = { ...s, keyword: kw, error: err.message, at: new Date().toISOString() };
      fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');
      continue;
    }
    const row = (result && result.results && result.results[0]) || {};
    // RPC 返回的是「原始条目」：id / title / url / price_text / image_url，
    // 归一化（comparablePrice 等）在 snapshot_schema 里做，这里自己解析一次。
    const items = (row.items || []).map((it, i) => {
      const title = String(it.title || '').replace(/\s+/g, ' ').trim();
      const parsed = priceParse.parseItemPrice(String(it.price_text || it.priceText || ''), { title });
      const image = it.image_url || it.imageUrl || it.image || '';
      return {
        rankRaw: i + 1,
        platform: '1688',
        itemId: String(it.id || it.itemId || ''),
        title,
        price: parsed && parsed.price && parsed.price.value != null ? parsed.price.value : null,
        priceText: String(it.price_text || ''),
        moq: parsed && parsed.moq != null ? parsed.moq : null,
        url: it.url || '',
        image,
        imageId: image ? imageHash.imageId(image) : null,
        guard: it.guard || null,
      };
    });

    // 排一次序（G2 ① 的口径）：同图优先 → 标题更像的优先 → 原始顺序兜底。
    // 计划写的是「按主图 dHash 排序」，但 dHash 要用 Electron 的 canvas hasher，
    // 这里用「阿里图床 imageId（同图强信号）+ 标题 bigram 相似度」达到同样目的，
    // 且全程离线、零请求。
    const bigrams = (t) => {
      const s = String(t || '').replace(/[^一-龥a-z0-9]/gi, '');
      const set = new Set();
      for (let i = 0; i < s.length - 1; i++) set.add(s.slice(i, i + 2));
      return set;
    };
    const targetBigrams = bigrams(s.title);
    const targetImageId = s.image ? imageHash.imageId(s.image) : null;
    const similarity = (a, b) => {
      if (!a.size || !b.size) return 0;
      let inter = 0;
      for (const g of a) if (b.has(g)) inter += 1;
      return inter / Math.min(a.size, b.size);
    };
    items.forEach((it) => {
      const sameImage = Boolean(targetImageId && it.imageId && targetImageId === it.imageId);
      it.sameImageId = sameImage;
      it.titleSim = Number(similarity(targetBigrams, bigrams(it.title)).toFixed(3));
    });
    items.sort((a, b) => {
      if (a.sameImageId !== b.sameImageId) return a.sameImageId ? -1 : 1;
      if (b.titleSim !== a.titleSim) return b.titleSim - a.titleSim;
      return a.rankRaw - b.rankRaw;
    });
    items.forEach((it, i) => (it.rank = i + 1));
    // 抓到拦截/冷却时**绝不覆盖已有的好数据**：
    // 一次验证就会把 15 条候选清成 0 条，重跑时把历史结果冲掉是最亏的
    const prevSample = out.samples[s.id];
    const failed = items.length === 0 || (row.guard && row.guard !== 'passed');
    if (failed && prevSample && Array.isArray(prevSample.items) && prevSample.items.length) {
      out.samples[s.id] = {
        ...prevSample,
        lastAttemptAt: new Date().toISOString(),
        lastError: row.guard || row.message || '没拿到结果',
      };
      console.log(`0 条（${row.guard || 'empty'}）→ 保留上次的 ${prevSample.items.length} 条，不覆盖`);
    } else {
      out.samples[s.id] = {
        ...s,
        keyword: kw,
        at: new Date().toISOString(),
        durationMs: Date.now() - startedAt,
        ok: row.ok !== false,
        guard: row.guard || null,
        message: row.message || null,
        items,
      };
      console.log(`${items.length} 条${row.guard ? `（${row.guard}）` : ''} ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
    }
    fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2), 'utf8');

    // 遇到验证/冷却/配额就停：继续跑只会把 1688 越推越紧
    if (row.guard === 'verification' || row.guard === 'cooldown' || row.guard === 'quota' || row.guard === 'throttled') {
      console.log(`
停在 ${s.id}：${row.guard}${row.message ? ` —— ${row.message}` : ''}`);
      console.log('处理：① 去客户端把 1688 的验证点掉 ② 等冷却（一般 1 小时） ③ 再跑 --skip-done 续上');
      break;
    }
  }

  console.log(`\n落在：${OUT_FILE}`);
  console.log('提醒：1688 每小时 15 次 —— 20 个样本请分两天跑，别一次打完配额。');
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
