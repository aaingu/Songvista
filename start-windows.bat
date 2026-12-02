@echo off
cd /d "%~dp0"
where node >nul 2>nul
if not %errorlevel%==0 (
  echo Node.js 20.6 or newer is required. Install it from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)
start "Songvista local server" /min cmd /k "set HOST=127.0.0.1&&set PORT=4173&&node server.mjs"
timeout /t 2 /nobreak >nul
start "" http://127.0.0.1:4173
