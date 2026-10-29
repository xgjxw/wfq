#!/usr/bin/env node
/**
 * 同款分组复核台（本地网页，迭代 3 的标注工具）
 *
 * 为什么要有它：CSV 里只有标题，没图没链接，人没法判断是不是同款。
 * 这里起一个本地服务，把缩略图（带正确的 Referer 代理，绕过防盗链）、标题、价格、
 * 链接一次摆出来，点一下就把判定写进 judgments.json。
 *
 * 用法：node tools/review_grouping_server.cjs [--port 7788]
 * 然后浏览器打开 http://127.0.0.1:7788
 *
 * 判定结果：desktop/fixtures/grouping/judgments.json
 *   { "<group_id>|<itemId>": "1" | "0" }
 * 之后跑 tools/freeze_grouping_fixture.cjs 冻成 cases.json。
 */
'use strict';

const fs = require('fs');
const http = require('http');
const path = require('path');
const PATHS = require('../desktop/paths.cjs');

const DIR = path.join(PATHS.ROOT, 'desktop', 'fixtures', 'grouping');
const JUDGE = path.join(DIR, 'judgments.json');

// --mode sourcing 走独立的标注页（G2 找货实验，docs/37 §4）
// 单独一个文件是因为它和分组复核的数据结构完全不同，硬塞进同一个页面只会更难维护。
if (process.argv.includes('--mode') && process.argv[process.argv.indexOf('--mode') + 1] === 'sourcing') {
  require('./review_sourcing_server.cjs');
  return;
}

const portArg = process.argv.indexOf('--port');
const PORT = portArg > -1 ? Number(process.argv[portArg + 1]) : 7788;

/** 选最新的一份复核清单（CSV 被 Excel 占用时脚本会写到 .new.csv） */
function pickCsv() {
  const candidates = ['review.csv', 'pending-review.new.csv', 'review.csv']
    .map((f) => path.join(DIR, f))
    .filter((f) => fs.existsSync(f))
    .sort((x, y) => fs.statSync(y).mtimeMs - fs.statSync(x).mtimeMs);
  if (!candidates.length) {
    console.error('找不到待复核清单，先跑 node tools/build_grouping_review.cjs');
    process.exit(2);
  }
  return candidates[0];
}

function parseCsv(text) {
  const rows = [];
  let cur = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '"') {
      if (quoted && text[i + 1] === '"') {
        cell += '"';
        i += 1;
      } else quoted = !quoted;
      continue;
    }
    if (ch === ',' && !quoted) {
      cur.push(cell);
      cell = '';
      continue;
    }
    if ((ch === '\n' || ch === '\r') && !quoted) {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      cur.push(cell);
      if (cur.some((c) => c !== '')) rows.push(cur);
      cur = [];
      cell = '';
      continue;
    }
    cell += ch;
  }
  if (cell || cur.length) {
    cur.push(cell);
    if (cur.some((c) => c !== '')) rows.push(cur);
  }
  return rows;
}

function loadGroups() {
  const file = pickCsv();
  const rows = parseCsv(fs.readFileSync(file, 'utf8').trim());
  const header = rows.shift();
  const col = (n) => header.indexOf(n);
  const i = {
    group: col('group_id'),
    keyword: col('keyword'),
    platform: col('platform'),
    itemId: col('itemId'),
    title: col('title'),
    price: col('price'),
    image: col('image'),
    url: col('url'),
    sim: col('sim_to_head'),
    note: col('pi_note'),
    pi: col('pi'),
  };
  const groups = new Map();
  for (const r of rows) {
    const gid = r[i.group];
    if (!gid) continue;
    if (!groups.has(gid)) {
      groups.set(gid, { id: gid, keyword: r[i.keyword], note: i.note >= 0 ? r[i.note] : '', items: [] });
    }
    groups.get(gid).items.push({
      key: gid + '|' + r[i.itemId],
      platform: r[i.platform],
      itemId: r[i.itemId],
      title: r[i.title],
      price: r[i.price] === '' ? null : Number(r[i.price]),
      image: i.image >= 0 ? r[i.image] : '',
      url: i.url >= 0 ? r[i.url] : '',
      sim: i.sim >= 0 ? Number(r[i.sim]) : null,
      pi: i.pi >= 0 ? r[i.pi] : '',
    });
  }
  return { file, groups: [...groups.values()] };
}

