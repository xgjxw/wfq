# 同款分组的测试夹具（迭代 3）

这里放的是**开发期回归样本**，不是产品数据，也不参与打包运行。

## 为什么需要它
迭代 3 的验收是「疑似同款命中 ≥80%，误并 ≤3 组」。没有样本，这个数字只能靠感觉。
每次改 `desktop/grouping.cjs`（阈值、权重、规格判定），跑一遍这里就能知道有没有退化。

## 文件
| 文件 | 谁写 | 说明 |
|---|---|---|
| `pending-review.csv` | 脚本生成，**人改 `human` 列** | 一行一个商品；`human=1` 同款、`0` 不同款 |
| `pending-review.md` | 脚本生成 | 按组排版，阅读用 |
| `cases.json` | 由 `tools/freeze_grouping_fixture.cjs` 生成 | 冻结后的机器可读样本，单测读它 |

## 标注规则
- 一整组都确实是同一个东西 → 每行填 `1`
- 其中某个是不同款（规格冲突：500ml vs 1L、*1个 vs *2个）→ 它填 `0`，其余 `1`
- 拿不准就留空 —— 空的行会被丢掉，不进单测

## 重新生成
```
node tools/build_grouping_review.cjs                 # 默认阈值 0.55
node tools/build_grouping_review.cjs --threshold 0.5 # 候选更多
```
