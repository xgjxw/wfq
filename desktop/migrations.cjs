/**
 * 数据迁移与历史回灌（docs/32 §3.4）
 *
 * 原则：
 *   1. **旧文件不改写**。searches/*.json 保持原样，读的时候用 snapshot_schema 归一化。
 *   2. 迁移前先把整个 DATA 目录备份到 _backup/<时间戳>/（跳过 logs/ 与 _backup/），
 *      所以回滚只要装回旧版本。
 *   3. 回灌必须**幂等**：删掉 schema.json 再启动会重新跑一遍，但不产生重复采样点。
 *   4. 迁移失败不阻塞启动，错误交给健康提示条（调用方 catch 后上报）。
 */
'use strict';

const fs = require('fs');
const path = require('path');
const PATHS = require('./paths.cjs');
const logger = require('./logger.cjs');
const schema = require('./snapshot_schema.cjs');
const history = require('./price_history.cjs');

const TARGET_VERSION = 2;
const SKIP_DIRS = new Set(['logs', '_backup']);

function schemaFile(dataDir) {
  return path.join(dataDir || PATHS.DATA, 'schema.json');
}

function readSchema(dataDir) {
  try {
    return JSON.parse(fs.readFileSync(schemaFile(dataDir), 'utf8'));
  } catch (e) {
    return null;
  }
}

/** 当前数据版本：没有 schema.json 但有旧数据 → 视为 1；全新目录 → 视为当前版本 */
function currentVersion(dataDir) {
  const dir = dataDir || PATHS.DATA;
  const file = readSchema(dir);
  if (file && Number(file.version)) return Number(file.version);
  const hasOld = fs.existsSync(path.join(dir, 'searches')) || fs.existsSync(path.join(dir, 'matches.json'));
  return hasOld ? 1 : TARGET_VERSION;
}

function needsMigration(dataDir) {
  return currentVersion(dataDir) < TARGET_VERSION;
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function copyTree(from, to, stats = { files: 0, bytes: 0 }) {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    if (entry.isDirectory()) {
      copyTree(src, dst, stats);
    } else if (entry.isFile()) {
      fs.copyFileSync(src, dst);
      stats.files += 1;
      try { stats.bytes += fs.statSync(src).size; } catch (e) { /* ignore */ }
    }
  }
  return stats;
}

/** 备份 DATA 目录，返回备份路径与体量 */
function backupData(dataDir) {
  const dir = dataDir || PATHS.DATA;
  const dest = path.join(dir, '_backup', stamp());
  const stats = copyTree(dir, dest);
  return { dest, ...stats };
}

/**
 * 回灌：把 searches/ 里所有快照的每个商品写成价格历史采样点。
 * index.json 只保留 200 条，但快照文件本身不会被删，所以扫整个目录。
 */
function backfillPriceHistory(opts = {}) {
  const dataDir = opts.dataDir || PATHS.DATA;
  const searchDir = path.join(dataDir, 'searches');
  const seen = new Set();
  let snapshots = 0;
  let points = 0;
  let duplicates = 0;
  let skippedFiles = 0;

  let files = [];
  try {
    files = fs.readdirSync(searchDir).filter((f) => f.endsWith('.json') && f !== 'index.json');
  } catch (e) {
    return { snapshots: 0, points: 0, duplicates: 0, skippedFiles: 0, error: 'searches 目录不存在' };
  }

  for (const f of files) {
    let payload;
    try {
      payload = JSON.parse(fs.readFileSync(path.join(searchDir, f), 'utf8'));
    } catch (e) {
      skippedFiles += 1;
      continue;
    }
    const snap = schema.normalizeSnapshot(payload);
    const observedAt = snap.observedAt || null;
    if (!observedAt) {
      skippedFiles += 1;
      continue;
    }
    const snapshotId = snap.id || f.replace(/\.json$/, '');
    snapshots += 1;

    for (const row of snap.results || []) {
      for (const item of row.items || []) {
        if (!item || !item.itemId) continue;
        const res = history.appendPoint(
          {
            platform: row.platform || item.platform,
            itemId: item.itemId,
            observedAt,
            source: snap.source || 'search',
            snapshotId,
            inResults: true,
            priceBasis: item.priceBasis,
            comparablePrice: item.comparablePrice,
            finalPrice: item.finalPrice,
            listPrice: item.listPrice,
            conditions: item.conditions,
            priceRaw: item.priceRaw || item.listPriceRaw || null,
            url: item.url || null,
            title: item.title || null,
          },
          { dataDir, seen }
        );
        if (res.written) points += 1;
        else duplicates += 1;
      }
    }
  }

  return { snapshots, points, duplicates, skippedFiles };
}

/**
 * 执行迁移。失败不抛出（返回 error 字段），由调用方决定怎么提示。
 * @param {{dataDir?:string, dryRun?:boolean}} opts
 */
function migrate(opts = {}) {
  const dataDir = opts.dataDir || PATHS.DATA;
  const from = currentVersion(dataDir);
  if (from >= TARGET_VERSION) {
    return { migrated: false, from, to: from, reason: 'already-current' };
  }

  const plan = { from, to: TARGET_VERSION, dataDir };
  if (opts.dryRun) return { migrated: false, plan };

  let backup = null;
  try {
    backup = backupData(dataDir);
    logger.info('app', 'migrate-backup', `迁移前已备份数据：${backup.dest}（${backup.files} 个文件）`);
  } catch (err) {
    logger.error('app', 'migrate-backup-fail', `备份失败，迁移中止：${err.message}`);
    return { migrated: false, from, to: from, error: 'backup-failed: ' + err.message };
  }

  try {
    const backfill = backfillPriceHistory({ dataDir });
    const next = {
      version: TARGET_VERSION,
      migratedAt: new Date().toISOString(),
      from,
      backup: backup.dest,
      stats: { ...backfill, backupFiles: backup.files },
    };
    const file = schemaFile(dataDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(next, null, 2), 'utf8');
    logger.info('app', 'migrate-done', `数据迁移完成：v${from} → v${TARGET_VERSION}，回灌 ${backfill.points} 个采样点`);
    return { migrated: true, from, to: TARGET_VERSION, backup, ...backfill };
  } catch (err) {
    logger.error('app', 'migrate-fail', `迁移失败（旧数据仍可用）：${err.message}`);
    return { migrated: false, from, to: from, backup, error: err.message };
  }
}

module.exports = {
  TARGET_VERSION,
  schemaFile,
  readSchema,
  currentVersion,
  needsMigration,
  backupData,
  backfillPriceHistory,
  migrate,
};
