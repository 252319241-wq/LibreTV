@echo off
setlocal
cd /d "%~dp0"

if not exist "libretv\server.js" (
  echo [ERROR] libretv\server.js not found.
  echo Run setup-libretv.cmd first to extract the standalone package.
  pause
  exit /b 1
)

rem Local settings: create config.local.cmd from config.example.cmd.
rem This file is gitignored and keeps the password out of the repository.
if exist "%~dp0config.local.cmd" call "%~dp0config.local.cmd"
if not defined PASSWORD set "PASSWORD=change-me"
if not defined PORT set "PORT=8080"
if not defined HOSTNAME set "HOSTNAME=127.0.0.1"
if not defined DEFAULT_IMAGE_MODE set "DEFAULT_IMAGE_MODE=direct"

if "%PASSWORD%"=="change-me" echo [WARN] Using the default password. Create config.local.cmd to change it.

set "PROXY_PORT=7897"
netstat -ano | findstr /R /C:":%PROXY_PORT% .*LISTENING" >nul
if not errorlevel 1 (
  set "NODE_USE_ENV_PROXY=1"
  set "HTTP_PROXY=http://127.0.0.1:%PROXY_PORT%"
  set "HTTPS_PROXY=http://127.0.0.1:%PROXY_PORT%"
  set "NO_PROXY=127.0.0.1,localhost,::1"
  echo Proxy detected at 127.0.0.1:%PROXY_PORT%
) else (
  echo Proxy not detected, using direct connection
)

echo LibreTV starting at http://%HOSTNAME%:%PORT%
node "%~dp0start-with-sources.cjs"