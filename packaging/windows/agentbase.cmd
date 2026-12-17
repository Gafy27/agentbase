@echo off
rem The agentbase command in a Windows package: runs the bundled Node runtime on the CLI entry point, wherever the package is installed.
"%~dp0..\runtime\node.exe" "%~dp0..\dist\cli\bin.js" %*
