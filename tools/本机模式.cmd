@echo off
chcp 65001 >nul
rem 以本机模式启动 DSH 桌面版：不接管、不转发，界面就是这台电脑自己的。
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch.ps1" -Mode local
if errorlevel 1 pause
