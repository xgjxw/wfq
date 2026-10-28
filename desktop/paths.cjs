/**
 * 共享路径解析
 *
 * 教训一：`process.env.APPDATA + '\\wangfengqi-desktop'` 里的 `\w` 会被当成普通 `w`，
 * 路径变成 `...Roamingwangfengqi-desktop`（少一个反斜杠），于是所有实测都读到了错目录，
 * 把「已登录」误报成「未登录」。一律用 path.join。
 *
 * 教训二：`electron cli.cjs` 与 `electron .`（main.cjs）默认推导出的 userData
 * 不一定相同，导致 CLI 和界面看到两套 Cookie。所以两个入口都显式设置同一个路径。
 *
 * 教训三（打包相关）：运行时状态绝不能写在程序目录。
 * 装成安装包后代码在 app.asar 里，是**只读**的 —— 往那里写 matches.json / 日志
 * 会直接失败。所以 DATA 固定放在 USER_DATA 下，开发态与打包态一致，
 * 不再有「开发时数据在 D:/望风起/data、安装后不知道在哪」的分裂。
 */
'use strict';

const path = require('path');
const os = require('os');
const fs = require('fs');

/** 应用根目录（开发态是 D:/望风起；打包后是 asar 内部，只读） */
const ROOT = path.resolve(__dirname, '..');

/** 项目内输出目录（仅开发态使用） */
const OUTPUT_DIR = path.join(ROOT, 'output');

/** 桌面客户端数据目录（与 Electron 默认推导值保持一致，可由环境变量覆盖） */
const USER_DATA =
  process.env.WFQ_USER_DATA ||
  path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'wangfengqi-desktop');

/**
 * 运行时状态根目录。
 *
 * 所有可变文件都落这里：search 历史、人工确认库、货源标记、配额、缓存、日志、
 * 以及 local_api.json（CLI 靠它找到正在运行的客户端）。
 * 开发态与打包态一致 —— 这样 CLI、界面、Python 三方永远看同一份。
 */
const DATA = process.env.WFQ_DATA_DIR || path.join(USER_DATA, 'data');

/** 日志目录 */
const LOG_DIR = path.join(DATA, 'logs');

/**
 * 老版本把状态写在程序目录的 data/ 下。首次运行时搬过来，只搬一次。
 *
 * @returns {{migrated:boolean, from?:string, to?:string, copied?:number}}
 */
function migrateLegacyData() {
  const legacy = path.join(ROOT, 'data');
  if (path.resolve(legacy) === path.resolve(DATA)) return { migrated: false };
  try {
    if (!fs.existsSync(legacy)) return { migrated: false };
    // 新位置已经有数据就不动，避免覆盖用户后来的操作
    if (fs.existsSync(path.join(DATA, 'matches.json')) || fs.existsSync(path.join(DATA, 'searches'))) {
      return { migrated: false };
    }
    fs.mkdirSync(DATA, { recursive: true });
    let copied = 0;
    const walk = (from, to) => {
      for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
        const src = path.join(from, entry.name);
        const dst = path.join(to, entry.name);
        // 迁移时跳过临时/诊断产物
        if (/^_(?:cand|rep|screen|trace|kb|ui|o|e)/.test(entry.name)) continue;
        if (/^(probe-limit-.*\.json|candidates-cache\.json)$/.test(entry.name)) continue;
        if (entry.isDirectory()) {
          fs.mkdirSync(dst, { recursive: true });
          walk(src, dst);
        } else if (!fs.existsSync(dst)) {
          fs.copyFileSync(src, dst);
          copied += 1;
        }
      }
    };
    walk(legacy, DATA);
    return { migrated: copied > 0, from: legacy, to: DATA, copied };
  } catch {
    // 迁移失败不阻断启动，继续用新目录（大不了历史为空）
    return { migrated: false };
  }
}

module.exports = { ROOT, OUTPUT_DIR, USER_DATA, DATA, LOG_DIR, migrateLegacyData };
