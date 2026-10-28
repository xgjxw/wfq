#Requires -Version 5.1
<#
.SYNOPSIS
    打包安装包，并在需要时静默覆盖安装到本机（改了 desktop\*.cjs 之后用这个）。

.DESCRIPTION
    只改前端请用 update_installed_frontend.bat（几秒钟）。本脚本用于主进程/核心层变更：
    构建前端 → （可选）升版本 → 打包 NSIS → （默认）静默覆盖安装 → 校验。

    签名：package.json 里是 forceCodeSigning: true，没有证书会直接构建失败（故意的）。
    证书来源优先顺序：
      1. 本机证书库里有 CN=望风起 且带私钥 → 用 win.signtoolOptions.certificateSubjectName
         （不需要 pfx 密码；脚本只在构建期临时注入这个字段，构建后还原 package.json）
      2. 环境变量 CSC_LINK + CSC_KEY_PASSWORD（electron-builder 原生方式，换真证书用这个）

.PARAMETER Version
    打包前把 desktop/package.json 与 package-lock.json 的版本改成这个值，例如 0.1.2。

.PARAMETER SkipFrontend
    跳过 npm run build（默认会构建，避免把旧前端打进安装包）。

.PARAMETER NoInstall
    只打包，不安装。

.PARAMETER InstallDir
    安装目录；默认自动定位（WFQ_INSTALL_DIR → 注册表卸载项 → 常见默认路径）。

.PARAMETER Restart
    安装完成后重新启动客户端。

.PARAMETER DryRun
    只打印计划，不构建、不安装。

.EXAMPLE
    .\build_installer.ps1 -Version 0.1.2 -Restart

.NOTES
    退出码：0 成功 / 11 构建失败 / 16 找不到证书 / 17 产物缺失 / 18 安装失败 / 20 校验失败
#>
[CmdletBinding()]
param(
    [string]$Version,
    [switch]$SkipFrontend,
    [switch]$NoInstall,
    [string]$InstallDir,
    [switch]$Restart,
    [switch]$DryRun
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
$desktop = Join-Path $repo 'desktop'
$pkgPath = Join-Path $desktop 'package.json'
$lockPath = Join-Path $desktop 'package-lock.json'
if (-not (Test-Path -LiteralPath $pkgPath)) { Die "不像望风起仓库：找不到 $pkgPath" 11 }

function Read-Json([string]$p) { Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json }
function Save-Json($obj, [string]$p) {
    $json = $obj | ConvertTo-Json -Depth 64
    [IO.File]::WriteAllText($p, $json + "`n", (New-Object Text.UTF8Encoding $false))
}

function Set-JsonVersion([string]$file, [string]$version, [switch]$AlsoPackagesRoot) {
    # 只改第一处 "version" 的字面值，其余格式一字不动。
    # 不用 ConvertTo-Json：整份文件会被重排（git diff 全是噪音）；
    # 也不对 package-lock.json 用 ConvertFrom-Json —— 它有空键（"": {），PowerShell 5.1 直接报错。
    $raw = [IO.File]::ReadAllText($file)
    $m = [regex]::Match($raw, '"version"\s*:\s*"[^"]*"')
    if (-not $m.Success) { return $false }
    $replacement = '"version": "' + $version + '"'
    $raw = $raw.Substring(0, $m.Index) + $replacement + $raw.Substring($m.Index + $m.Length)
    if ($AlsoPackagesRoot) {
        $pk = $raw.IndexOf('"packages"')
        if ($pk -ge 0) {
            $tail = $raw.Substring($pk)
            $m2 = [regex]::Match($tail, '"version"\s*:\s*"[^"]*"')
            if ($m2.Success) {
                $tail = $tail.Substring(0, $m2.Index) + $replacement + $tail.Substring($m2.Index + $m2.Length)
                $raw = $raw.Substring(0, $pk) + $tail
            }
        }
    }
    [IO.File]::WriteAllText($file, $raw, (New-Object Text.UTF8Encoding $false))
    return $true
}

function Clean-Path([string]$p) {
    if (-not $p) { return $null }
    $p = $p.Trim().Trim('"').Trim("'")
    $p = $p -replace ',\s*-?\d+$', ''
    return $p
}

function Test-InstallDir([string]$dir) {
    if (-not $dir) { return $false }
    $dir = Clean-Path $dir
    if (-not (Test-Path -LiteralPath $dir -PathType Container)) { return $false }
    return ((Test-Path -LiteralPath (Join-Path $dir 'resources\frontend\dist\index.html')) -and
            (Test-Path -LiteralPath (Join-Path $dir 'resources\app.asar')))
}

function Find-InstallDir([string]$explicit) {
    if ($explicit) {
        if (Test-InstallDir $explicit) { return (Clean-Path $explicit) }
        Die "指定的安装目录不像客户端安装位置：$explicit" 18
    }
    $c = New-Object System.Collections.Generic.List[string]
    if ($env:WFQ_INSTALL_DIR) { $c.Add($env:WFQ_INSTALL_DIR) }
    foreach ($root in @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                        'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
                        'HKLM:\Software\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')) {
        Get-ItemProperty -Path $root -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like '*望风起*' -or $_.DisplayName -like '*wangfengqi*' } |
            ForEach-Object {
                if ($_.InstallLocation) { $c.Add((Clean-Path $_.InstallLocation)) }
                if ($_.DisplayIcon) { $c.Add((Split-Path -Parent (Clean-Path ([string]$_.DisplayIcon)))) }
            }
    }
    if ($env:LOCALAPPDATA) { $c.Add((Join-Path $env:LOCALAPPDATA 'Programs\望风起')) }
    $c.Add('D:\tools\wangfengqi-desktop')
    foreach ($x in $c) { if (Test-InstallDir $x) { return (Clean-Path $x) } }
    return $null
}

