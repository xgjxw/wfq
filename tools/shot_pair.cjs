/**
 * 渲染「找货源配对视图」并截图（验收用，不进产品）
 *
 * 走的是真实交互路径：搜索结果行 →「更多操作」→「找 1688 货源」→ 配对视图。
 * 打分结果用桌面端真实的 source_plan.scoreCandidates 算好再注入，
 * 所以截图里的差价/档位是真算出来的，不是摆样子。
 *
 * 用法：
 *   cd frontend && npm run preview
 *   node tools/shot_pair.cjs
 * 产物：output/ui/pair-view.png
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'output', 'ui');
const SNAPSHOT = 'C:/Users/Administrator/AppData/Roaming/wangfengqi-desktop/data/searches';

/** 取一个真实抓取快照里的 1688 shaped 条目 */
function loadSnapshot() {
  const files = fs
    .readdirSync(SNAPSHOT)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .sort();
  // 挑最近一次**真的有 1688 数据**的快照：配额耗尽的那几次 shaped 是空的
  for (let i = files.length - 1; i >= 0; i -= 1) {
    const data = JSON.parse(fs.readFileSync(path.join(SNAPSHOT, files[i]), 'utf8'));
    const row = (data.results || []).find((r) => r.platform === '1688');
    const shaped = (row && row.shaped) || [];
    if (shaped.length) return { keyword: data.keyword, shaped };
  }
  throw new Error('快照里没有带 1688 shaped 的记录');
}

async function main() {
  const sourcePlan = require(path.join(ROOT, 'desktop', 'source_plan.cjs'));
  const { chromium } = require(path.join(ROOT, 'frontend', 'node_modules', 'playwright'));

  const snap = loadSnapshot();
  if (!snap.shaped.length) throw new Error('快照里没有 shaped 数据');

  // 锚点：假装这是从「今日」页点的这件零售商品
  const anchor = {
    platform: 'gwdang',
    itemId: 'dp-demo',
    title: snap.shaped[0].title,
    price: 99,
    mall: '爱尚熊京东自营旗舰店',
    image: snap.shaped[0].image || '',
  };

  const ranked = sourcePlan.scoreCandidates(anchor, snap.shaped);

  // 一次普通搜索的结果里带一条**零售**行（购物党）+ 1688 货源行：
  // 找货源要对零售行点，1688 行自己就是货源，按钮是禁用的
  const retail = { ...snap.shaped[0], platform: 'gwdang', itemId: 'dp-demo', title: anchor.title, mall: anchor.mall };
  const batch = {
    keyword: '爱尚熊 玩偶',
    platforms: ['gwdang', '1688'],
    durationMs: 2400,
    observedAt: new Date().toISOString(),
    results: [
      { ok: true, platform: 'gwdang', name: '购物党', keyword: '爱尚熊 玩偶', guard: 'passed', total: 1, shaped: [retail] },
      {
        ok: true,
        platform: '1688',
        name: '1688 批发',
        keyword: '爱尚熊 玩偶',
        guard: 'passed',
        total: snap.shaped.length,
        shaped: snap.shaped.slice(0, 3),
      },
    ],
    summary: { totalCount: 4, okCount: 2, platformCount: 2 },
  };

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1200 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });

  await page.addInitScript(
    ({ batchData, rankedData, anchorData }) => {
      const known = {
        isElectron: true,
        appVersion: async () => '1.4.6-ui',
        sourceQuery: async () => ({ query: '爱尚熊 玩偶', noun: '玩偶', brand: '爱尚熊', alternates: ['公仔'] }),
        sourceRank: async () => rankedData,
        saveMatches: async (pairs) => ({ saved: (pairs || []).length, skipped: 0, keys: [] }),
        searchPlatforms: async () => batchData,
        searchLowest: async () => batchData,
        history: { list: async () => [], remove: async () => ({ ok: true }) },
        watch: {
          list: async () => ({ items: [], count: 0, limit: 60 }),
          add: async () => ({ created: true, count: 1, overLimit: false }),
          remove: async () => ({ removed: 1, count: 0 }),
          onProgress: () => () => {},
        },
        settings: { get: async () => ({ dailyRefresh: { enabled: false }, watchSchedule: { enabled: false, times: [] } }) },
        schedule: { next: async () => ({ ok: true, next: null, enabled: false, times: [] }) },
        quota: { snapshot: async () => ({}) },
        getAllPlatforms: async () => [],
        platformList: async () => [],
        loginState: async () => ({}),
        hot: {
          report: async () => ({ generatedAt: new Date().toISOString(), windowDays: 7, totals: { items: 0, recent: 0, newInWindow: 0, rounds: 0 }, hot: [], terms: [], attributes: [] }),
        },
      };
      window.electronAPI = new Proxy(known, {
        get(target, prop) {
          if (prop in target) return target[prop];
          return async () => ({ ok: true });
        },
      });
      // 模拟「从今日页点找货源」：锚点 + 查询词已在跨页模块里
      window.__wfqDemoAnchor = anchorData;
    },
    { batchData: batch, rankedData: ranked, anchorData: anchor }
  );

  await page.goto('http://127.0.0.1:4173/#search', { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  await page.locator('input[type=text],input:not([type])').first().fill(snap.keyword || '玩偶');
  await page.locator('button', { hasText: '开始搜索' }).first().click();
  await page.waitForTimeout(1200);

  const more = page.getByRole('button', { name: /更多操作/ }).first();
  await more.click();
  await page.getByText('找 1688 货源').first().click();
  await page.getByText('给这一件找货源').first().waitFor({ timeout: 10000 });
  await page.waitForTimeout(900);

  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'pair-view.png');
  await page.screenshot({ path: file, fullPage: true });

  const text = await page.locator('body').innerText();
  console.log(`截图：${file}`);
  console.log(`配对视图出现：${text.includes('给这一件找货源')}`);
  console.log(`有差价列：${text.includes('差价 / 倍数')}`);
  console.log(`有档位：${text.includes('可替代') || text.includes('疑似同款')}`);
  console.log(`有「是同款/不是」按钮：${text.includes('是同款') && text.includes('不是')}`);
  console.log(`页面错误：${errors.length ? errors.join(' | ') : '无'}`);
  await browser.close();
  if (errors.length) process.exit(1);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
