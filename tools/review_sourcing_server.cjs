#!/usr/bin/env node
/**
 * 找货实验标注台（G2，docs/37 §4）
 *
 * 左边是零售商品（要给它找 1688 货源），右边是候选：
 *   ① 关键词组（现状）   ③ 本地模型重排（装了 CLIP 才有）
 * 点一下候选图 = 标为「真货源」，再点取消。标完这里直接算两个指标：
 *   命中率@5（前 5 条里至少 1 条真货源）、首个命中排名（没找到记 16）。
 *
 * 用法：node tools/review_grouping_server.cjs --mode sourcing [--port 7789]
 * 标注结果：data/sourcing/labels.json   { "S01": ["123456", ...] }
 */

'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');

const PATHS = require('../desktop/paths.cjs');

const DIR = path.join(PATHS.DATA, 'sourcing');
const LABELS = path.join(DIR, 'labels.json');
const portArg = process.argv.indexOf('--port');
const PORT = portArg > -1 ? Number(process.argv[portArg + 1]) : 7789;

const REFERERS = {
  1688: 'https://www.1688.com/',
  taobao: 'https://s.taobao.com/',
  jd: 'https://search.jd.com/',
};

function readJson(name) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
  } catch {
    return null;
  }
}

function loadSamples() {
  const kw = readJson('arm-keyword.json');
  const rr = readJson('arm-rerank.json');
  if (!kw || !kw.samples) return [];
  return Object.entries(kw.samples)
    .map(([id, s]) => {
      const rerank = rr && rr.samples && rr.samples[id] ? rr.samples[id].items : null;
      return {
        id,
        category: s.category,
        platform: s.platform,
        itemId: s.itemId,
        title: s.title,
        image: s.image,
        keyword: s.keyword,
        error: s.error || null,
        keywordItems: s.items || [],
        rerankItems: rerank ? rerank.map((it) => ({ ...it, rank: it.rerankRank })) : null,
      };
    })
    .sort((a, b) => a.id.localeCompare(b.id));
}

function loadLabels() {
  try {
    return JSON.parse(fs.readFileSync(LABELS, 'utf8'));
  } catch {
    return {};
  }
}

function saveLabels(store) {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(LABELS, JSON.stringify(store, null, 2), 'utf8');
}

function metrics() {
  const samples = loadSamples();
  const labels = loadLabels();
  const arms = [
    { key: 'keywordItems', name: '① 关键词（现状）' },
    { key: 'rerankItems', name: '③ 本地模型重排' },
  ];
  const out = { total: samples.length, labelled: 0, arms: [] };
  for (const arm of arms) {
    let labelled = 0;
    let hit5 = 0;
    let firstSum = 0;
    for (const s of samples) {
      const truth = (labels[s.id] || []).map(String);
      const items = s[arm.key];
      if (!truth.length || !items || !items.length) continue;
      labelled += 1;
      const idx = items.findIndex((it) => truth.includes(String(it.itemId)));
      const rank = idx === -1 ? 16 : idx + 1;
      if (rank <= 5) hit5 += 1;
      firstSum += rank;
    }
    out.labelled = Math.max(out.labelled, labelled);
    out.arms.push({
      name: arm.name,
      labelled,
      hitRate5: labelled ? Number(((hit5 / labelled) * 100).toFixed(1)) : null,
      avgFirstRank: labelled ? Number((firstSum / labelled).toFixed(2)) : null,
    });
  }
  return out;
}

async function proxyImage(url, platform) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
      Referer: REFERERS[platform] || 'https://www.baidu.com/',
      Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
    },
    redirect: 'follow',
  });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return { buf: Buffer.from(await res.arrayBuffer()), type: res.headers.get('content-type') || 'image/jpeg' };
}

