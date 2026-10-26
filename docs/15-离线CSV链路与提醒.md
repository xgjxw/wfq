# 离线 CSV 链路、人工确认与阈值提醒

> 状态：已实现并离线验证（`python -m unittest discover -s tests` 204 项通过）。
> 数据来源：`docs/02-Demo计划.md`、`docs/03-开发计划.md`、`docs/04-测试计划.md`。
> 这一篇记录**不依赖任何平台账号**就能跑的两条链路，以及人工确认的落点。

## 1. 为什么要有离线链路

在线链路受三件事限制：1688 标签绑定可能失效、平台有限速、单轮不能频繁请求。
设计文档的 P1 本来就是“先跑通本地计算闭环”，所以 CSV 路径不是备用方案，而是主链路之一。

离线链路满足三条硬要求：

1. 不联网、不需要密钥、不需要登录，`demo` 可直接跑。
2. 与在线链路**共用同一个卡片构建器**，所以价格证据闸门、四态结论、假设口径不会分叉。
3. 模拟数据与真实数据**分目录隔离**，报告每一页都标数据性质。

## 2. 命令

```powershell
cd D:/望风起
python -m wangfengqi demo                       # 内置模拟样例，无网络
python -m wangfengqi dataset import --dataset real-01 --template
python -m wangfengqi dataset import --dataset real-01 --sources ... --listings ... --matches ...
python -m wangfengqi dataset analyze --dataset real-01 [--source-platform 1688] [--snapshot] [--publish]
python -m wangfengqi dataset show --dataset real-01 --source-id S001
python -m wangfengqi dataset export --dataset real-01 --format markdown --target D:/望风起/output/report.md
python -m wangfengqi match set  --source-platform 1688 --source-item-id 976286921247 \
    --target-platform taobao --target-item-id 123456789 --status confirmed --reason "核对规格一致"
python -m wangfengqi match list
python -m wangfengqi match import --file D:/望风起/data/input/real-01/matches.csv
python -m wangfengqi watch once
```

`dataset analyze --publish` 只对**真实**数据集生效；模拟数据会被拒绝发布到前端，
以免样例被当成真实机会。

## 3. 输入文件

三份 CSV，表头固定（`dataset import --template` 会生成带表头的空白模板）。

**sources.csv（上游货源）**

| 列 | 含义 |
|---|---|
| source_id | 稳定 ID，重复即报错 |
| title / specs | 标题与规格原文，两者都参与规格解析 |
| price / price_high | 采购价与区间上界 |
| dropship | 是否可代发（是/否），决定 dropship 还是 self_stock 建模 |
| moq / stock_status / shipping | 起批量、库存状态、运费金额 |
| url / seller / collected_at | 链接、供应商、采集时间 |
| data_kind | `real` 或 `synthetic`，必填 |

**listings.csv（下游报价）**

| 列 | 含义 |
|---|---|
| listing_id / platform / title / specs | 报价标识与平台 |
| price / price_high | 列表价与区间上界 |
| effective_price | 条件已确认后的到手价 |
| conditions | 优惠条件文本（需买 2 件、需用券等） |
| shipping / shipping_note | 运费金额与说明（包邮写 `0.00` + `包邮`） |
| shop_type / url / collected_at / data_kind | 店铺类型、链接、时间、数据性质 |

**matches.csv（人工同款关系）**

`source_id, listing_platform, listing_id, status, reason, confirmed_at`。
`status` 只接受 `confirmed` / `rejected` / `pending`。

## 4. 校验规则（都指向文件、行、字段）

| 情况 | 结果 |
|---|---|
| 文件不存在 | 报完整路径 |
| 缺必需列 | 报列名 |
| 金额非法、为负、超过两位小数 | 报 `文件名 第 N 行 列名` |
| 运费列写「包邮」 | 拒绝，并提示改用 `shipping_note` |
| `price_high` 小于 `price` | 拒绝，指出上下界写反 |
| `data_kind` 缺失或写成别的词 | 拒绝，且提示模拟数据不得混入真实数据集 |
| 同一个数据集里同时出现 real 与 synthetic | 整体拒绝，要求拆成两个目录 |
| `source_id` / `listing_id` 重复或为空 | 拒绝 |

**空值与零值不同。** 运费留空 = 未知，会在报告里列为“采购价或运费未知，不会被当成 0”；
运费写 `0.00` = 确认包邮。这条是 `docs/04` 的阻断项之一。

## 5. 价格列的分工

`docs/09` 第 4 节要求把列表价、条件价、有效价分开，实现对应关系是：

| CSV 情况 | 内部状态 | 能否进市场价带 |
|---|---|---|
| `price` 单值 | `ok` | 能 |
| `price` + `price_high` | `partial`（区间） | 不能，记为「区间价未绑定SKU」 |
| 有 `conditions` | `partial`（条件价） | 不能，记为「带购买条件未核实」 |
| 只有 `effective_price` | `ok` | 能（视为条件已确认的到手价） |

## 6. 人工确认（confirmed 只能人工给）

