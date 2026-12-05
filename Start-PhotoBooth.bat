@echo off
chcp 65001 >nul
title Photo Booth Studio — Start Kiosk
cd /d "%~dp0"
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\windows-bootstrap.ps1" -Action Start
if errorlevel 1 (
  echo.
  echo [!] เกิดข้อผิดพลาดในการเปิดระบบ กรุณาตรวจสอบข้อความด้านบน หรือรัน Doctor-PhotoBooth.bat
  pause
  exit /b 1
)
