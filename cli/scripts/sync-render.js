#!/usr/bin/env node
/**
 * 把桌面端的渲染器同步进 CLI 包。
 *
 * 为什么是复制而不是依赖：npx 安装的包必须自包含（不能指望用户机器上有
 * D:/望风起/desktop）。但仍然只有**一份实现** —— 源头始终是
 * desktop/cli_render.cjs，这里只是构建期拷贝，并用 --check 保证不漂移。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SRC = path.resolve(__dirname, '../../desktop/cli_render.cjs');
const DST = path.resolve(__dirname, '../vendor/cli_render.cjs');
const check = process.argv.includes('--check');

if (!fs.existsSync(SRC)) {
  console.error('找不到源文件：' + SRC);
  process.exit(2);
}

const content = fs.readFileSync(SRC);
const stamp = '// 由 cli/scripts/sync-render.js 从 desktop/cli_render.cjs 生成，请勿手改' + String.fromCharCode(10);
const body = stamp + content.toString('utf8');

if (check) {
  if (!fs.existsSync(DST)) {
    console.error('vendor/cli_render.cjs 缺失，请运行 npm run sync:render');
    process.exit(1);
  }
  const a = crypto.createHash('sha256').update(body).digest('hex');
  const b = crypto.createHash('sha256').update(fs.readFileSync(DST, 'utf8')).digest('hex');
  if (a !== b) {
    console.error('vendor/cli_render.cjs 与桌面端不一致，请运行 npm run sync:render');
    process.exit(1);
  }
  console.log('渲染器一致 ✓');
  process.exit(0);
}

fs.mkdirSync(path.dirname(DST), { recursive: true });
fs.writeFileSync(DST, body, 'utf8');
console.log('已同步渲染器 → vendor/cli_render.cjs');
