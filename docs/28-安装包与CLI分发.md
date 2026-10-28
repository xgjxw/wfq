# 安装包与 CLI 分发

> 目标：桌面端双击安装就能用；CLI 可以 `npx` 直接跑。

---

## 1. 一个前提：运行时状态不能写在程序目录

打包后代码在 `app.asar` 里，**只读**。之前有 11 处往 `<项目>/data/` 写文件
（搜索历史、人工确认库、货源标记、配额、各类缓存、日志），装成安装包会全部失败。

现在统一到 `PATHS.DATA`：

| 环境 | 位置 |
|---|---|
| 开发态 / 打包态 | `%APPDATA%/wangfengqi-desktop/data` |
| 覆盖 | 环境变量 `WFQ_DATA_DIR` |

**开发态与打包态一致** —— 这样 CLI、界面、Python 三方永远看同一份，
不会再出现「开发时数据在 D:/望风起/data、安装后不知道在哪」。

老版本的数据在首次启动时自动搬迁（`paths.migrateLegacyData()`，只搬一次，
新位置已有数据就不动）。

---

## 2. 桌面安装包

```powershell
cd D:/望风起/frontend && npm run build          # 先构建前端
cd D:/望风起/desktop

# 国内网络必须走镜像，否则会卡在下载 electron / nsis 工具
$env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"
$env:ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/"
npx electron-builder --win nsis
```

产物：`D:/望风起/dist-installer/望风起-<版本>-安装包.exe`（约 84 MB，未压缩 270 MB）。

配置要点（`desktop/package.json` 的 `build` 字段）：

| 项 | 值 | 为什么 |
|---|---|---|
| `extraResources` | `../frontend/dist` → `resources/frontend/dist` | 前端在 asar 外面，避免每次改前端都重打包 |
| `nsis.perMachine` | `false` | 按用户安装，不需要管理员权限 |
| `nsis.oneClick` | `false` | 允许选安装目录 |
| `nsis.deleteAppDataOnUninstall` | `false` | 卸载不删用户数据（历史搜索、人工确认库） |

主进程的 `resolveDistPath()` 会依次尝试：开发态相对路径 → `process.resourcesPath/frontend/dist`
→ asar 内路径，所以两种形态都能跑。

---

## 2.1 更新「已安装」的客户端（重要）

安装后代码分两半：`resources/app.asar`（主进程/核心层，只读）和
`resources/frontend/dist`（前端，asar 外面，随时可换）。所以升级分两条路：

| 改了什么 | 怎么更新 |
|---|---|
| 只改前端（`frontend/src`、`public`、样式） | 跑 `tools/update_installed_frontend.bat`，然后在客户端窗口 **Ctrl+R**。不用重打包、不用重装 |
| 改了 `desktop/*.cjs`（主进程、核心层、提取器）或 `cli/` | 必须重打包重装，见下方流程 |

### 前端热替换（日常 99% 的情况）

```powershell
# 定位安装目录 → 构建 → 校验 → 备份 → 镜像覆盖 → 自检
D:/望风起/tools/update_installed_frontend.bat

# 其它开关：-SkipBuild 源码没变只重推；-DryRun 只看计划不动文件；-Restart 覆盖后自动重启
D:/望风起/tools/update_installed_frontend.bat -SkipBuild
```

它把下面这些坑都处理掉了：

- **安装目录不写死**：依次查 `WFQ_INSTALL_DIR` 环境变量 → 注册表卸载项（`DisplayName` 含望风起）
  → `%LOCALAPPDATA%/Programs/望风起` → `D:/tools/wangfengqi-desktop`；用
  `resources/app.asar` + `resources/frontend/dist` 两者同时存在作为判定依据。
- **不把过期产物装上去**：`-SkipBuild` 时会比对 `dist` 与 `src/public` 的 mtime，dist 旧则直接失败（退出码 14）。
- **可回滚**：覆盖前备份为 `dist.bak-<时间戳>`，默认留最近 3 份，失败时会给出一行回滚命令。
- **自检**：比对 `index.html` 里的 bundle 哈希和文件大小，不匹配就报错（退出码 13），不会出现「提示成功但其实是旧版」。
- **不碰用户数据**：`%APPDATA%/wangfengqi-desktop/data` 完全不参与。
- **客户端在跑也能换**：文件在 asar 外面，只是旧页面不会自动重载，需 Ctrl+R（或 `-Restart`）。

退出码：`0` 成功 / `10` 找不到安装目录 / `11` 构建失败 / `12` 复制失败 /
`13` 自检失败 / `14` dist 过期 / `15` 环境不对。

### 重打包重装（改了主进程）

一条命令（`tools/build_installer.ps1`）：

