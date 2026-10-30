/**
 * 用真实监听数据渲染「今日」页并截图（验收用，不进产品）
 *
 * 为什么需要：改完界面得真看到才敢说做完了。仓库里那个 console.spec.ts
 * 是旧版页面（#query）的，对不上现在的产物，所以这里单独起一个最小渲染脚本。
 *
 * 用法：
 *   node tools/shot_today.cjs
 * 产物：output/ui/today-hot.png
 */
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'output', 'ui');
const REPORT_FILE = path.join(ROOT, '.tmp_hotreport.json');

async function main() {
  const { chromium } = require(path.join(ROOT, 'frontend', 'node_modules', 'playwright'));
  const report = JSON.parse(fs.readFileSync(REPORT_FILE, 'utf8'));

  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 1200 }, locale: 'zh-CN', timezoneId: 'Asia/Shanghai' });

  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(m.text());
  });

  // 注入一个最小的 electronAPI：已知的给真实形状，未知的统一回 {ok:true}
  await page.addInitScript((hotReport) => {
    const known = {
      isElectron: true,
      appVersion: async () => '1.4.4-ui',
      hot: {
        report: async () => hotReport,
        round: async () => ({ at: new Date().toISOString(), requests: 0, newItems: 0, priceDrops: 0, ok: 0, stopped: null, keywords: [] }),
        onDone: () => () => {},
      },
      watch: {
        list: async () => ({ items: [], count: 0, limit: 60 }),
        estimate: async () => ({ requests: 0, groups: 0 }),
        refresh: async () => ({ requests: 0, updated: 0, missing: 0, stoppedPlatforms: {} }),
        onProgress: () => () => {},
      },
      settings: { get: async () => ({ dailyRefresh: { enabled: false }, watchSchedule: { enabled: false, times: [] } }) },
      schedule: { next: async () => ({ ok: true, next: null, enabled: false, times: [] }) },
      quota: { snapshot: async () => ({}) },
      platformList: async () => [],
      getAllPlatforms: async () => [],
      loginState: async () => ({}),
      backup: { status: async () => ({ ok: true }) },
    };
    window.electronAPI = new Proxy(known, {
      get(target, prop) {
        if (prop in target) return target[prop];
        return async () => ({ ok: true });
      },
    });
  }, report);

  await page.goto('http://127.0.0.1:4173/#today', { waitUntil: 'networkidle' });
  await page.getByText('最近热门').first().waitFor({ timeout: 15000 });
  // 等主图加载（懒加载/网络）
  await page.waitForTimeout(1500);

  fs.mkdirSync(OUT, { recursive: true });
  const file = path.join(OUT, 'today-hot.png');
  await page.screenshot({ path: file, fullPage: true });

  const hotRows = await page.locator('table tbody tr').count();
  const chips = await page.locator('button').filter({ hasText: /^[^\s]{2,6}\d+$/ }).count();
  console.log(`截图：${file}`);
  console.log(`页面错误：${errors.length ? errors.join(' | ') : '无'}`);
  console.log(`表格行数（含关注变化表）：${hotRows}，热词胶囊约 ${chips} 个`);

  await browser.close();
  if (errors.length) process.exit(1);
}

main().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
