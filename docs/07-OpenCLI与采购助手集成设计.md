# OpenCLI 与采购助手集成设计

## 1. 目标与当前状态

目标：从望风起发出一次搜索任务，通过本机已登录浏览器和采购助手执行，返回可追溯的候选商品 JSON，再算利润。

本次完成了静态证据核对和设计，尚未安装 OpenCLI、连接真实 Chrome、触发搜索或获取商品列表。可行路径存在，端到端成功尚待验证。

调查对象 OpenCLI： https://github.com/jackwener/OpenCLI 。若用户指的是其他同名工具，需要另行核对。

## 2. OpenCLI 已核实能力

直接阅读项目原始文档，而非只依赖搜索摘要：

- https://raw.githubusercontent.com/jackwener/opencli/main/docs/guide/browser-bridge.md
- https://raw.githubusercontent.com/jackwener/opencli/main/extension/README.md

官方说明 Browser Bridge 扩展连接本地守护进程，复用 Chrome 已登录会话；支持命名 session、绑定已有标签页、页面 JavaScript 执行及内容提取。Bridge 使用 debugger 等 Chrome API 进行浏览器控制。

这不意味着它能自动控制任意扩展侧栏、弹窗或内部 service worker；这些目标仍有浏览器隔离和权限限制。

Bridge 本身有广泛权限，其中 cookies 能力用于部分适配器。我们首版不使用 Cookie 导出适配器，不复制浏览器 profile，不打印认证信息。守护进程保持本地访问，运行完成解除本项目绑定，按需要执行官方停止命令。

## 3. 推荐架构

```mermaid
flowchart TD
    A[望风起 Python CLI：关键词或图片任务] --> B[OpenCLI 本地命令 / Browser Bridge]
    B --> C[已登录 Chrome 中明确绑定的 1688 标签页]
    C --> D{当前版本支持哪条控制路径？}
    D -->|A：外部消息可用| E[在允许的页面调用采购助手已有搜索入口]
    D -->|B：消息未验证或不适用| F[自动操作页面内的采购助手搜索控件]
    E --> G[采购助手及官方搜索服务执行]
    F --> G
    G --> H{搜索完成还是需要人工处理？}
    H -->|登录或验证码| I[暂停任务，人工处理后恢复]
    H -->|完成| J[在可访问结果页或 frame 提取可见商品字段]
    J --> K[校验 / 去重 / 来源 / 时间 / 缺失项]
    K --> L[JSON + SQLite 快照]
    L --> M[同款复核 / 利润计算 / 机会变化提醒]
```

A、B 两条都是程序集成路径，B 不是退回人工 CSV。若一个控件确需真实用户手势或一次授权，明确报出该暂停点，不假称完全无人值守。

## 4. 路线 A：网页到插件的已有消息入口

### 证据

- 采购助手 manifest 的 externally_connectable 声明匹配 1688 HTTPS 子域页面。
- 后台已注册 onMessageExternal。
- `research-by-text-search-history` 和 `research-by-image-search-history` 分别调用标题搜索和图搜处理函数。

### 调查顺序

1. 读取扩展安装标记，确认真实 ID 和版本，不读取登录凭据。
2. 明确绑定的页面 URL 和执行上下文；MAIN world 与 content script ISOLATED world 不混用。
3. 进一步分析两个处理函数及它们在原界面的调用方，确定 payload、前置条件和返回值。
4. 在本来允许通信的 1688 页面环境中做一次搜索验证，保留原有权限检查。
5. 观察搜索是否打开抽屉/结果标签页，还是仅返回状态。返回 code=0 不能直接认为已经取得商品列表。
6. 在已授权且可访问的实际结果上下文内提取结果。

### 约束

- 不是让另一插件任意调用采购助手，也不修改 externally_connectable 白名单。
- 不伪造来源、不关闭浏览器安全策略、不修改服务端认证。
- 消息名带 search-history：可能依赖历史 imageId，不能未经验证就当任意图片接口。
- MAIN world 未必看得到 `window.__1688_EXTENSION`，不要把它当成直接可调用的全局 SDK。
- 外部消息接口未承诺稳定，对插件版本做兼容检测，失败清楚报错。

## 5. 路线 B：自动操作插件注入的页面控件

若路线 A 不适合新搜索，就通过 Browser Bridge 操作采购助手在普通网页中注入的搜索控件：填写关键词、触发检索、等待结果，之后提取商品卡片。