```powershell
D:/望风起/tools/build_installer.ps1 -Version 0.1.2 -Restart
```

它串起了下面这些步骤，任何一步失败都以非零退出码中止：

1. `npm run build` 构建前端（`-SkipFrontend` 可跳过）
2. 改 `desktop/package.json` + `package-lock.json` 的版本号（不升版本 → 控制面板里还是旧号）
3. 找签名证书：本机证书库 `CN=望风起`（带私钥）优先，否则用 `CSC_LINK` / `CSC_KEY_PASSWORD`
4. `electron-builder --win nsis`（自动带国内镜像），产物 `dist-installer/望风起-<版本>-安装包.exe`
5. `Get-AuthenticodeSignature` 校验签名，非 `Valid` 会告警（自签证书的能力边界见 docs/29）
6. **结束正在运行的客户端**（文件占用会导致覆盖安装失败）
7. `安装包 /S /D=<原安装目录>` 静默覆盖安装
8. 校验控制面板版本号 + `resources/frontend/dist` 的 bundle 与刚构建的一致

只打包不装：加 `-NoInstall`；只想看计划：加 `-DryRun`。

> 已有的 `dist.bak-*` 手工备份会在覆盖安装时被清掉（NSIS 只管自己装的那部分），
> 需要留证据就在安装前自己拷出去。

覆盖安装会用安装包里的 `frontend/dist` 重置前端，所以不需要再手动拷一次；
用户数据在 `%APPDATA%/wangfengqi-desktop/data`，`deleteAppDataOnUninstall: false` 保证不丢。

---

## 3. CLI 分发（`npx`）

### 设计取舍：**不打包 Electron**

抓取必须跑在带真 Chromium + 登录态的桌面客户端里。所以 CLI 不重复实现抓取，
只做远程控制台 —— 包是纯 Node，几十 KB，而不是拖 100 MB+ 的 Electron 下来。

**代价**：必须先启动桌面客户端。没启动时给出明确提示，不是模糊报错。

### 结构

```
D:/望风起/cli/
├── wfq.js                    入口（bin: wfq / wangfengqi）
├── package.json
├── vendor/cli_render.cjs     构建期从 desktop/cli_render.cjs 同步
└── scripts/sync-render.js    同步 + --check 防漂移
```

渲染只有**一份实现**（`desktop/cli_render.cjs`），CLI 包只是构建期拷贝：
npx 安装的包必须自包含，不能指望用户机器上有 `D:/望风起/desktop`。

```powershell
cd D:/望风起/cli
npm run sync:render     # 同步渲染器
npm run check:render    # CI 里检查是否漂移（不一致则非零退出）
```

### 本地试跑

```powershell
cd D:/望风起/cli
node wfq.js platforms
node wfq.js collect --keyword 保温杯 --platforms taobao --limit 8
node wfq.js mark --platform taobao --item-id 627237760891
node wfq.js confirm --source taobao:627237760891 --target taobao:982532987760
node wfq.js compare-confirmed
```

### 发布到 npm（以后）

```powershell
cd D:/望风起/cli
npm run check:render     # 先确认渲染器没漂移
npm publish              # prepack 会自动同步渲染器
```

之后用户侧：

```powershell
npx wangfengqi-cli platforms
npx wangfengqi-cli collect --keyword 保温杯 --platforms 1688,taobao
```

---

## 4. 已知限制

| 限制 | 说明 |
|---|---|
| 导出 md/xlsx 需要 Python + openpyxl | `export_compare.py` 用 openpyxl 生成；缺 Python 时导出会明确报错，其它功能不受影响 |
| 安装包没有代码签名 | 首次运行 Windows SmartScreen 会提示「未知发布者」，需要用户点「更多信息 → 仍要运行」 |
| npx CLI 依赖客户端在跑 | 这是有意的：抓取不能在纯 Node 里做 |
| 图标只有 256px | electron-builder 能接受，但高 DPI 下略糊；重做时应出 512/1024 多尺寸 |

---

## 5. 相关文件

| 文件 | 职责 |
|---|---|
| `desktop/paths.cjs` | `ROOT` / `DATA` / `USER_DATA` / `LOG_DIR` + 老数据迁移 |
| `desktop/package.json` | electron-builder 配置（`build` 字段） |
| `desktop/main.cjs` | `resolveDistPath()` 兼容打包态与开发态 |
| `cli/wfq.js` | npx CLI 入口（纯 Node，走 RPC） |
| `cli/scripts/sync-render.js` | 渲染器同步与漂移检查 |
| `tools/update_installed_frontend.bat` | 已安装客户端的前端热替换（改前端后必跑） |
| `tools/update_installed_frontend.ps1` | 热替换的实际逻辑：定位目录 / 构建 / 备份 / 覆盖 / 自检 |
