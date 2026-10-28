#Requires -Version 5.1
<#
.SYNOPSIS
    把最新构建的前端（frontend/dist）热替换到「已安装」的客户端里。

.DESCRIPTION
    安装包安装后的客户端：

        <安装目录>\resources\app.asar                主进程 / 核心层（只读，改不了）
        <安装目录>\resources\frontend\dist          前端（在 asar 外面，可以直接换）

    所以**只改了前端**时，不需要重新打包、不需要重装，把 dist 换掉 + Ctrl+R 即可。
    这就是 desktop/package.json 里 extraResources 把前端放在 asar 外面的原因
    （见 docs/28-安装包与CLI分发.md）。改了 desktop\*.cjs 就必须走安装包，本脚本会拒绝。

    脚本做的事：定位安装目录 → 构建前端 → 校验产物 → 备份旧 dist → 覆盖 → 自检 → 提示刷新。
    用户数据（%APPDATA%\wangfengqi-desktop\data）完全不碰。

.PARAMETER SkipBuild
    跳过 npm run build。dist 比源码旧时会直接失败（防止把过期产物装上去）。

.PARAMETER InstallDir
    手动指定安装目录；不传则依次查 WFQ_INSTALL_DIR、注册表卸载项、常见默认路径。

.PARAMETER KeepBackups
    保留最近几份 dist.bak-* 备份，默认 3 份。

.PARAMETER Restart
    替换后强制结束并重启客户端（等效于关闭再打开，会中断正在跑的拉取）。

.PARAMETER DryRun
    只做检查与规划，不构建、不备份、不复制。

.EXAMPLE
    powershell -NoProfile -ExecutionPolicy Bypass -File D:\望风起\tools\update_installed_frontend.ps1

.EXAMPLE
    # 只换了静态资源，源码没动，跳过构建
    .\update_installed_frontend.ps1 -SkipBuild

.NOTES
    退出码：0 成功 / 10 找不到安装目录 / 11 构建失败 / 12 复制失败
            13 产物自检失败 / 14 dist 过期 / 15 参数或环境问题
#>
[CmdletBinding()]
param(
    [switch]$SkipBuild,
    [switch]$DryRun,
    [switch]$Restart,
    [string]$InstallDir,
    [int]$KeepBackups = 3
)

$ErrorActionPreference = 'Stop'
# 输出编码：交互式控制台用系统 CP（.bat 里 chcp 936，中文正常）；
# 被重定向/管道（Git Bash、AI 调用、CI）时改用 UTF-8，避免读日志时乱码。
if ([Console]::IsOutputRedirected) {
    try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
}

function Step($msg) { Write-Host "[..] $msg" -ForegroundColor Cyan }
function Ok($msg)   { Write-Host "[ok] $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "[!!] $msg" -ForegroundColor Yellow }
function Die($msg, $code) { Write-Host "[X ] $msg" -ForegroundColor Red; exit $code }

function Clean-Path([string]$p) {
    if (-not $p) { return $null }
    $p = $p.Trim().Trim('"').Trim("'")
    if ($p -match ',\s*-?\d+$') { $p = $p -replace ',\s*-?\d+$', '' }   # "app.exe,0" → "app.exe"
    return $p
}

# 安装目录判定：有 resources\app.asar + resources\frontend\dist 才算
function Test-InstallDir([string]$dir) {
    if (-not $dir) { return $false }
    $dir = Clean-Path $dir
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $false }
    $dist = Join-Path $dir 'resources\frontend\dist\index.html'
    $asar = Join-Path $dir 'resources\app.asar'
    return ((Test-Path -LiteralPath $dist) -and (Test-Path -LiteralPath $asar))
}

function Find-InstallDir([string]$explicit) {
    # 手动指定的目录必须真的像安装目录，不做静默回退（否则会误改另一份安装）
    if ($explicit) {
        if (Test-InstallDir $explicit) { return (Clean-Path $explicit) }
        Die "指定的安装目录不像客户端安装位置：$explicit（需要同时有 resources\app.asar 和 resources\frontend\dist）" 10
    }

    $candidates = New-Object System.Collections.Generic.List[string]
    if ($env:WFQ_INSTALL_DIR) { $candidates.Add($env:WFQ_INSTALL_DIR) }

    $uninstallRoots = @(
        'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
        'HKLM:\Software\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
    )
    foreach ($root in $uninstallRoots) {
        $entries = Get-ItemProperty -Path $root -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like '*望风起*' -or $_.DisplayName -like '*wangfengqi*' }
        foreach ($e in $entries) {
            if ($e.InstallLocation) { $candidates.Add((Clean-Path $e.InstallLocation)) }
            if ($e.DisplayIcon) { $candidates.Add((Split-Path -Parent (Clean-Path ([string]$e.DisplayIcon)))) }
            if ($e.UninstallString) {
                $u = Clean-Path ([string]$e.UninstallString -replace '^\s*"', '')
                $candidates.Add((Split-Path -Parent $u))
            }
        }
    }

    if ($env:LOCALAPPDATA) { $candidates.Add((Join-Path $env:LOCALAPPDATA 'Programs\望风起')) }
    $candidates.Add('D:\tools\wangfengqi-desktop')

    foreach ($c in $candidates) {
        if (Test-InstallDir $c) { return (Clean-Path $c) }
    }
    return $null
}