/**
 * 判定状态：**以内存为准，串行落盘**。
 * 之前每次 POST 都是 read→改→write，浏览器连点时并发请求互相覆盖，实测只留下 5/117 条。
 */
let state = (() => {
  try {
    return JSON.parse(fs.readFileSync(JUDGE, 'utf8'));
  } catch (e) {
    return {};
  }
})();
let writeTimer = null;

function flushJudgments() {
  writeTimer = null;
  try {
    fs.writeFileSync(JUDGE, JSON.stringify(state, null, 2), 'utf8');
  } catch (err) {
    console.warn('写入 judgments.json 失败：' + err.message);
  }
}

function scheduleWrite() {
  if (writeTimer) return;
  writeTimer = setTimeout(flushJudgments, 150);
}

function readJudgments() {
  return state;
}
process.on('SIGINT', () => {
  flushJudgments();
  process.exit(0);
});
process.on('exit', () => {
  if (writeTimer) flushJudgments();
});

const REFERERS = {
  '1688': 'https://detail.1688.com/',
  taobao: 'https://item.taobao.com/',
  jd: 'https://item.jd.com/',
  gwdang: 'https://www.gwdang.com/',
  manmanbuy: 'https://www.manmanbuy.com/',
};

/** 图片代理：按平台补 Referer，绕开防盗链 */
async function proxyImage(url, platform) {
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
    Referer: REFERERS[platform] || 'https://www.baidu.com/',
    Accept: 'image/avif,image/webp,image/*,*/*;q=0.8',
  };
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  const buf = Buffer.from(await res.arrayBuffer());
  return { buf, type: res.headers.get('content-type') || 'image/jpeg' };
}

