@echo off
title QQ Bot Server

echo Killing old node processes...
taskkill /F /IM node.exe >nul 2>&1

echo Starting QQ Bot Server...
echo URL: http://127.0.0.1:3003/qq
echo ================================
echo.

cd /d "%~dp0"
node main.js
pause