const esc = (v) =>
  String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function page() {
  const samples = loadSamples();
  const labels = loadLabels();
  const m = metrics();

  const card = (s) => {
    const truth = new Set((labels[s.id] || []).map(String));
    const render = (items) =>
      (items || [])
        .map(
          (it) => `<figure class="cand${truth.has(String(it.itemId)) ? ' on' : ''}" data-sample="${esc(s.id)}" data-item="${esc(it.itemId)}">
        <img src="/img?u=${encodeURIComponent(it.image)}&p=1688" loading="lazy" alt="">
        <figcaption><b>#${it.rank}</b> ${esc((it.title || '').slice(0, 40))}<br><span>${it.price != null ? '¥' + it.price : '价未知'}</span></figcaption>
      </figure>`
        )
        .join('');
    return `<section class="sample">
      <header>
        <img class="tgt" src="/img?u=${encodeURIComponent(s.image)}&p=${esc(s.platform)}" loading="lazy" alt="">
        <div>
          <h2>${esc(s.id)} · ${esc(s.category)} · 搜「<span class="kw">${esc(s.keyword || '')}</span>」</h2>
          <p>${esc(s.title)}</p>
          <p class="meta">已标真货源 ${truth.size} 条${s.error ? `<span class="err">抓取失败：${esc(s.error)}</span>` : ''}</p>
        </div>
      </header>
      <h3>① 关键词（现状）</h3>
      <div class="grid">${render(s.keywordItems) || '<i>没有候选</i>'}</div>
      ${s.rerankItems ? `<h3>③ 本地模型重排</h3><div class="grid">${render(s.rerankItems)}</div>` : ''}
    </section>`;
  };

  return `<!doctype html><meta charset="utf-8"><title>找货实验标注</title>
<style>
 body{font:14px/1.6 system-ui,"Microsoft YaHei";margin:0;background:#fafafc;color:#1b1b26}
 .bar{position:sticky;top:0;background:#fff;border-bottom:1px solid #ececf3;padding:10px 16px;z-index:9;display:flex;gap:18px;align-items:center;flex-wrap:wrap}
 .bar b{color:#4b3fd0}
 .sample{background:#fff;border:1px solid #ececf3;border-radius:12px;margin:14px 16px;padding:14px}
 .sample header{display:flex;gap:14px;align-items:flex-start;border-bottom:1px solid #f4f4f8;padding-bottom:10px}
 .tgt{width:130px;height:130px;object-fit:cover;border-radius:10px;border:1px solid #ececf3}
 h2{font-size:15px;margin:0 0 4px} h3{font-size:13px;color:#6b6c80;margin:12px 0 8px}
 .kw{color:#4b3fd0} .meta{color:#8a8b9c;font-size:12px;margin:0} .err{color:#b3261e;margin-left:8px}
 .grid{display:flex;flex-wrap:wrap;gap:10px}
 .cand{width:150px;margin:0;border:1px solid #ececf3;border-radius:10px;overflow:hidden;cursor:pointer;background:#fff}
 .cand.on{border-color:#127a45;box-shadow:0 0 0 2px #cdeadd}
 .cand img{width:100%;height:108px;object-fit:cover;display:block;background:#f4f4f8}
 .cand figcaption{font-size:11.5px;padding:6px;color:#4a4a5a}
 .cand figcaption span{color:#a13a1c;font-weight:600}
</style>
<div class="bar">
  <b>找货实验标注</b>
  <span>${m.arms.map((a) => `${esc(a.name)}：命中率@5 <b>${a.hitRate5 == null ? '—' : a.hitRate5 + '%'}</b> · 首个命中均值 <b>${a.avgFirstRank == null ? '—' : a.avgFirstRank}</b>`).join(' ｜ ')}</span>
  <span style="color:#8a8b9c">点候选图 = 标为真货源（再点取消）· 已标注 ${m.labelled}/${m.total} 个样本</span>
</div>
${samples.map(card).join('') || '<p style="padding:20px">还没有 ① 的结果：先跑 <code>node tools/sourcing_experiment.cjs --arm keyword --only S01</code></p>'}
<script>
document.addEventListener('click', async (e) => {
  const fig = e.target.closest('.cand');
  if (!fig) return;
  const on = !fig.classList.contains('on');
  fig.classList.toggle('on', on);
  await fetch('/label', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sample: fig.dataset.sample, item: fig.dataset.item, on }) });
  location.reload();
});
</script>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  if (url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(page());
    return;
  }
  if (url.pathname === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(metrics(), null, 2));
    return;
  }
  if (url.pathname === '/img') {
    try {
      const { buf, type } = await proxyImage(url.searchParams.get('u'), url.searchParams.get('p') || '');
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
    } catch (err) {
      res.writeHead(502);
      res.end('img fail: ' + err.message);
    }
    return;
  }
  if (url.pathname === '/label' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        const { sample, item, on } = JSON.parse(body || '{}');
        const store = loadLabels();
        const list = new Set((store[sample] || []).map(String));
        if (on) list.add(String(item));
        else list.delete(String(item));
        store[sample] = [...list];
        saveLabels(store);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, count: store[sample].length }));
      } catch (err) {
        res.writeHead(500);
        res.end(JSON.stringify({ ok: false, error: err.message }));
      }
    });
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`找货实验标注台：http://127.0.0.1:${PORT}`);
  console.log(`样本目录：${DIR}`);
  const m = metrics();
  if (!m.total) console.log('还没有 ① 的结果，先跑 tools/sourcing_experiment.cjs --arm keyword');
});
