# 生成自签名代码签名证书（仅用于内部分发）
# 用法: powershell -ExecutionPolicy Bypass -File scripts/gen-cert.ps1
$ErrorActionPreference = 'Stop'

$subject = 'CN=望风起, O=WangFengQi, C=CN'
$err = $null
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2(
  (Get-ChildItem Cert:\CurrentUser\My | Where-Object { $_.Subject -eq $subject } | Select-Object -First 1)
)
if (-not $cert) {
  $cert = New-SelfSignedCertificate -Type CodeSigningCert -Subject $subject `
    -FriendlyName 'WangFengQi Code Signing' -CertStoreLocation Cert:\CurrentUser\My `
    -NotAfter (Get-Date).AddYears(3)
}

$dir = Join-Path (Split-Path $PSScriptRoot -Parent) 'build\certs'
New-Item -ItemType Directory -Force -Path $dir | Out-Null

# 密码从环境变量取，不写死在脚本里
$pwd = $env:WFQ_CERT_PASSWORD
if (-not $pwd) {
  Write-Output '请先设置 $env:WFQ_CERT_PASSWORD 再运行（这是 pfx 的导出密码，不是证书本身）'
  exit 2
}
$pw = ConvertTo-SecureString -String $pwd -Force -AsPlainText

Export-PfxCertificate -Cert $cert -FilePath (Join-Path $dir 'wangfengqi.pfx') -Password $pw | Out-Null
Export-Certificate -Cert $cert -FilePath (Join-Path $dir 'wangfengqi.cer') | Out-Null

Write-Output ('证书主体: ' + $cert.Subject)
Write-Output ('指纹: ' + $cert.Thumbprint)
Write-Output ('有效期至: ' + $cert.NotAfter)
Write-Output ('已导出: ' + $dir)
Write-Output ''
Write-Output '团队成员装信任链（一次性）:'
Write-Output ('  certutil -user -addstore Root "' + (Join-Path $dir 'wangfengqi.cer') + '"')