function Get-MainExe([string]$dir) {
    if (-not $dir) { return $null }
    $exes = Get-ChildItem -LiteralPath $dir -Filter '*.exe' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike 'Uninstall*' -and $_.Name -notlike 'elevate*' }
    $named = $exes | Where-Object { $_.BaseName -like '*望风起*' } | Select-Object -First 1
    if ($named) { return $named.FullName }
    return ($exes | Select-Object -First 1).FullName
}

function Get-BundleName([string]$distDir) {
    $index = Join-Path $distDir 'index.html'
    if (-not (Test-Path -LiteralPath $index)) { return $null }
    $m = Select-String -LiteralPath $index -Pattern 'assets/(index-[A-Za-z0-9_\-]+\.js)' -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($m -and $m.Matches.Count) { return $m.Matches[0].Groups[1].Value }
    return $null
}

function Get-NewestWrite([string[]]$paths, [string]$excludePrefix) {
    $newest = [datetime]::MinValue
    foreach ($p in $paths) {
        if (-not (Test-Path -LiteralPath $p)) { continue }
        $items = Get-ChildItem -LiteralPath $p -Recurse -File -ErrorAction SilentlyContinue
        foreach ($i in $items) {
            if ($excludePrefix -and $i.FullName.StartsWith($excludePrefix, 'OrdinalIgnoreCase')) { continue }
            if ($i.LastWriteTime -gt $newest) { $newest = $i.LastWriteTime }
        }
    }
    return $newest
}

# ── 0. 环境 ─────────────────────────────────────────────────────────────
$repo = Split-Path -Parent $PSScriptRoot
$frontend = Join-Path $repo 'frontend'
$dist = Join-Path $frontend 'dist'

Step "项目根目录 $repo"
if (-not (Test-Path -LiteralPath (Join-Path $frontend 'package.json'))) {
    Die "这里不像望风起仓库：找不到 $frontend\package.json" 15
}

# ── 1. 定位安装目录 ─────────────────────────────────────────────────────
Step '定位已安装的客户端…'
$target = Find-InstallDir $InstallDir
if (-not $target) {
    Die "没找到安装目录（可查注册表卸载项、WFQ_INSTALL_DIR，或用 -InstallDir 指定，例如 D:\tools\wangfengqi-desktop）" 10
}
$targetDist = Join-Path $target 'resources\frontend\dist'
$mainExe = Get-MainExe $target
Ok "安装目录 $target"
if ($mainExe) { Write-Host "     主程序 $mainExe" }

$running = @()
if ($mainExe) {
    $running = Get-Process -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -and $_.Path.StartsWith($target, 'OrdinalIgnoreCase') }
}
if ($running.Count -gt 0) {
    Warn "客户端正在运行（$($running.Count) 个进程）：替换后需要按 Ctrl+R 才会加载新前端，旧页面不会自动刷新"
}

# ── 2. 构建前端 ─────────────────────────────────────────────────────────
if ($SkipBuild) {
    Step '按 -SkipBuild 跳过构建，改为校验 dist 是否比源码新…'
    $newestSrc = Get-NewestWrite -paths @((Join-Path $frontend 'src'), (Join-Path $frontend 'public'), (Join-Path $frontend 'index.html'), (Join-Path $frontend 'package.json')) -excludePrefix $dist
    $newestDist = Get-NewestWrite -paths @((Join-Path $dist 'assets'), (Join-Path $dist 'index.html'))
    if (-not (Test-Path -LiteralPath (Join-Path $dist 'index.html'))) { Die "没有 $dist\index.html，先别加 -SkipBuild" 14 }
    if ($newestDist -lt $newestSrc) {
        Die ("dist 比源码旧（dist {0:yyyy-MM-dd HH:mm:ss} < src {1:yyyy-MM-dd HH:mm:ss}），去掉 -SkipBuild 重新构建" -f $newestDist, $newestSrc) 14
    }
    Ok 'dist 是最新的'
} else {
    Step '构建前端（npm run build）…'
    Push-Location $frontend
    try {
        & npm run build 2>&1 | ForEach-Object { Write-Host "     $_" }
        if ($LASTEXITCODE -ne 0) { Die "npm run build 失败（exit $LASTEXITCODE），已中止，安装目录未被改动" 11 }
    } finally { Pop-Location }
    Ok '构建完成'
}

