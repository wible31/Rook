@echo off
setlocal
chcp 65001 >nul
title Video for Premiere
set "PREMIERE_NODE=%~dp0runtime\node.exe"
if not exist "%PREMIERE_NODE%" set "PREMIERE_NODE=%LOCALAPPDATA%\Programs\node-v26.13.1-win-x64\node.exe"
"%PREMIERE_NODE%" "%~dp0Premiere Video.js"
set "PREMIERE_EXIT=%ERRORLEVEL%"
echo.
pause
exit /b %PREMIERE_EXIT%
