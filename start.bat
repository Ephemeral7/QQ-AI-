@echo off
title QQ Bot Server

echo Starting QQ Bot Server...
echo URL: http://127.0.0.1:3003/qq
echo ================================
echo.

cd /d "%~dp0"
node main.js
pause