优先普通页面内控件，不把 Chrome 工具栏弹窗或原生侧栏当作普通 DOM。遇到跨域 iframe，确认 Bridge 的 frame 定位能力及目标权限，不能简单跨域 querySelector。

图片上传需要验证控件定位、文件输入和图像预处理；首轮先跑关键词搜索，后续再测试一张用户指定商品图，不默认发送剪贴板或整屏截图。

若只能使用浏览器专属 UI，再评估 CDP/桌面自动化等其他方式，而非宣称现有 Bridge 一定能控制所有控件。

## 6. Python 部分保持简单

```text
wangfengqi/
  cli.py
  browser_bridge.py         # subprocess 调 OpenCLI，超时和错误处理
  providers/
    assistant_1688.py       # 版本检查、搜索、等待结果
  extractors/
    offers_1688.py          # 商品字段白名单、字段来源、缺失处理
  store.py                  # SQLite 快照
  pricing.py
```

OpenCLI 负责浏览器控制，Python 负责任务和分析；REA 是按需调查工具，不成为每次搜索必须启动的依赖。

用参数数组启动子进程、不拼 shell 命令，限定单 session 和明确 tab；设置单次超时、最多结果数及总调用预算。

计划中的望风起命令（尚未实现）：

```text
python -m wangfengqi source doctor
python -m wangfengqi source search --keyword "桌面收纳盒" --limit 5
python -m wangfengqi source image --file "D:/望风起/data/input/product.jpg" --limit 5
```

图片命令中的文件是占位示例，不代表已存在。

## 7. 输出协议

```json
{
  "task_id": "example",
  "status": "complete",
  "source": "1688-assistant",
  "extension_version": "observed-version",
  "collected_at": "ISO-8601-with-timezone",
  "items": [
    {
      "offer_id": "example",
      "title": "页面实际标题",
      "url": "页面实际商品链接",
      "price_text": "页面原始价格文本",
      "price_min": null,
      "price_max": null,
      "moq": null,
      "dropship_supported": null,
      "freight": null,
      "sku_confirmed": false,
      "evidence": "结果页及字段定位信息"
    }
  ],
  "warnings": []
}
```

JSON 为结构示例。搜索列表显示的起价不是一件代发成交价；unknown 留 null，不推断包邮或一件代发。只抽取商品数据，不抽取旺旺、订单、收货地址、推荐历史或完整页面中无关个人信息。

任务状态至少有：complete / partial / no_results / needs_login / needs_verification / permission_denied / unsupported_version / timeout / extraction_failed。

## 8. 最小 PoC 验收

一次只验证一个关键词、最多 5 个候选：

1. doctor 连接成功，并确认选择正确的 Chrome profile。
2. 能在指定页面发现采购助手并记录版本。
3. 命令发起一次检索，实际出现结果。
4. 返回真实标题、链接、页面报价、采集时间，逐项人工对照。
5. 缺字段留空；重复运行无重复任务结果，不访问无关标签页。
6. 遇到登录/验证码时停在可恢复状态，不反复请求。
7. 没有询价、加入采购车、下单、支付或修改搜索历史的副作用。
8. 进程日志与输出没有 Cookie、token 和完整身份信息。

关键词链路通过后再验新图片上传。只有两条都实际测试后，才承诺支持关键词/图片统一调度。

## 9. 已发现的安全与稳定性细节

- 安装检查响应可能带 token/userId：优先页面安装标记，必要时在浏览器内仅映射允许字段，不回传原始响应。
- 包内包含 pre-air、wapa 等预发布配置；不能照抄当作生产 API。
- 外部消息的权限检查、搜索历史读写、询价和侧栏 AI 操作混在同一处理表，只选取必要的搜索功能。
- 确认当前工具和平台使用条款、账号权限与允许的自动化范围；技术可调用不等于无限制采集授权。
- 用户安装 Bridge 需要明确同意其权限；本次没有安装它或更改 Chrome 设置。

## 10. 下一步执行顺序

先安装并检查 OpenCLI/Browser Bridge，绑定已登录的 1688 标签页；确认扩展实际版本与上下文，然后选一个关键词做端到端验证。是否需要继续用 REA 深挖，由此时发现的障碍决定。

不再要求用户把每次搜索结果人工粘贴给 CLI，人工仅用于首次登录授权、验证码及关键同款复核。
