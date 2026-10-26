/**
 * 共享路径解析
 *
 * 教训：`process.env.APPDATA + '\\wangfengqi-desktop'` 里的 `\w` 会被当成普通 `w`，
 * 路径变成 `...Roamingwangfengqi-desktop`（少一个反斜杠），于是所有实测都读到了错目录，
 * 把「已登录」误报成「未登录」。一律用 path.join。
 *
 * 另一个坑：`electron cli.cjs` 与 `electron .`（main.cjs）默认推导出的 userData
 * 不一定相同，导致 CLI 和界面看到两套 Cookie。所以两个入口都显式设置同一个路径。
 */
'use strict';

const path = require('path');
const os = require('os');

/** 应用根目录（D:/望风起） */
const ROOT = path.resolve(__dirname, '..');

/** 项目内输出目录 */
const OUTPUT_DIR = path.join(ROOT, 'output');

/** 桌面客户端数据目录（与 Electron 默认推导值保持一致，可由环境变量覆盖） */
const USER_DATA =
  process.env.WFQ_USER_DATA ||
  path.join(process.env.APPDATA || path.join(os.homedir(), '.config'), 'wangfengqi-desktop');

/** 日志目录 */
const LOG_DIR = path.join(ROOT, 'data', 'logs');

module.exports = { ROOT, OUTPUT_DIR, USER_DATA, LOG_DIR };
