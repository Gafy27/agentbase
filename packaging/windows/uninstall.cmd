@echo off
rem Runs uninstall.ps1 without changing the machine's execution policy. Pass -Purge to delete the data folder too.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" %*