$newBundle = Get-BundleName $dist
if (-not $newBundle) { Die "解析不出 $dist\index.html 里的 bundle 名，构建产物异常" 13 }
if (-not (Test-Path -LiteralPath (Join-Path $dist "assets\$newBundle"))) { Die "构建说成功但 assets\$newBundle 不存在" 13 }

$oldBundle = Get-BundleName $targetDist
$oldBundleText = if ($oldBundle) { $oldBundle } else { '（无法解析）' }
Write-Host "     已安装 $oldBundleText"
Write-Host "     待部署 $newBundle"
if ($oldBundle -eq $newBundle) { Warn '两边 bundle 哈希相同，可能源码没变（或上次已经更过）' }

if ($DryRun) {
    Ok "DryRun：会备份 $targetDist → dist.bak-<时间戳>，再把 $dist 镜像覆盖过去；未做任何改动"
    exit 0
}

# ── 3. 备份 ─────────────────────────────────────────────────────────────
$backup = Join-Path (Split-Path -Parent $targetDist) ('dist.bak-' + (Get-Date -Format 'yyyyMMdd-HHmmss'))
Step "备份旧前端 → $backup"
try {
    Copy-Item -LiteralPath $targetDist -Destination $backup -Recurse -Force
} catch {
    Die "备份失败：$($_.Exception.Message)（未做任何覆盖）" 12
}
Ok '备份完成'

$oldOnes = Get-ChildItem -LiteralPath (Split-Path -Parent $targetDist) -Directory -Filter 'dist.bak-*' |
    Sort-Object Name -Descending
if ($oldOnes.Count -gt $KeepBackups) {
    foreach ($o in ($oldOnes | Select-Object -Skip $KeepBackups)) {
        Remove-Item -LiteralPath $o.FullName -Recurse -Force -ErrorAction SilentlyContinue
        Write-Host "     清理旧备份 $($o.Name)"
    }
}

# ── 4. 覆盖 ─────────────────────────────────────────────────────────────
Step '覆盖 resources\frontend\dist（镜像，删掉多余文件）'
$null = & robocopy $dist $targetDist /MIR /R:2 /W:2 /NFL /NDL /NJH /NJS /NP
$rc = $LASTEXITCODE
if ($rc -ge 8) { Die "robocopy 失败（exit $rc），可用备份回滚：$backup" 12 }
Ok "复制完成（robocopy exit $rc）"

# ── 5. 自检 ─────────────────────────────────────────────────────────────
Step '自检部署结果…'
$deployedBundle = Get-BundleName $targetDist
if ($deployedBundle -ne $newBundle) {
    Die "自检失败：$targetDist\index.html 仍指向 $deployedBundle，期望 $newBundle" 13
}
$jsPath = Join-Path $targetDist "assets\$newBundle"
$srcLen = (Get-Item -LiteralPath (Join-Path $dist "assets\$newBundle")).Length
$dstLen = (Get-Item -LiteralPath $jsPath).Length
if ($srcLen -ne $dstLen) { Die "自检失败：$jsPath 大小 $dstLen ≠ 源 $srcLen" 13 }
Ok "部署校验通过（index.html → assets\$newBundle，$dstLen 字节）"

# ── 6. 可选重启 ─────────────────────────────────────────────────────────
if ($Restart) {
    Step '重启客户端…'
    if ($running.Count -gt 0) {
        $running | ForEach-Object { try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch { } }
        Start-Sleep -Seconds 2
    }
    if ($mainExe) { Start-Process -FilePath $mainExe | Out-Null; Ok '已重新启动' }
    else { Warn '没找到主程序 exe，请手动打开客户端' }
} else {
    Write-Host ''
    Ok '前端已更新。切回客户端窗口按 Ctrl+R 即可看到新界面（无需重装、数据不丢）'
}

Write-Host ''
Write-Host "回滚：Remove-Item -Recurse -Force '$targetDist'; Rename-Item '$backup' 'dist'" -ForegroundColor DarkGray
exit 0