function Get-BundleName([string]$distDir) {
    $index = Join-Path $distDir 'index.html'
    if (-not (Test-Path -LiteralPath $index)) { return $null }
    $m = Select-String -LiteralPath $index -Pattern 'assets/(index-[A-Za-z0-9_\-]+\.js)' -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($m -and $m.Matches.Count) { return $m.Matches[0].Groups[1].Value }
    return $null
}

function Get-InstalledVersion {
    $roots = @('HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
               'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
               'HKLM:\Software\Wow6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*')
    foreach ($r in $roots) {
        $e = Get-ItemProperty -Path $r -ErrorAction SilentlyContinue |
            Where-Object { $_.DisplayName -like '*望风起*' } | Select-Object -First 1
        if ($e) { return $e.DisplayVersion }
    }
    return $null
}

# ── 0. 计划 ─────────────────────────────────────────────────────────────
Step "仓库 $repo"
$pkg = Read-Json $pkgPath
$newVersion = if ($Version) { $Version } else { $pkg.version }
Write-Host "     当前版本 $($pkg.version) → 本次打包 $newVersion"

$target = $null
if (-not $NoInstall) {
    $target = Find-InstallDir $InstallDir
    if ($target) { Ok "已安装位置 $target（已装版本 $(Get-InstalledVersion)）" }
    else { Warn '没找到已安装的客户端，本次只打包不安装（之后可手动跑安装包）' }
}

# ── 1. 签名方式 ─────────────────────────────────────────────────────────
$storeCert = Get-ChildItem Cert:\CurrentUser\My -ErrorAction SilentlyContinue |
    Where-Object { $_.Subject -like '*CN=望风起*' -and $_.HasPrivateKey } | Select-Object -First 1
