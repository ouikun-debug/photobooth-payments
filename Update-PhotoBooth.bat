@echo off
chcp 65001 >nul
title Photo Booth Studio — Update
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows-bootstrap.ps1" -Action Update
echo.
pause
