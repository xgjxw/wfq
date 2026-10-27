'use strict';

/**
 * 比价结果导出（Markdown + Excel）
 *
 * 实现在 wangfengqi/export_compare.py —— Node 侧没有 xlsx 库，而 Python 侧
 * openpyxl 已经在用。格式只保留这一份，CLI 与界面都调它。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const PATHS = require('./paths.cjs');

const PYTHON_CANDIDATES = ['python', 'py', 'python3'];

function pythonBinary() {
  for (const bin of PYTHON_CANDIDATES) {
    const probe = spawnSync(bin, ['-c', 'import openpyxl'], { encoding: 'utf8' });
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

/**
 * @param {object} payload core.compareConfirmed 的输出
 * @param {{outDir?:string}} [opts]
 * @returns {{ok:boolean, markdown?:string, xlsx?:string, message?:string}}
 */
function exportCompare(payload, opts = {}) {
  if (!payload || !Array.isArray(payload.groups)) {
    return { ok: false, message: '没有比价结果可导出' };
  }

  const bin = pythonBinary();
  if (!bin) {
    return { ok: false, message: '找不到可用的 Python（需要 openpyxl）。请确认 python 已加入 PATH。' };
  }

  const tmp = path.join(os.tmpdir(), `wfq-compare-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    const args = ['-m', 'wangfengqi.export_compare', tmp];
    if (opts.outDir) args.push('--out-dir', opts.outDir);

    const res = spawnSync(bin, args, {
      cwd: PATHS.ROOT,
      encoding: 'utf8',
      timeout: 120000,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
    });

    if (res.error) return { ok: false, message: `导出失败：${res.error.message}` };
    if (res.status !== 0) {
      const detail = (res.stderr || res.stdout || '').trim().slice(0, 300);
      return { ok: false, message: `导出失败：${detail || `退出码 ${res.status}`}` };
    }
    const line = (res.stdout || '').trim().split('\n').pop() || '';
    const parsed = JSON.parse(line);
    return { ok: true, markdown: parsed.markdown, xlsx: parsed.xlsx };
  } catch (err) {
    return { ok: false, message: `导出失败：${err.message}` };
  } finally {
    try {
      fs.unlinkSync(tmp);
    } catch {
      /* ignore */
    }
  }
}

module.exports = { exportCompare, pythonBinary };