$useStore = $false
if ($storeCert) {
    $useStore = $true
    Ok "签名证书（本机证书库）CN=望风起 · 指纹 $($storeCert.Thumbprint) · 有效至 $($storeCert.NotAfter.ToString('yyyy-MM-dd'))"
} elseif ($env:CSC_LINK) {
    Ok "签名证书（CSC_LINK）$env:CSC_LINK"
} else {
    Die '没有可用签名证书：本机证书库无 CN=望风起（需带私钥），也没设 CSC_LINK。forceCodeSigning 已开，不会产出未签名包' 16
}

if ($DryRun) {
    Ok 'DryRun：会构建前端 → 改版本 → 临时注入 signtoolOptions → electron-builder --win nsis → 静默安装；未执行'
    exit 0
}

# ── 2. 版本号 ───────────────────────────────────────────────────────────
if ($Version -and $Version -ne $pkg.version) {
    Step "改版本号 → $Version"
    if (-not (Set-JsonVersion $pkgPath $Version)) { Die "改不动 $pkgPath 的 version" 15 }
    if (Test-Path -LiteralPath $lockPath) {
        [void](Set-JsonVersion $lockPath $Version -AlsoPackagesRoot)
    }
    Ok '版本号已更新（package.json / package-lock.json，只改版本字段）' 
}

# ── 3. 前端 ─────────────────────────────────────────────────────────────
if (-not $SkipFrontend) {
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
    Ok '前端已构建'
}
$newBundle = Get-BundleName (Join-Path $frontend 'dist')
Write-Host "     前端 bundle $newBundle"

# ── 4. 打包 ─────────────────────────────────────────────────────────────
$pkgBackup = Get-Content -LiteralPath $pkgPath -Raw -Encoding UTF8
try {
    if ($useStore) {
        Step '临时注入 win.signtoolOptions.certificateSubjectName（构建后还原）'
        $obj = Read-Json $pkgPath
        $obj.build.win | Add-Member -NotePropertyName signtoolOptions `
            -NotePropertyValue ([pscustomobject]@{ certificateSubjectName = 'CN=望风起' }) -Force
        Save-Json $obj $pkgPath
        $check = (Read-Json $pkgPath).build.win.signtoolOptions.certificateSubjectName
        if ($check -ne 'CN=望风起') { Die "注入签名配置失败（读到 '$check'）" 16 }
    }

    Step '打包 NSIS 安装包（首次会下载 electron / nsis，可能几分钟）…'
    Push-Location $desktop
    try {
        $env:ELECTRON_MIRROR = if ($env:ELECTRON_MIRROR) { $env:ELECTRON_MIRROR } else { 'https://npmmirror.com/mirrors/electron/' }
        $env:ELECTRON_BUILDER_BINARIES_MIRROR = if ($env:ELECTRON_BUILDER_BINARIES_MIRROR) { $env:ELECTRON_BUILDER_BINARIES_MIRROR } else { 'https://npmmirror.com/mirrors/electron-builder-binaries/' }
        $prevEap = $ErrorActionPreference
        $ErrorActionPreference = 'Continue'
        & npx electron-builder --win nsis 2>&1 | ForEach-Object { Write-Host "     $_" }
        $rc = $LASTEXITCODE
        $ErrorActionPreference = $prevEap
        if ($rc -ne 0) { Die "electron-builder 失败（exit $rc）" 11 }
    } finally { Pop-Location }
} finally {
    if ($useStore) {
        [IO.File]::WriteAllText($pkgPath, $pkgBackup, (New-Object Text.UTF8Encoding $false))
        Write-Host '     已还原 package.json（signtoolOptions 不留在仓库里）'
    }
}

$artifact = Join-Path $repo "dist-installer\望风起-$newVersion-安装包.exe"
if (-not (Test-Path -LiteralPath $artifact)) { Die "没找到产物 $artifact" 17 }
$sig = Get-AuthenticodeSignature -LiteralPath $artifact
Ok "产物 $artifact（$([math]::Round((Get-Item -LiteralPath $artifact).Length / 1MB, 1)) MB）"
Write-Host "     签名状态 $($sig.Status) / $($sig.SignerCertificate.Subject)"
if ($sig.Status -ne 'Valid') { Warn '签名不是 Valid：外部机器首次运行仍会提示未知发布者（自签证书的能力边界，见 docs/29）' }

# ── 4.1 依赖完整性：dev 里有、prod 没声明的包，打出来就是装完即崩的包 ──
Step '校验 prod 依赖已打进 app.asar…'
$asarPath = Join-Path $repo 'dist-installer\win-unpacked\resources\app.asar'
if (Test-Path -LiteralPath $asarPath) {
    $asarCli = Join-Path $desktop 'node_modules\@electron\asar\bin\asar.js'
    if (Test-Path -LiteralPath $asarCli) {
        $listText = (& node $asarCli list $asarPath 2>$null) -join "`n"
        $depNames = @((Read-Json $pkgPath).dependencies.PSObject.Properties.Name)
        $missing = @()
        foreach ($name in $depNames) {
            if ($listText -notmatch ('node_modules\\' + [regex]::Escape($name) + '\\')) { $missing += $name }
        }
        if ($missing.Count -gt 0) {
            Die ("app.asar 里缺少 prod 依赖：{0}。它们可能在 node_modules 里但没写进 package.json 的 dependencies —— 开发态能跑、装完启动就 Cannot find module" -f ($missing -join ', ')) 20
        }
        Ok ("依赖完整：{0}" -f ($depNames -join ', '))
    } else {
        Warn '找不到 @electron/asar，跳过依赖完整性校验'
    }
}

