@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>&1
if errorlevel 1 (
  echo Node.js 24 or newer is required. Install Node.js, then run this file again.
  pause
  exit /b 1
)
start "Campus Passbook server" cmd /k node server.mjs
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:8787
