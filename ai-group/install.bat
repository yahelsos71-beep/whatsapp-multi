@echo off
chcp 65001 >nul
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Node.js is not installed.
  echo Download the LTS version from https://nodejs.org , install it, and run this file again.
  start "" https://nodejs.org
  pause
  exit /b 1
)
echo Installing... (one time, takes a minute)
call npm install --omit=dev
if not exist config.json copy config.example.json config.json >nul
echo.
echo Done. Now open config.json in Notepad, paste your API keys, save, and run start.bat
notepad config.json
pause
