@echo off
chcp 65001 >nul
rem 以网关模式启动 DSH 桌面版：整个界面转发到远端 DSH（地址/令牌在首次用 -Mode gateway 时记住）。
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0launch.ps1" -Mode gateway
if errorlevel 1 pause
