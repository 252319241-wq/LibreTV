@echo off
setlocal
cd /d "%~dp0"

if exist "libretv\server.js" (
  echo libretv is already extracted.
  goto :check_config
)

where node >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Install Node.js 18 or newer first.
  pause
  exit /b 1
)

where tar >nul 2>nul
if errorlevel 1 (
  echo [ERROR] tar.exe not found. Windows 10+ includes it; otherwise extract with 7-Zip.
  pause
  exit /b 1
)

if not exist "libretv-2.24.0-standalone.tar.gz" (
  echo [ERROR] libretv-2.24.0-standalone.tar.gz not found in this folder.
  pause
  exit /b 1
)

if not exist "libretv" mkdir "libretv"
echo Extracting libretv-2.24.0-standalone.tar.gz ...
tar -xzf "libretv-2.24.0-standalone.tar.gz" -C "libretv"
if errorlevel 1 (
  echo [ERROR] Extraction failed.
  pause
  exit /b 1
)

if not exist "libretv\server.js" (
  echo [ERROR] Extraction finished but libretv\server.js is missing.
  pause
  exit /b 1
)
echo Extraction complete.

:check_config
if not exist "config.local.cmd" (
  echo.
  echo [ACTION REQUIRED] Copy config.example.cmd to config.local.cmd
  echo and set your own PASSWORD before starting LibreTV.
)
echo.
echo Setup finished. Run start-libretv.cmd to start LibreTV.
pause