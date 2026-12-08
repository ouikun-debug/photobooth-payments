@echo off
chcp 65001 >nul
title Photo Booth Studio — One-Click Setup & Full System Audit
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows-bootstrap.ps1" -Action ProvisionAll -AutoInstall
echo.
pause
