/**
 * 用假数据渲染「查价」页并打开某一行的「更多操作」，确认「找 1688 货源」在里面（验收用）
 *
 * 用法：
 *   cd frontend && npm run preview     # 另开一个终端
 *   node tools/shot_search.cjs
 * 产物：output/ui/search-source.png
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'output', 'ui');

// 用真实抓取快照里的 shaped 结构（手搓的假 item 缺字段会让页面渲染崩，反而测不出东西）
const batch = JSON.parse(fs.readFileSync(path.join(ROOT, '.tmp_batch.json'), 'utf8'));

async function main() {
  const { chromium } = require(path.join(ROOT, 'frontend', 'node_modules', 'playwright'));
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1100 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });

  await page.addInitScript((batchData) => {
    const known = {
      isElectron: true,
      appVersion: async () => '1.4.5-ui',
      sourceQuery: async () => ({ query: '爱尚熊 玩偶', noun: '玩偶', brand: '爱尚熊', alternates: ['公仔'] }),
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
      hot: { report: async () => ({ generatedAt: new Date().toISOString(), windowDays: 7, totals: { items: 0, recent: 0, newInWindow: 0, rounds: 0 }, hot: [], terms: [], attributes: [] }) },
    };
    window.electronAPI = new Proxy(known, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return async () => ({ ok: true });
      },
    });
  }, batch);

  await page.goto('http://127.0.0.1:4173/#search', { waitUntil: 'networkidle' });
  await page.waitForTimeout(600);
  await page.locator('input[type=text],input:not([type])').first().fill('爱尚熊 玩偶');
  await page.locator('button', { hasText: '开始搜索' }).first().click();
  await page.waitForTimeout(1500);

  const pageText = await page.locator('body').innerText();
  const expectTitle = (batch.results[0].shaped[0].title || '').slice(0, 6);
  if (!pageText.includes(expectTitle)) {
    await page.screenshot({ path: path.join(OUT, 'search-debug.png'), fullPage: true });
    console.error('搜索结果没渲染出来，已存 search-debug.png。正文前 200 字：' + pageText.slice(0, 200).replace(/\s+/g, ' '));
    await browser.close();
    process.exit(1);
  }

  // 打开第一行的「更多操作」
  const more = page.getByRole('button', { name: /更多操作/ }).first();
  await more.click();
  await page.waitForTimeout(400);

  const hasSource = await page.getByText('找 1688 货源').first().isVisible().catch(() => false);
  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'search-source.png');
  await page.screenshot({ path: file, fullPage: false });

  console.log(`截图：${file}`);
  console.log(`菜单里「找 1688 货源」：${hasSource ? '在' : '没找到'}`);
  console.log(`页面错误：${errors.length ? errors.join(' | ') : '无'}`);
  await browser.close();
  if (!hasSource || errors.length) process.exit(1);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
