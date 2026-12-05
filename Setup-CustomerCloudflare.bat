@echo off
chcp 65001 >nul
title Photo Booth Studio — Setup Customer Cloudflare Tunnel
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows-bootstrap.ps1" -Action SetupCustomerCF
echo.
pause
