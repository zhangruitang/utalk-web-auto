@echo off
chcp 65001 >nul
title utalk
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found. Install it first: https://nodejs.org
  pause
  exit /b 1
)

if not exist node_modules (
  echo Installing dependencies...
  call npm install --no-audit --no-fund
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network.
    pause
    exit /b 1
  )
)

rem stop the previous instance on port 7790 so this launch always works
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":7790" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>nul
)

node server.mjs
pause
