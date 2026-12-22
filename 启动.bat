@echo off
chcp 65001 >nul
title utalk
cd /d "%~dp0"
setlocal

set "NODE_EXE=node"
set "NPM_CMD=npm"

rem 1) use system Node.js when it is 18 or newer
where node >nul 2>nul
if errorlevel 1 goto :try_runtime
for /f "delims=" %%a in ('where node') do set "NODE_EXE=%%a"
for %%a in ("%NODE_EXE%") do set "NODE_BIN=%%~dpa"
set "NPM_CMD=%NODE_BIN%npm.cmd"
set "NODE_MAJOR="
for /f "tokens=1 delims=." %%a in ('node -p "process.versions.node" 2^>nul') do set "NODE_MAJOR=%%a"
if not defined NODE_MAJOR goto :try_runtime
if %NODE_MAJOR% LSS 18 goto :try_runtime
goto :have_node

rem 2) reuse a previously downloaded runtime
:try_runtime
if exist "%~dp0.runtime\node.exe" (
  set "NODE_EXE=%~dp0.runtime\node.exe"
  set "NPM_CMD=%~dp0.runtime\npm.cmd"
  goto :have_node
)

rem 3) download a portable Node.js runtime, one time, needs network
echo [setup] Node.js 18+ not found, downloading portable runtime...
set "ZIP=%TEMP%\utalk-node.zip"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
"%PS%" -NoProfile -ExecutionPolicy Bypass -Command "$ProgressPreference='SilentlyContinue'; Invoke-WebRequest -Uri 'https://nodejs.org/dist/v20.18.1/node-v20.18.1-win-x64.zip' -OutFile '%ZIP%'; Expand-Archive -Path '%ZIP%' -DestinationPath '%~dp0.runtime' -Force; Remove-Item '%ZIP%' -Force"
if errorlevel 1 (
  echo [ERROR] Download failed. Check your network and run again.
  pause
  exit /b 1
)
if exist "%~dp0.runtime\node-v20.18.1-win-x64\node.exe" (
  move /y "%~dp0.runtime\node-v20.18.1-win-x64" "%~dp0.runtime-tmp" >nul
  rmdir /s /q "%~dp0.runtime" >nul
  move /y "%~dp0.runtime-tmp" "%~dp0.runtime" >nul
)
if not exist "%~dp0.runtime\node.exe" (
  echo [ERROR] Runtime extraction failed. Delete .runtime and run again.
  pause
  exit /b 1
)
set "NODE_EXE=%~dp0.runtime\node.exe"
set "NPM_CMD=%~dp0.runtime\npm.cmd"

:have_node

if not exist node_modules (
  echo Installing dependencies...
  call "%NPM_CMD%" install --no-audit --no-fund
  if errorlevel 1 (
    echo [ERROR] npm install failed. Check your network.
    pause
    exit /b 1
  )
)

rem stop a previous instance on port 7790 so this launch always works
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":7790" ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>nul
)

"%NODE_EXE%" server.mjs
pause
