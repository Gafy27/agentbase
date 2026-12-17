@echo off
rem Runs install.ps1 without changing the machine's execution policy. Double-click it, or run it from a terminal.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" %*
if errorlevel 1 pause
