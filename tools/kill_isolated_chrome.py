import subprocess

script = r"""
Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" |
  Where-Object { $_.CommandLine -and $_.CommandLine.Contains('chrome-opencli') } |
  ForEach-Object {
    Write-Output $_.ProcessId
    Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue
  }
"""
completed = subprocess.run(
    ["powershell", "-NoProfile", "-Command", script],
    capture_output=True,
    text=True,
    encoding="utf-8",
    errors="replace",
)
print("exit", completed.returncode)
print("stdout", completed.stdout)
print("stderr", completed.stderr)
