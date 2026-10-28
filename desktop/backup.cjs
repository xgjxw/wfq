/**
 * 数据备份 / 恢复（docs/32 §4 迭代 6 第 4 条）
 *
 * 「整个 PATHS.DATA 打包导出和导入，导入前自动备份当前数据」
 *
 * 为什么自己写 zip 而不是装依赖：只需要 STORE（不压缩）这一种格式，
 * 100 行足够，还能保证打包出来的东西十年后仍然打得开（无第三方库版本漂移）。
 * 只支持我们自己的 STORE 模式 zip；别的压缩包请用系统工具解开。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');

const SKIP_DIRS = new Set(['logs', '_backup']);

// ───────────────────────── CRC32 ─────────────────────────

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0 ^ -1;
  for (let i = 0; i < buf.length; i += 1) c = (c >>> 8) ^ CRC_TABLE[(c ^ buf[i]) & 0xff];
  return (c ^ -1) >>> 0;
}

// ───────────────────────── 收集文件 ─────────────────────────

function collectFiles(root, rel = '', out = []) {
  const dir = path.join(root, rel);
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (e) {
    return out;
  }
  for (const entry of entries) {
    const childRel = rel ? path.join(rel, entry.name) : entry.name;
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectFiles(root, childRel, out);
    } else if (entry.isFile()) {
      const full = path.join(root, childRel);
      try {
        const stat = fs.statSync(full);
        out.push({ rel: childRel.split(path.sep).join('/'), full, size: stat.size, mtime: stat.mtime });
      } catch (e) {
        /* 跳过读不到的文件 */
      }
    }
  }
  return out;
}

// ───────────────────────── 写 zip（STORE） ─────────────────────────

function dosDateTime(d) {
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { date, time };
}

/**
 * 把目录打成 zip（不压缩）
 * @param {string} dataDir
 * @param {string} targetFile
 */
function exportZip(dataDir, targetFile) {
  const dir = dataDir || PATHS.DATA;
  const files = collectFiles(dir);
  const chunks = [];
  const central = [];
  let offset = 0;

  for (const f of files) {
    const data = fs.readFileSync(f.full);
    const name = Buffer.from(f.rel, 'utf8');
    const crc = crc32(data);
    const { date, time } = dosDateTime(f.mtime || new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); // 签名
    local.writeUInt16LE(20, 4); // 需要版本
    local.writeUInt16LE(0x0800, 6); // 标志：UTF-8 文件名
    local.writeUInt16LE(0, 8); // 压缩方式：STORE
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    chunks.push(local, name, data);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(time, 12);
    cd.writeUInt16LE(date, 14);
    cd.writeUInt32LE(crc, 16);
    cd.writeUInt32LE(data.length, 20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(name.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);
    central.push(cd, name);

    offset += local.length + name.length + data.length;
  }

  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  fs.writeFileSync(targetFile, Buffer.concat([...chunks, centralBuf, eocd]));

  return {
    file: targetFile,
    files: files.length,
    bytes: files.reduce((n, f) => n + f.size, 0),
  };
}

// ───────────────────────── 读 zip（只支持 STORE） ─────────────────────────

function readZip(file) {
  const buf = fs.readFileSync(file);
  // 找 EOCD（末尾 22 字节，可能带注释）
  let eocd = -1;
  for (let i = buf.length - 22; i >= 0 && i > buf.length - 65558; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error('不是有效的 zip（缺少目录结尾）');

  const count = buf.readUInt16LE(eocd + 10);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const out = [];
  let p = cdOffset;

  for (let i = 0; i < count; i += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('zip 目录结构损坏');
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localOffset = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');

    if (method !== 0) throw new Error(`压缩包里的 ${name} 是压缩过的，本工具只支持未压缩的备份包`);

    const lp = localOffset;
    if (buf.readUInt32LE(lp) !== 0x04034b50) throw new Error('zip 本地头损坏：' + name);
    const lNameLen = buf.readUInt16LE(lp + 26);
    const lExtraLen = buf.readUInt16LE(lp + 28);
    const dataStart = lp + 30 + lNameLen + lExtraLen;
    const data = buf.slice(dataStart, dataStart + compSize);
    if (crc32(data) !== crc) throw new Error('校验失败（文件损坏）：' + name);

    out.push({ name, data });
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/**
 * 从备份包恢复。**导入前先自动备份当前数据**（计划硬要求）。
 * @returns {{restored:number, safetyBackup:string|null, skipped:string[]}}
 */
function importZip(zipFile, dataDir, opts = {}) {
  const dir = dataDir || PATHS.DATA;
  const entries = readZip(zipFile);
  if (!entries.length) throw new Error('备份包是空的');

  let safetyBackup = null;
  if (opts.safetyBackup !== false && fs.existsSync(dir)) {
    const dest = path.join(dir, '_backup', 'pre-restore-' + stamp());
    for (const f of collectFiles(dir)) {
      const target = path.join(dest, f.rel);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(f.full, target);
    }
    safetyBackup = dest;
  }

  let restored = 0;
  const skipped = [];
  for (const entry of entries) {
    // 防目录穿越
    const rel = entry.name.replace(/\\/g, '/');
    if (rel.startsWith('/') || rel.includes('..')) {
      skipped.push(entry.name);
      continue;
    }
    if (SKIP_DIRS.has(rel.split('/')[0])) {
      skipped.push(entry.name);
      continue;
    }
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, entry.data);
    restored += 1;
  }

  return { restored, safetyBackup, skipped };
}

module.exports = { exportZip, importZip, readZip, collectFiles, crc32, SKIP_DIRS };