# ── 5. 覆盖安装 ─────────────────────────────────────────────────────────
if ($NoInstall -or -not $target) {
    Write-Host ''
    Ok '只完成打包。手动升级：先退出客户端，再双击上面那个安装包，安装目录选原来的目录'
    exit 0
}

Step '结束正在运行的客户端…'
$procs = Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($target, 'OrdinalIgnoreCase') }
if ($procs) {
    $procs | ForEach-Object { try { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue } catch { } }
    Start-Sleep -Seconds 3
    Ok "已结束 $($procs.Count) 个进程"
} else { Ok '客户端没在运行' }

Step "静默覆盖安装 → $target"
$installArgs = @('/S', "/D=$target")
$p = Start-Process -FilePath $artifact -ArgumentList $installArgs -Wait -PassThru
Start-Sleep -Seconds 2
if (-not (Test-InstallDir $target)) { Die "安装后 $target 不像完整安装目录，安装可能失败（exit $($p.ExitCode)）" 18 }
Ok "安装器退出码 $($p.ExitCode)"

# ── 6. 校验 ─────────────────────────────────────────────────────────────
Step '校验安装结果…'
$installedVersion = Get-InstalledVersion
$installedBundle = Get-BundleName (Join-Path $target 'resources\frontend\dist')
Write-Host "     控制面板版本 $installedVersion"
Write-Host "     已安装前端   $installedBundle"
if ($installedVersion -ne $newVersion) { Die "版本不符：期望 $newVersion，实际 $installedVersion" 20 }
if ($newBundle -and $installedBundle -ne $newBundle) { Die "前端不符：期望 $newBundle，实际 $installedBundle" 20 }
$asarSize = (Get-Item -LiteralPath (Join-Path $target 'resources\app.asar')).Length
Ok "安装校验通过（app.asar $([math]::Round($asarSize/1KB)) KB）"

if ($Restart) {
    Step '启动客户端…'
    $exe = Get-ChildItem -LiteralPath $target -Filter '*.exe' -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -notlike 'Uninstall*' -and $_.Basename -like '*望风起*' } | Select-Object -First 1
    if ($exe) { Start-Process -FilePath $exe.FullName | Out-Null; Ok '已启动' }
    else { Warn '没找到主程序 exe，请手动打开' }
}
Write-Host ''
Ok "完成：已安装 $newVersion 到 $target"
exit 0
