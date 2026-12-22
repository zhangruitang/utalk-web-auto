@echo off
chcp 65001 >nul
title utalk
cd /d "%~dp0"
setlocal enabledelayedexpansion

set "NODE_EXE=node"
set "NPM_CMD=npm"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"

rem 1) use system Node.js when it is 22 or newer
where node >nul 2>nul
if errorlevel 1 goto :try_runtime
for /f "delims=" %%a in ('where node') do set "NODE_EXE=%%a"
for %%a in ("!NODE_EXE!") do set "NODE_BIN=%%~dpa"
set "NPM_CMD=!NODE_BIN!npm.cmd"
set "NODE_MAJOR="
for /f "tokens=1 delims=." %%a in ('node -p "process.versions.node" 2^>nul') do set "NODE_MAJOR=%%a"
if not defined NODE_MAJOR goto :try_runtime
if !NODE_MAJOR! LSS 22 goto :try_runtime
goto :have_node

rem 2) reuse a previously downloaded runtime only when it is 22 or newer
:try_runtime
if not exist "%~dp0.runtime\node.exe" goto :fetch_runtime
set "RT_MAJOR="
for /f "tokens=1 delims=." %%a in ('"%~dp0.runtime\node.exe" -p "process.versions.node" 2^>nul') do set "RT_MAJOR=%%a"
if not defined RT_MAJOR goto :fetch_runtime
if !RT_MAJOR! LSS 22 goto :fetch_runtime
set "NODE_EXE=%~dp0.runtime\node.exe"
set "NPM_CMD=%~dp0.runtime\npm.cmd"
goto :have_node

rem 3) download a portable Node.js runtime, verify checksum, one time, needs network
:fetch_runtime
echo [setup] Node.js 22+ not found, downloading portable runtime...
"%PS%" -NoProfile -ExecutionPolicy Bypass -File "%~dp0tools\fetch-node.ps1" -Version 22.20.0 -Dest "%~dp0.runtime"
if errorlevel 1 (
  echo [ERROR] Runtime download or verification failed. Check your network and run again.
  pause
  exit /b 1
)
set "NODE_EXE=%~dp0.runtime\node.exe"
set "NPM_CMD=%~dp0.runtime\npm.cmd"

:have_node

if not exist node_modules (
  echo Installing dependencies...
  if exist package-lock.json (
    call "!NPM_CMD!" ci --no-audit --no-fund
  ) else (
    call "!NPM_CMD!" install --no-audit --no-fund
  )
  if errorlevel 1 (
    echo [ERROR] Dependency installation failed. Check your network.
    pause
    exit /b 1
  )
)

rem stop the previous instance of this tool only, leave other programs alone
"%PS%" -NoProfile -ExecutionPolicy Bypass -Command "Get-NetTCPConnection -LocalPort 7790 -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $procId = $_.OwningProcess; $p = Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -eq $procId }; if ($p -and $p.CommandLine -match 'server\.mjs') { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue } }"

"!NODE_EXE!" server.mjs
pause
