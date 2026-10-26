# 界面与 CLI 共用同一核心

> 目的：消除「Electron 一套抓取、Python 一套抓取」的双份实现。
> 规则：**界面能做的，CLI 必须能做；CLI 能做的，可以后补到界面。**

---

## 1. 分层

```
                    ┌──────────────────────────┐
   桌面界面 (React)  │  IPC: main.cjs           │ ─┐
                    └──────────────────────────┘  │
                    ┌──────────────────────────┐  ├─→ desktop/core.cjs  ← 唯一实现
   Node CLI         │  desktop/cli.cjs         │ ─┤     （会话 / 指纹 / 行为 /
                    └──────────────────────────┘  │      页面守卫 / 提取器 / 日志）
                    ┌──────────────────────────┐  │
   Python CLI       │  wangfengqi/nodebridge   │ ─┘
                    └──────────────────────────┘
```

- **core.cjs 是唯一实现处**：任何人想加能力，先 `core.cjs`，再分别包一层入口。
- `main.cjs` 的 IPC 只做「参数搬运 + 事件广播」。
- `cli.cjs` 只做「参数解析 + 输出格式化」。
- `wangfengqi/nodebridge.py` 只做「协议转换」，不碰抓取逻辑。

---

## 2. 为什么 Python 侧还要经过 RPC

桌面客户端运行时持有 Chromium 的 Cookie 库（LevelDB 独占锁）。
CLI 另起一个 Electron 进程去读，会拿到空快照 —— 这曾经导致把「已登录」误报成「未登录」。

所以：

| 场景 | 走法 |
|---|---|
| 客户端在运行 | `data/local_api.json` 里的本机 RPC（`127.0.0.1:<port>` + token），**同一份会话** |
| 客户端没开 | 起一个 `electron cli.cjs … --json` 子进程，自己建会话 |

两条路都返回纯 JSON，Python 侧统一转换。

---

## 3. 命令对照表

| 能力 | 工作台（界面） | Node CLI | Python CLI |
|---|---|---|---|
| 平台清单 | 平台工作台卡片 | `cli.cjs platforms` | `python -m wangfengqi platform list` |
| 登录态 | 卡片徽标（已登录 / 待登录 / 免登录 + Cookie 数） | `cli.cjs login-state` | `python -m wangfengqi platform login` |
| 指纹自检 | 【自检】按钮 | `cli.cjs audit [--platform x]` | `platform audit [--platform x] [--verbose]` |
| 多平台并发拉取 | 勾选平台 →【开始拉取】 | `cli.cjs fetch --keyword … --platforms …` | `platform fetch --keyword … --platforms … [--limit N] [--json]` |
| 打开内置视窗（登录/过验证） | 【打开内置视窗】 | `cli.cjs open --platform x` | `platform open --platform x` |
| 去验证（导航到验证页） | 结果行【去验证】 | — | — |
| 尝试拖滑块 | 结果行【尝试拖滑块】 | — | — |
| 拉取状态（冷却剩余） | — | `cli.cjs state --platform x` | `platform state --platform x` |
| 搜索历史 / 回看 / 重搜 | 最近搜索面板 | `cli.cjs history` / `show --id` | `platform history` / `platform show --id [--refetch]` |
| 只看历史新低 | 【只看历史新低】 | `cli.cjs lowest` | `platform lowest` |
| 分享文案 | 【复制】按钮 | `--format share --copy` | `platform fetch --format share` |
| 运行日志 | 运行日志页（筛选/搜索/导出） | `cli.cjs logs [--level] [--platform]` | — |

> 现在三方能力基本对齐。仍只在界面有的只有「拖滑块」（终端没有鼠标事件的概念）。

---

## 4. 平台抓取只有一份实现

已删除 Python 侧的重复实现：

- ~~`wangfengqi/providers/gwdang.py`~~（购物党）
- ~~`wangfengqi/providers/manmanbuy.py`~~（慢慢买）
- ~~`tests/test_gwdang.py`~~（随模块删除）

现在 `wangfengqi/providers/__init__.py` 的 `search()` 只是**路由器**：

```python
NODE_ENGINE_PLATFORMS = ("1688", "gwdang", "manmanbuy")

if uses_node_engine(site):        # 默认：交给桌面核心
    return nodebridge.search(site, keyword, limit)
...
```

- `WFQ_ENGINE=legacy` 可临时切回旧 OpenCLI 链路（调试与老测试用）。
- 新增平台 = 只在 `desktop/extractors/` 写一个提取器 + 在 `session_manager.cjs`
  登记平台与登录凭证；Python 侧不需要动。

---

## 5. 价格清洗必须在 Node 侧做一次

1688 的价格节点常被拆成多行：

```
¥
10
.8
运费3元
```

之前 Python 的 `parse_price` 只能取到 `10`。现在提取器里统一压平空白：

```js
const price_text = priceEl.innerText.replace(/\s+/g, '');
```

**坑**：提取器脚本是模板字符串，写 `\s` 会被吃掉变成 `s`（正则变成 `/s+/g`），
必须写 `\s`，否则注入后完全无效且不报错。

---

## 6. 入口

```powershell
# 桌面客户端
D:/望风起/start_desktop.bat

# Node CLI（同一核心）
D:/望风起/start_cli.bat platforms
D:/望风起/start_cli.bat fetch --keyword 饮水机抽水器 --platforms 1688,gwdang

# Python CLI（经 RPC 或子进程复用同一核心）
python -m wangfengqi platform login
python -m wangfengqi platform fetch --keyword 饮水机抽水器 --platforms 1688,gwdang --limit 10
```

`desktop/package.json` 里也注册了快捷命令：`npm run cli -- <args>`。
