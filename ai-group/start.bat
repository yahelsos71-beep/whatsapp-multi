@echo off
chcp 65001 >nul
title AI Group (WhatsApp) - do not close
cd /d "%~dp0"
if not exist node_modules call install.bat
:loop
node index.js
if %errorlevel%==2 (
  pause
  exit /b
)
echo Stopped (code %errorlevel%) - restarting in 5 seconds...
timeout /t 5 /nobreak >nul
goto loop
