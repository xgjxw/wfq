# 找货实验 · 无人值守续跑（G2，docs/37 §4）
#
# 为什么要有它：1688 的搜索配额是每小时计数的（触发验证后还会降到 6 次/小时），
# 20 个样本必须拆成很多轮。人守着没意义，这里每小时跑一轮，直到 20 个样本都有候选。
#
# 用法（后台跑，不等在窗口里）：
#   powershell -NoProfile -ExecutionPolicy Bypass -File tools/sourcing_watch.ps1
#
# 状态/日志：
#   %APPDATA%\wangfengqi-desktop\data\sourcing\watch.log     每轮输出
#   %APPDATA%\wangfengqi-desktop\data\sourcing\watch_state.json  机器可读状态
#
# 注意：客户端必须开着（实验走本机 RPC）。客户端关了这轮会直接失败，下一轮再试。

$ErrorActionPreference = 'Continue'
# 原生命令（node）的输出默认按控制台 ANSI 解码，中文日志会变乱码 → 统一按 UTF-8
try {
  [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
  $OutputEncoding = New-Object System.Text.UTF8Encoding $false
} catch { }
$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root 'tools\sourcing_experiment.cjs'))) { $root = 'D:\望风起' }
$dataDir = if ($env:WFQ_DATA_DIR) { $env:WFQ_DATA_DIR } else { Join-Path $env:APPDATA 'wangfengqi-desktop\data' }
$sourcing = Join-Path $dataDir 'sourcing'
$log = Join-Path $sourcing 'watch.log'
$stateFile = Join-Path $sourcing 'watch_state.json'
$outFile = Join-Path $sourcing 'arm-keyword.json'
$total = 20
$maxRounds = 48

New-Item -ItemType Directory -Force -Path $sourcing | Out-Null

function Get-DoneCount {
  if (-not (Test-Path $outFile)) { return 0 }
  $json = Get-Content $outFile -Raw -Encoding UTF8 | ConvertFrom-Json
  $n = 0
  foreach ($p in $json.samples.PSObject.Properties) {
    if ($p.Value.items -and $p.Value.items.Count -gt 0) { $n++ }
  }
  return $n
}

function Write-State($round, $done, $note) {
  $state = [ordered]@{
    updatedAt = (Get-Date).ToString('o')
    round     = $round
    done      = $done
    total     = $total
    note      = $note
  }
  $state | ConvertTo-Json | Set-Content -Path $stateFile -Encoding UTF8
}

"=== 找货实验续跑开始 $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File -Append -Encoding UTF8 $log

for ($round = 1; $round -le $maxRounds; $round++) {
  $done = Get-DoneCount
  if ($done -ge $total) {
    "已有 $done/$total 个样本，结束。" | Out-File -Append -Encoding UTF8 $log
    Write-State $round $done 'all-done'
    break
  }

  Write-State $round $done 'running'
  "--- 第 $round 轮（当前 $done/$total）$(Get-Date -Format 'HH:mm:ss') ---" | Out-File -Append -Encoding UTF8 $log

  Push-Location $root
  try {
    # 每轮只跑几秒到几分钟：撞到配额/验证会自动停
    & node tools\sourcing_experiment.cjs --arm keyword --skip-done 2>&1 | Out-File -Append -Encoding UTF8 $log
  } catch {
    "运行出错：$_" | Out-File -Append -Encoding UTF8 $log
  }
  Pop-Location

  $done = Get-DoneCount
  Write-State $round $done 'waiting'

  if ($done -ge $total) {
    "完成：$done/$total $(Get-Date -Format 'HH:mm:ss')" | Out-File -Append -Encoding UTF8 $log
    Write-State $round $done 'all-done'
    break
  }

  # 1688 配额按小时滑动窗口；等 65 分钟再试。早上/下午各跑几轮就够 20 个。
  Start-Sleep -Seconds 3900
}

"=== 结束 $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File -Append -Encoding UTF8 $log
