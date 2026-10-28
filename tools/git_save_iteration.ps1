# 迭代收尾：本地 Git 提交 + 打标签
#
# 每次迭代验收通过后跑一次，保证"能回滚到上一版可用状态"。
#   tools/git_save_iteration.ps1 -Iteration 1 -Version 0.2.0 -Notes "数据底座：价格三口径 + 关注清单 + 价格历史"
#   tools/git_save_iteration.ps1 -Iteration 1 -Version 0.2.0 -Notes "..." -DryRun
#
# 退出码：20 不是 git 仓库 / 21 有未解决的冲突 / 22 没有任何改动 /
#         23 版本号与 desktop/package.json 不一致 / 24 标签已存在 / 25 提交失败

param(
  [Parameter(Mandatory = $true)][string]$Iteration,
  [Parameter(Mandatory = $true)][string]$Version,
  [string]$Notes = "",
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location $root

function Fail($code, $msg) {
  Write-Host "FAIL: $msg" -ForegroundColor Red
  exit $code
}

# 1. 仓库检查
& git rev-parse --is-inside-work-tree *> $null
if ($LASTEXITCODE -ne 0) { Fail 20 "当前目录不是 git 仓库：$root" }

# 2. 冲突检查
$conflicts = & git ls-files -u
if ($conflicts) { Fail 21 "存在未解决的合并冲突，先处理完再提交" }

# 3. 版本号与 package.json 一致
$pkgVersion = ((Get-Content "desktop/package.json" -Raw -Encoding UTF8) | ConvertFrom-Json).version
if ($pkgVersion -ne $Version) {
  Fail 23 "版本号不一致：desktop/package.json 是 $pkgVersion，参数给的是 $Version（先升版本号再提交）"
}

# 4. 标签不能重复
& git rev-parse -q --verify "refs/tags/v$Version" *> $null
if ($LASTEXITCODE -eq 0) { Fail 24 "标签 v$Version 已存在，版本号要升一位" }

# 5. 有没有改动
$changes = & git status --porcelain
if (-not $changes) { Write-Host "工作区干净，没有需要提交的改动。" -ForegroundColor Yellow; exit 0 }

$count = ($changes | Measure-Object).Count
$branch = & git branch --show-current
if (-not $Notes) { $Notes = "迭代 $Iteration 验收通过" }

$subject = "feat(iter$Iteration): $Notes"
$body = @"
版本：$Version
迭代：$Iteration
分支：$branch
提交时间：$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss')

本次改动文件（$count 个）：
$($changes -join "`n")
"@

Write-Host "== 将提交到分支 $branch ==" -ForegroundColor Cyan
Write-Host "subject: $subject"
Write-Host "tag:     v$Version"
Write-Host "改动文件 $count 个："
$changes | ForEach-Object { Write-Host "  $_" }

if ($DryRun) {
  Write-Host "`n[DryRun] 以上只是预览，没有真的提交。" -ForegroundColor Yellow
  exit 0
}

# 6. 提交 + 打标签
& git add -A
& git commit -m $subject -m $body
if ($LASTEXITCODE -ne 0) { Fail 25 "git commit 失败" }

& git tag -a "v$Version" -m "迭代 $Iteration · $Version · $Notes"
if ($LASTEXITCODE -ne 0) { Write-Host "WARN: 提交成功，但打标签失败，可手动执行 git tag -a v$Version" -ForegroundColor Yellow }

Write-Host "`n== 已完成 ==" -ForegroundColor Green
& git log -1 --stat --oneline
& git tag --list "v$Version"
