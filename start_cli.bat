@echo off
chcp 65001 >nul
title 望风起 · 命令行
cd /d "%~dp0desktop"

if "%~1"=="" (
  echo 望风起 CLI ^(与桌面界面共用同一核心^)
  echo.
  echo   start_cli.bat platforms
  echo   start_cli.bat login
  echo   start_cli.bat audit
  echo   start_cli.bat fetch --keyword 保温杯 --platforms 1688,gwdang
  echo   start_cli.bat open --platform 1688
  echo.
  exit /b 0
)

node_modules\electron\dist\electron.exe cli.cjs %*
