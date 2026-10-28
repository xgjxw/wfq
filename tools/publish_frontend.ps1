#Requires -Version 5.1
<#
.SYNOPSIS
    发布一个前端热更新包（通道 A）：构建 → 打 zip → 写 manifest → 可选推目录/起本地服务。

.DESCRIPTION
    客户端（已安装的桌面端）按 manifest.json 判断要不要更新：
      1. 拉 <source>/manifest.json
      2. 比 build.json 里的 builtAt
      3. 下载 zip → 校验 sha256 → 解压到 dist.next → 原子替换 dist
    所以发布 = 产出两个文件：frontend-*.zip 和 manifest.json。

    托管用什么都行，脚本只写本地目录：
      - 局域网共享：-OutDir \\nas\share\releases
      - 对象存储 / VPS：照常用 -OutDir 生成，然后 sync 上去（ossutil / scp / rclone）
      - 本机自测：-Serve 直接起 http.server 并打印地址

.PARAMETER OutDir
    发布目录，默认 D:\望风起\releases。

.PARAMETER SkipBuild
    不重新构建，直接发布现有 frontend/dist。

.PARAMETER Notes
    写进 manifest 的更新说明（会显示在客户端的按钮 tooltip 上）。

.PARAMETER Serve
    发布完起一个本地静态服务器（python -m http.server），便于当场自测。

.PARAMETER Port
    -Serve 用的端口，默认 8787。

.PARAMETER SetSource
    把 <source> 写进本机客户端的 data/update.json（source = http://127.0.0.1:<Port> 或 -SourceUrl）。
    只影响本机，团队其他人各自配置。

.PARAMETER SourceUrl
    配合 -SetSource 指定要写入的更新源地址（默认用 http://127.0.0.1:<Port>）。

.PARAMETER Keep
    发布目录里保留最近几份 zip，默认 5。

.EXAMPLE
    # 本地自测：发布 + 起服务 + 把本机客户端指向它
    .\publish_frontend.ps1 -Serve -SetSource -Notes "缩略图放大 + 前端热更新"

.EXAMPLE
    # 发布到局域网共享目录
    .\publish_frontend.ps1 -OutDir \\192.168.1.10\share\wfq-releases -Notes "比价页修复"

.NOTES
    退出码：0 成功 / 11 构建失败 / 13 产物异常 / 15 参数或环境问题
#>
[CmdletBinding()]
param(
    [string]$OutDir = '',
    [switch]$SkipBuild,
    [string]$Notes = '',
    [switch]$Serve,
    [int]$Port = 8787,
    [switch]$SetSource,
    [string]$SourceUrl = '',
    [int]$Keep = 5
)

