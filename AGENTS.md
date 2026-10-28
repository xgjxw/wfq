# 望风起 · 仓库规则（AI 必读）

本项目的实际可执行版本有**两种形态**，改完代码后必须分别对待，不要搞混：

| 形态 | 前端来自 | 主进程/核心层来自 |
|---|---|---|
| 开发态（`npm start`） | `D:/望风起/frontend/dist`（`npm run build` 产出） | `D:/望风起/desktop/*.cjs`（改了重启即生效） |
| 安装包安装的用户 | `<安装目录>/resources/frontend/dist` | `<安装目录>/resources/app.asar`（只读） |

## 硬规则：改完前端，必须自己跑一次热替换

改过 `D:/望风起/frontend/src/**`、`frontend/public/**`、样式或 `index.html` 之后，
**不要只停在 `npm run build`**，直接执行（从仓库根目录，退出码 0 才算成功）：

```
tools/update_installed_frontend.bat
```

它会：定位安装目录 → `npm run build` → 校验产物 → 备份旧 `dist` → 镜像覆盖 → 自检。
覆盖的是用户实际在用的「安装包版本」（脚本自动定位，不写死路径）。

执行完后必须告诉用户：**切回客户端窗口按 Ctrl+R**，否则他看到的是旧页面，
会误以为改动没生效。

- 源码没变、只想重推：加 `-SkipBuild`（dist 比源码旧会直接失败，防止装旧包）
- 只想看会做什么：加 `-DryRun`
- 想要全自动刷新：加 `-Restart`（会中断正在跑的拉取，先跟用户确认）

退出码不是 0 时把输出贴给用户，别自己猜：`10` 找不到安装目录 / `11` 构建失败 /
`12` 复制失败 / `13` 自检失败 / `14` dist 过期 / `15` 环境不对。

## 改完前端后，想让「已安装的其他人」也拿到

本地热替换（`tools/update_installed_frontend.bat`）只改本机安装目录。要让别人自己的客户端自动更新，
走前端热更新通道（见 `docs/31-自动更新.md`）：

```
tools/publish_frontend.ps1 -Notes "这次改了什么"
```

产出 `releases/manifest.json` + `frontend-<时间戳>.zip`，放到客户端 `data/update.json` 里 `source` 指向的地址即可
（HTTP(S) / 局域网共享目录都行）。客户端启动 5 秒后静默检查，顶部栏也有「检查更新」按钮；
CLI 是 `wfq update` / `wfq update --apply`。

发布前先跑 `cd desktop && node updater.test.cjs`（更新链路 13 项单测）。

## 改了 `desktop/*.cjs` 或 `cli/` 怎么办

这两个在 `app.asar` 或仓库里，热替换管不了：

- `cli/`（npx CLI）只依赖 `desktop/cli_render.cjs`，改了先跑 `cli/npm run sync:render`
- `desktop/*.cjs` 必须重打包重装，一条命令搞定（版本号升一位，否则控制面板里还是旧版本）：

```
tools/build_installer.ps1 -Version 0.1.2 -Restart
```

  它会：构建前端 → 改版本号 → 找签名证书 → 打 NSIS 包 → 校验签名 → 结束旧客户端 →
  静默覆盖安装 → 校验版本与前端 bundle → 重启客户端。加 `-NoInstall` 只打包不安装，
  加 `-DryRun` 只看计划。

  签名不用 pfx 密码：脚本会临时把 `win.signtoolOptions.certificateSubjectName = CN=望风起`
  写进 `desktop/package.json`（用本机证书库的私钥），构建完立刻还原，所以仓库里不留这个字段。
  本机证书库没有该私钥、也没有 `CSC_LINK` 时会以退出码 16 失败 —— **不要**为了跑通关掉
  `forceCodeSigning`。

**不要**直接往 `app.asar` 里写文件、也不要让运行时状态写进程序目录 —— 安装包形态下程序目录只读，
所有可变数据必须走 `desktop/paths.cjs` 的 `PATHS.DATA`（`%APPDATA%/wangfengqi-desktop/data`）。

## 每个迭代收尾必须落地本地 Git（硬规则）

每次迭代验收通过、客户端装好之后，**必须**提交并打标签，一条命令：

```
tools/git_save_iteration.ps1 -Iteration 1 -Version 0.2.0 -Notes "数据底座：价格三口径 + 关注清单 + 价格历史"
```

- 版本号要**先**在 `desktop/package.json` 升好；脚本会校验，不一致直接退出（23）。
- 脚本会拒绝：有未解决的冲突（21）、工作区没有改动（22）、标签 `v<版本>` 已存在（24）。
- 加 `-DryRun` 只预览不提交。
- 迭代中途可以随手 `git commit`；但**每个迭代结束必须有且只有一个带 `v<版本>` 标签的提交**，
  这样才能一句话回滚到上一版可用状态。
- 提交信息固定前缀 `feat(iter<N>): ...`，正文由脚本自动带上版本、迭代号、分支、改动文件清单。

## 其它

- 用户数据（历史搜索、人工确认库、货源标记、日志）在 `%APPDATA%/wangfengqi-desktop/data`，
  前端热替换和重装都不会碰它，回滚前端也不要动它。**日志必须写这里**（`PATHS.LOG_DIR`），
  不要写程序目录 —— 安装到 `C:\Program Files` 时那是只读的。
- 新增运行期依赖一定要写进 `desktop/package.json` 的 `dependencies`
  （只 `npm install` 不写声明 = 开发态能跑、打包后 `Cannot find module`；
  `build_installer.ps1` 会校验这一点）。
- 安装包构建开了 `forceCodeSigning: true`：缺 `CSC_LINK` / `CSC_KEY_PASSWORD` 会直接构建失败，
  这是故意的，不要为了跑通而关掉。
- 改完后端/前端行为，跑相关测试：`cd frontend && npm test`（`npm run build` 里的 `tsc -b` 也会卡类型）。
