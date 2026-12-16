@echo off
title Smart Coach Bridge
cd /d "%~dp0"
echo Smart Coach BLE bridge
echo Leave this window open while you hit. Ctrl+C stops it.
echo.
if exist node.exe (
  node.exe bridge.mjs
) else (
  where node >nul 2>nul
  if errorlevel 1 (
    echo Node.js is not installed and node.exe is missing from this folder.
    echo Install Node 22 LTS from https://nodejs.org then run this again.
    pause
    exit /b 1
  )
  if not exist node_modules (
    echo First run: installing dependencies...
    call npm install
  )
  node bridge.mjs
)
echo.
echo Bridge stopped.
pause