- 记录落在 `D:/望风起/data/matches.json`，一条记录 = 一个货源/对照组合。
- 在卡片构建时覆盖规则判定：人工确认 → `confirmed`；人工排除 → `rejected`；
  人工标记待核 → `pending`。**下一次自动运行不会把人工排除改回同款。**
- `matches.csv` 里没有 source 平台，导入时按通配记；查表时先精确匹配再回退通配。
- 记录文件损坏时报错并停止套用，**不自动覆盖**。
- 前端只显示，不写入：确认入口在终端，避免两个地方各存一份真相。

人工确认会直接抬高价格带上限：`confirmed` 的对照样本可以进市场价带，
`pending` 的不能。

## 7. 输出物

```text
D:\望风起\output\datasets\<数据集>\
├── report.md         证据卡报告（标数据性质）
├── report.json       结构化卡片
├── compare.html      人工对款板
├── ui.json           wfq.ui.v1（前端可直接读）
├── runs\<id>.json    单次运行
└── snapshots\<日期>.json  数据集快照
```

`--publish` 会把真实数据集的 `wfq.ui.v1` 写到
`D:/望风起/frontend/public/latest-run.json`，前端「机会测算」与「试卖定价」即可查看。

## 8. 阈值提醒：`watch once`

只做**一次性**检查，不是后台监控（`docs/03` 第 6 节、`docs/04` 第 5 节）。

- 只比较同平台、同商品、相邻两个**不同日期**的快照。
- 货源价变动超过阈值（默认 10%）触发。
- 两次采样间隔超过阈值（默认 3 天）触发 `data_gap`，明确说是**数据中断**，不是“价格没变”。
- 最新报价带优惠条件时触发 `conditional_price`，明确说**不能当无条件降价**。
- 同一状态重复检查会去重；恢复后再次越界才重新提醒。
- 提醒状态存在 `D:/望风起/data/alert_state.json`，损坏时只影响去重，不阻断检查。

阈值可写在 `config/example.json` 的 `alerts` 段。

## 9. 内置模拟样例

`D:/望风起/examples/synthetic/` 覆盖了设计文档要求的几类边界：

| 样例 | 覆盖点 |
|---|---|
| S-CUP-01 | 正常机会；3 条人工确认 + 1 条人工待核 |
| L-CUP-04 / L-CUP-05 | 限次优惠、首单券 → 条件价不进价带 |
| L-CUP-08 | 区间价 `18.00-40.00` → 不进价带 |
| L-CUP-06 | 316 两件套 → 材质与件数双重冲突 |
| L-CUP-07 | 单件 vs 单只 → 规格判定 |
| S-CUP-03 | 运费留空 → 不得当 0；且容量 300ml 与全部对照冲突 → 待补数据 |
| S-BOX-04 + L-BOX-02 | 品牌单边 + 人工排除 → rejected；整体无空间 → 暂不考虑 |

实测结果（`demo`）：

```text
S-CUP-01 [待验样] 可用样本 5 条（已排除：带条件 2 条、区间 1 条）
S-CUP-02 [待验样] 可用样本 1 条
S-CUP-03 [待补数据] 可用样本 0 条
S-BOX-04 [暂不考虑] 没有空间：即使不投推广，可承受获客成本也只有 -8.87 ~ -4.07 元
```

## 10. 哪些运行会出现在前端

前端只展示**显式发布**过的运行：

| 命令 | 写 `output/runs` | 写 `frontend/public/runs` 与 `latest-run.json` |
|---|---|---|
| `opportunity scan` | 是 | 是（真实抓取，有意发布） |
| `dataset analyze --publish` | 是 | 是（仅限真实数据集） |
| `dataset analyze` / `demo` | 是 | 否（只在 `output/`） |

因此：

- **模拟数据不会出现在前端运行列表**；`--publish` 对模拟数据集直接拒绝。
- 写入是显式的：`write_ui_run` 默认不碰前端全局路径，否则测试与临时运行会污染页面列表。
  回归测试见 `tests/test_frontend_publish.py`。
- 想把历史运行补到前端用 `npm run runs`（`tools/export_frontend_runs.py`）。
- 前端仍会防御性处理：即使有人手动放了一份模拟数据，机会测算与试卖定价两处也都会出警告块。

页面读取方式见 `docs/14` 第 4.8 / 4.9 节。

## 11. 未做与限制

- `dataset analyze` 不落 SQLite；数据集结果与抓取快照分开存放，不混算趋势。
- 没有做“阶梯价自动换算到单件”。文档要求缺规格走 `pending`，所以单价换算仍需人工补进 `specs`。
- `watch once` 只看已有快照；**没有定时任务，也不宣称在持续监控**。
- 详情主图来自 `opportunity scan --detail N`（上限 3 个，每个间隔 2 秒，会等待同平台剩余最小间隔），
  详情页价格仍可能未绑定颜色尺码 SKU，不当成交价。
- CSV 的 `image_url` 只收 http(s)；本地路径与 `javascript:` 会被丢掉。