$ErrorActionPreference = 'Stop'
if ([Console]::IsOutputRedirected) {
    try { [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false } catch { }
}

function Step($m) { Write-Host "[..] $m" -ForegroundColor Cyan }
function Ok($m)   { Write-Host "[ok] $m" -ForegroundColor Green }
function Warn($m) { Write-Host "[!!] $m" -ForegroundColor Yellow }
function Die($m, $c) { Write-Host "[X ] $m" -ForegroundColor Red; exit $c }

$repo = Split-Path -Parent $PSScriptRoot
$frontend = Join-Path $repo 'frontend'
$dist = Join-Path $frontend 'dist'
if (-not $OutDir) { $OutDir = Join-Path $repo 'releases' }

if (-not (Test-Path -LiteralPath (Join-Path $frontend 'package.json'))) { Die "不像望风起仓库：找不到 $frontend" 15 }

# ── 1. 构建 ─────────────────────────────────────────────────────────────
if (-not $SkipBuild) {
    Step '构建前端…'
    Push-Location $frontend
    try {
        # 原生命令会往 stderr 打提示（vite 的 deprecation 警告等），
        # 在 $ErrorActionPreference='Stop' 下会被当成终止性错误 —— 这里只认退出码
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & npm run build 2>&1 | ForEach-Object { Write-Host "     $_" }
        $rc = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($rc -ne 0) { Die "npm run build 失败（exit $rc）" 11 }
    } finally { Pop-Location }
}
if (-not (Test-Path -LiteralPath (Join-Path $dist 'index.html'))) { Die "没有 $dist\index.html" 13 }
if (-not (Test-Path -LiteralPath (Join-Path $dist 'build.json'))) {
    Die "dist 里没有 build.json（版本戳）。请确认 vite.config.ts 的 wfq-build-stamp 插件还在，并重新构建" 13
}

$build = Get-Content -LiteralPath (Join-Path $dist 'build.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if (-not $build.builtAt) { Die 'build.json 缺 builtAt，无法判断新旧' 13 }
Ok "构建版本 $($build.version) · $($build.builtAt) · $($build.bundle)"

# ── 2. 打包 ─────────────────────────────────────────────────────────────
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
$stamp = ([datetime]$build.builtAt).ToLocalTime().ToString('yyyyMMdd-HHmmss')
$zipName = "frontend-$stamp.zip"
$zipPath = Join-Path $OutDir $zipName

Step "打 zip → $zipPath"
if (Test-Path -LiteralPath $zipPath) { Remove-Item -LiteralPath $zipPath -Force }
Compress-Archive -Path (Join-Path $dist '*') -DestinationPath $zipPath -CompressionLevel Optimal
$sha = (Get-FileHash -LiteralPath $zipPath -Algorithm SHA256).Hash.ToLower()
$size = (Get-Item -LiteralPath $zipPath).Length
Ok ("zip {0:N0} 字节 · sha256 {1}" -f $size, $sha.Substring(0, 16) + '…')

# ── 3. manifest ─────────────────────────────────────────────────────────
$manifestPath = Join-Path $OutDir 'manifest.json'
$manifest = [ordered]@{
    version     = $build.version
    builtAt     = $build.builtAt
    buildTime   = $build.buildTime
    commit      = $build.commit
    bundle      = $build.bundle
    notes       = $Notes
    publishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
    zip         = [ordered]@{ name = $zipName; sha256 = $sha; size = $size }
}
$json = $manifest | ConvertTo-Json -Depth 5
[IO.File]::WriteAllText($manifestPath, $json + "`n", (New-Object Text.UTF8Encoding $false))
Ok "清单 $manifestPath"

# 旧包清理（manifest 只指向最新那份，留着旧的方便回滚排查）
$zips = Get-ChildItem -LiteralPath $OutDir -Filter 'frontend-*.zip' | Sort-Object LastWriteTime -Descending
if ($zips.Count -gt $Keep) {
    foreach ($old in ($zips | Select-Object -Skip $Keep)) {
        Remove-Item -LiteralPath $old.FullName -Force -ErrorAction SilentlyContinue
        Write-Host "     清理旧包 $($old.Name)"
    }
}

# ── 4. 本机客户端指向这个源 ─────────────────────────────────────────────
$clientConfig = Join-Path $env:APPDATA 'wangfengqi-desktop\data\update.json'
if ($SetSource) {
    $url = if ($SourceUrl) { $SourceUrl.TrimEnd('/') } else { "http://127.0.0.1:$Port" }
    $cfg = [ordered]@{ source = $url; autoCheck = $true; timeoutMs = 60000 }
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $clientConfig) | Out-Null
    [IO.File]::WriteAllText($clientConfig, ($cfg | ConvertTo-Json) + "`n", (New-Object Text.UTF8Encoding $false))
    Ok "本机更新源 → $url（$clientConfig）"
}

# ── 5. 本地服务（自测）─────────────────────────────────────────────────
if ($Serve) {
    $portInUse = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
    if ($portInUse) {
        Warn "端口 $Port 已被占用，跳过启动（可能上次的服务还在跑）"
    } else {
        Step "启动本地静态服务 http://127.0.0.1:$Port （目录 $OutDir）"
        Start-Process -FilePath 'python' -ArgumentList @('-m', 'http.server', "$Port", '--bind', '127.0.0.1', '--directory', $OutDir) -WindowStyle Minimized | Out-Null
        Start-Sleep -Seconds 2
    }
    $probe = try { (Invoke-WebRequest -Uri "http://127.0.0.1:$Port/manifest.json" -UseBasicParsing -TimeoutSec 5).StatusCode } catch { 0 }
    if ($probe -eq 200) { Ok "http://127.0.0.1:$Port/manifest.json 可访问" }
    else { Warn "清单暂时访问不到（$probe），检查 python 是否可用、端口是否被防火墙挡" }
}

Write-Host ''
Ok '发布完成'
Write-Host "     把 $OutDir 里的 manifest.json + $zipName 放到客户端能访问的地址即可"
Write-Host "     客户端配置：$clientConfig  →  { `"source`": `"https://你的地址/releases`" }"
Write-Host '     客户端里的入口：顶部栏「检查更新」；启动 5 秒后也会静默检查一次'
exit 0
