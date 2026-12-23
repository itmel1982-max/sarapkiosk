@echo off
rem Runs the Sarap Kiosk server in this console window. Press Ctrl+C to stop.
setlocal
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js 22.5 or newer is required. Install it from https://nodejs.org and try again.
  pause
  exit /b 1
)
echo Starting Sarap Kiosk server... Press Ctrl+C to stop.
node server.js
if errorlevel 1 pause
endlocal
