# 同款分组的测试夹具（迭代 3）

这里放的是**开发期回归样本**，不是产品数据，也不参与打包运行。

## 为什么需要它
迭代 3 的验收是「疑似同款命中 ≥80%，误并 ≤3 组」。没有标准答案，这个数字只能靠感觉。
每次改 `desktop/grouping.cjs`（阈值、权重、规格判定），跑一遍这里就知道有没有退化。

## 怎么标（推荐用复核台，有图和链接）

```
node tools/review_grouping_server.cjs
# 浏览器打开 http://127.0.0.1:7788
```

- 每条都有**缩略图**（本地代理，绕过平台防盗链）、标题、价格、平台、「打开链接」
- 点「同款 ✔ / 不同款 ✘」即自动保存进 `judgments.json`，不用手动改 CSV
- 「整组都是同款」一键把一组标成 1
- 判定完跑：`node tools/freeze_grouping_fixture.cjs`

## 文件
| 文件 | 谁写 | 说明 |
|---|---|---|
| `review.csv` | 脚本生成 | 待复核清单（含 image / url 列） |
| `judgments.json` | **复核台** | 人的判定，一条一个商品 |
| `cases.json` | `freeze_grouping_fixture.cjs` | 机器可读样本，`grouping.test.cjs` 读它 |

判定优先级：`judgments.json` > CSV 的 `human` 列 > CSV 的 `pi` 列（我预填的判断）。

## 标注规则
- 一整组确实都是同一个东西 → 1
- 其中某个是不同款 → 它填 0，其余 1
- **规格冲突算不同款**：500ml vs 1L、`*1个` vs `*2个`、不同品牌型号、电动 vs 手压
- **尺码不同（M / 2XL）算同款**：那是同款不同 SKU，价格差异本身就是要比的东西

## 重新生成
```
node tools/build_grouping_review.cjs                  # 默认阈值 0.55
node tools/build_grouping_review.cjs --threshold 0.5  # 候选更多
node tools/fill_pi_judgement.cjs                      # 把我的判断填进 pi 列
node tools/freeze_grouping_fixture.cjs                # 冻成 cases.json
cd desktop && node grouping.test.cjs                  # 跑回归
```
