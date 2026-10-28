#!/usr/bin/env node
/**
 * 生成安装产物的 SHA256 清单，方便分发后校验。
 * 输出到 dist-installer/SHA256SUMS.txt。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const dir = path.resolve(__dirname, '../../dist-installer');
if (!fs.existsSync(dir)) {
  console.error('找不到产物目录：' + dir + '（先跑 npx electron-builder --win nsis）');
  process.exit(2);
}

const files = fs.readdirSync(dir).filter((f) => /\.(exe|msi|zip|7z)$/i.test(f));
if (!files.length) {
  console.error('产物目录里没有安装包：' + dir);
  process.exit(2);
}

const lines = [];
for (const name of files.sort()) {
  const full = path.join(dir, name);
  const hash = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex').toUpperCase();
  const size = (fs.statSync(full).size / 1024 / 1024).toFixed(1);
  lines.push(`${hash}  ${name}  (${size} MB)`);
  console.log(`${hash}  ${name}  (${size} MB)`);
}

const out = path.join(dir, 'SHA256SUMS.txt');
fs.writeFileSync(out, lines.join('\n') + '\n', 'utf8');
console.log('\n已写入 ' + out);
