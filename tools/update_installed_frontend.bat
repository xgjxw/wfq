@echo off
setlocal
title wangfengqi - update installed client frontend

rem Hot-swap frontend/dist into the installed client (resources/frontend/dist).
rem Use this only when nothing under desktop\*.cjs changed.
rem
rem   update_installed_frontend.bat              build + deploy + hint Ctrl+R
rem   update_installed_frontend.bat -SkipBuild   skip build (dist already fresh)
rem   update_installed_frontend.bat -DryRun      plan only, touch nothing
rem   update_installed_frontend.bat -Restart     deploy then restart the client
rem
rem All messages/exit codes come from update_installed_frontend.ps1
rem (0 ok / 10 install dir not found / 11 build failed / 12 copy failed
rem  13 verify failed / 14 dist stale / 15 bad env).

powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0update_installed_frontend.ps1" %*
set RC=%ERRORLEVEL%
if not defined WFQ_NO_PAUSE pause
exit /b %RC%