function html(escape) {
  const { groups } = loadGroups();
  const judged = readJudgments();
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  const done = groups.reduce((n, g) => n + g.items.filter((it) => judged[it.key]).length, 0); // 人已复核

  const cards = groups
    .map((g) => {
      const rows = g.items
        .map((it) => {
          const human = judged[it.key]; // 只有复核台点过的才算人已判
          const v = human || it.pi || '';
          const cls = human ? (human === '1' ? 'same' : 'diff') : 'prefill';
          return `<div class="item ${cls}" data-key="${escape(it.key)}" data-done="${human ? 1 : 0}">
            <div class="thumb">${
              it.image
                ? `<img loading="lazy" src="/img?u=${encodeURIComponent(it.image)}&p=${escape(it.platform)}" alt="" onerror="this.parentNode.classList.add('bad')">`
                : '<span class="noimg">无图</span>'
            }</div>
            <div class="meta">
              <div class="title">${escape(it.title)}</div>
              <div class="sub">
                <span class="plat">${escape(it.platform)}</span>
                <span class="price">${it.price == null ? '价格未知' : '¥' + it.price}</span>
                ${it.sim != null ? `<span class="sim">相似 ${it.sim.toFixed(2)}</span>` : ''}
                ${!human && it.pi ? `<span class="mine">我预判 ${it.pi === '1' ? '同款' : '不同款'}</span>` : ''}
                <span class="id">${escape(it.itemId)}</span>
                ${it.url ? `<a href="${escape(it.url)}" target="_blank" rel="noreferrer">打开链接 ↗</a>` : ''}
              </div>
            </div>
            <div class="btns">
              <button data-v="1" class="${v === '1' ? 'on' : ''}">同款 ✔</button>
              <button data-v="0" class="${v === '0' ? 'on' : ''}">不同款 ✘</button>
            </div>
          </div>`;
        })
        .join('');
      return `<section class="group">
        <header>
          <strong>${g.id}</strong>
          <span class="kw">${escape(g.keyword)}</span>
          <span class="cnt">${g.items.length} 个</span>
          ${g.note ? `<span class="note">${escape(g.note)}</span>` : ''}
          <button class="all" data-group="${g.id}">整组都是同款</button>
        </header>
        ${rows}
      </section>`;
    })
    .join('');

  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<title>同款分组 · 复核台</title>
<style>
:root{--ink:#191a2b;--mut:#8b8fa3;--line:#e8e8f0;--vio:#5754df;--ok:#127a45;--bad:#c2410c}
*{box-sizing:border-box}
body{margin:0;font:14px/1.5 "Noto Sans SC",system-ui,sans-serif;color:var(--ink);background:#f6f7fb}
header.top{position:sticky;top:0;z-index:9;background:#fff;border-bottom:1px solid var(--line);padding:10px 16px;display:flex;gap:14px;align-items:center}
header.top strong{font-size:15px}
.bar{flex:1;height:6px;background:#eeeafd;border-radius:99px;overflow:hidden}
.bar i{display:block;height:100%;background:var(--vio);width:${total ? (100 * done) / total : 0}%}
.wrap{padding:16px;max-width:1180px;margin:0 auto}
.group{background:#fff;border:1px solid var(--line);border-radius:14px;margin:0 0 14px;overflow:hidden}
.group>header{display:flex;gap:10px;align-items:center;padding:9px 14px;background:#faf9ff;border-bottom:1px solid #f2f3f5;font-size:12.5px;flex-wrap:wrap}
.group>header .kw{color:var(--mut)}
.group>header .cnt{color:#fff;background:var(--vio);border-radius:99px;padding:1px 8px;font-size:11px}
.group>header .note{color:var(--mut);font-size:11.5px}
.group>header .all{margin-left:auto;font-size:11.5px;border:1px solid var(--line);background:#fff;border-radius:99px;padding:3px 10px;cursor:pointer}
.item{display:flex;gap:12px;padding:10px 14px;border-top:1px solid #f7f7fa;align-items:center}
.item.same{background:#f2fbf6}
.item.diff{background:#fff7f4}
.item.prefill{background:#fcfcfe}
.item.prefill .btns button.on{background:#f3f1ff;border:1px dashed #c9c2f7;color:#4b3fd0;font-weight:400}
.item .mine{color:#8b8fa3;background:#f4f4f8;border-radius:6px;padding:0 6px;font-size:10.5px}
.thumb{width:64px;height:64px;flex:0 0 64px;border:1px solid #eee;border-radius:10px;background:#fff;display:flex;align-items:center;justify-content:center;overflow:hidden}
.thumb img{max-width:100%;max-height:100%;object-fit:contain}
.thumb.bad{background:#f6f6f8}
.noimg{font-size:11px;color:var(--mut)}
.meta{flex:1;min-width:0}
.title{font-size:13.5px;line-height:1.5}
.sub{display:flex;gap:10px;align-items:center;margin-top:4px;font-size:11.5px;color:var(--mut);flex-wrap:wrap}
.sub .plat{color:#4b3fd0;background:#f3f1ff;border-radius:6px;padding:0 6px}
.sub .price{font-weight:700;color:var(--ink)}
.sub a{color:var(--vio);text-decoration:none}
.btns{display:flex;gap:6px;flex:0 0 auto}
.btns button{font-size:12px;border:1px solid var(--line);background:#fff;border-radius:8px;padding:5px 10px;cursor:pointer}
.btns button.on{background:#eafaf1;border-color:#bfe6d2;color:var(--ok);font-weight:700}
.btns button[data-v="0"].on{background:#fdeee8;border-color:#f6cbb8;color:var(--bad)}
footer{padding:20px;text-align:center;color:var(--mut);font-size:12px}
</style></head><body>
<header class="top">
  <strong>同款分组复核</strong>
  <span id="stat">已复核 ${done}/${total}</span>
  <div class="bar"><i id="bar"></i></div>
  <button id="adopt" class="bulk">采纳我全部预判</button>
  <button id="clear" class="bulk">清空我的判定</button>
  <span style="color:var(--mut);font-size:12px">点「同款 / 不同款」即自动保存</span>
</header>
<div class="wrap">${cards}</div>
<footer>判定写入 desktop/fixtures/grouping/judgments.json · 完成后跑 tools/freeze_grouping_fixture.cjs</footer>
<script>
const TOTAL = ${total};
async function save(key, v){
  const r = await fetch('/judge', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({key, verdict: v})});
  try { const j = await r.json(); if (j && typeof j.total === 'number') setStat(j.total); } catch(e) {}
}
function setStat(n){
  document.getElementById('stat').textContent = '已复核 ' + n + '/' + TOTAL;
  document.getElementById('bar').style.width = (100*n/TOTAL).toFixed(1) + '%';
}
async function bulk(mode){
  const r = await fetch('/bulk', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({mode})});
  const j = await r.json();
  location.reload();
  return j;
}
document.getElementById('adopt').onclick = () => { if (confirm('把还没判的行都按我的预判记下来？（你改过的不会被覆盖）')) bulk('prefill'); };
document.getElementById('clear').onclick = () => { if (confirm('清空所有人工判定？')) bulk('clear'); };
document.addEventListener('click', async (e) => {
  const btn = e.target.closest('.btns button');
  if (btn) {
    const row = btn.closest('.item');
    const key = row.dataset.key;
    const v = btn.dataset.v;
    row.dataset.done = '1';
    row.classList.remove('prefill');
    row.querySelectorAll('.btns button').forEach(b => b.classList.toggle('on', b === btn));
    row.classList.toggle('same', v === '1');
    row.classList.toggle('diff', v === '0');
    const mine = row.querySelector('.mine');
    if (mine) mine.remove();
    await save(key, v);
    refreshStat();
    // 自动滚到下一条还没判的
    const next = [...document.querySelectorAll('.item')].find(el => !el.classList.contains('same') && !el.classList.contains('diff'));
    if (next) next.scrollIntoView({block:'center', behavior:'smooth'});
    return;
  }
  const all = e.target.closest('button.all');
  if (all) {
    const gid = all.dataset.group;
    const rows = [...document.querySelectorAll('.item')].filter(el => el.dataset.key.startsWith(gid + '|'));
    for (const row of rows) {
      row.dataset.done = '1';
      row.classList.remove('prefill', 'diff');
      row.classList.add('same');
      row.querySelectorAll('.btns button').forEach(b => b.classList.toggle('on', b.dataset.v === '1'));
      const mine = row.querySelector('.mine');
      if (mine) mine.remove();
      await save(row.dataset.key, '1');
    }
    refreshStat();
  }
});
function refreshStat(){
  const done = document.querySelectorAll('.item[data-done="1"]').length;
  setStat(done);
}
</script></body></html>`;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

  try {
    if (url.pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html(esc));
      return;
    }
    if (url.pathname === '/img') {
      const target = url.searchParams.get('u');
      const platform = url.searchParams.get('p') || '';
      if (!target) {
        res.writeHead(400);
        res.end('missing u');
        return;
      }
      const { buf, type } = await proxyImage(target, platform);
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'public, max-age=86400' });
      res.end(buf);
      return;
    }
    if (url.pathname === '/bulk' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const { mode } = JSON.parse(body || '{}');
          const { groups } = loadGroups();
          if (mode === 'clear') {
            state = {};
          } else {
            // 采纳预判：只补还没判的，不覆盖人工改过的
            for (const g of groups) {
              for (const it of g.items) {
                if (!state[it.key] && it.pi) state[it.key] = it.pi;
              }
            }
          }
          scheduleWrite();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, total: Object.keys(state).length }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }
    if (url.pathname === '/judge' && req.method === 'POST') {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        try {
          const { key, verdict } = JSON.parse(body || '{}');
          if (!key) throw new Error('missing key');
          if (verdict === '1' || verdict === '0') state[key] = verdict;
          else delete state[key];
          scheduleWrite();
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, total: Object.keys(state).length }));
        } catch (err) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: false, error: err.message }));
        }
      });
      return;
    }
    res.writeHead(404);
    res.end('not found');
  } catch (err) {
    res.writeHead(500);
    res.end('error: ' + err.message);
  }
});

server.listen(PORT, '127.0.0.1', () => {
  const { file, groups } = loadGroups();
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  console.log(`复核台已启动：http://127.0.0.1:${PORT}`);
  console.log(`数据源：${file}`);
  console.log(`共 ${groups.length} 组 / ${total} 个商品；判定写入 ${JUDGE}`);
  console.log('按 Ctrl+C 结束。');
});
