@echo off
chcp 65001 >nul
title 望风起 · 重启桌面客户端

echo ===================================================
echo   重启 望风起 桌面客户端
echo   用途：改了 desktop\*.cjs（核心层 / 主进程 / 预加载）后必须重启，
echo         否则 require 缓存里还是旧代码。
echo   —— 只改前端？不用跑这个，执行 npm run build 后按 Ctrl+R 刷新窗口即可。
echo ===================================================
echo.

echo [1/3] 结束旧的 Electron 进程...
powershell -NoProfile -Command "Get-Process electron -ErrorAction SilentlyContinue | Stop-Process -Force" 2>nul
timeout /t 3 /nobreak >nul

echo [2/3] 清理残留的 CLI 锁...
if exist "%~dp0data\cli.lock" del /q "%~dp0data\cli.lock"

echo [3/3] 启动客户端...
cd /d "%~dp0desktop"
start "" npm start

echo.
echo 已启动。看到窗口后按 Ctrl+R 可再刷新一次页面。
